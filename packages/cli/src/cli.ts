#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BridgeDaemon, checkBoardWriterLock, loadAllPlugins } from "@tui-bridge/daemon";
import {
  configDir,
  formatCompactNumber,
  formatUsd,
  loadConfig,
  openExternalUrl,
  safeExec,
  verifyPlugin,
  type BridgeConfig,
  type BridgeSnapshot,
  type PluginKind,
  type PluginManifest,
} from "@tui-bridge/sdk";
import {
  createBridgeView,
  createDemoSnapshot,
  createInitialUiState,
  createRexStatusReporter,
  createTestApp,
  DaemonClient,
  isRunningInRex,
  launchBridgeTui,
  serveTuiAgentMcp,
} from "@tui-bridge/tui";
import { runInitCommand, runOnboardCommand } from "./onboard.ts";
import { resolveMcpRuntimeMode } from "./mcp-mode.ts";
import { acquireUpdateLock, describeVersion, performUpdate } from "./update.ts";
import { runBoardCommand } from "./board-cli.ts";
import { runHerdrCommand } from "./herdr-cli.ts";
import {
  buildAgentPluginPrompt,
  copyToClipboard,
  installPluginFromSource,
  removeInstalledPlugin,
  runPluginDocsCommand,
} from "./plugin-ops.ts";

// Exit cleanly when CLI output is piped to `head`, `less`, etc.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
});

function parseArgs(argv: string[]): { cmd: string; rest: string[]; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("-")) {
          flags[a.slice(2)] = next;
          i++;
        } else {
          flags[a.slice(2)] = true;
        }
      }
    } else if (a === "-h") {
      flags["help"] = true;
    } else {
      positional.push(a);
    }
  }
  return {
    cmd: positional[0] || "ui",
    rest: positional.slice(1),
    flags,
  };
}

function applyFlagOverrides(cfg: BridgeConfig, flags: Record<string, string | boolean>): BridgeConfig {
  return {
    ...cfg,
    hubUrl: typeof flags["hub"] === "string" ? flags["hub"] : cfg.hubUrl,
    port: typeof flags["port"] === "string" ? Number(flags["port"]) : cfg.port,
    bindHost: typeof flags["bind"] === "string" ? flags["bind"] : cfg.bindHost,
    authToken: typeof flags["token"] === "string" ? flags["token"] : cfg.authToken,
    role:
      flags["role"] === "hub" || flags["role"] === "spoke" || flags["role"] === "standalone"
        ? flags["role"]
        : cfg.role,
  };
}

function resolveTargetHub(cfg: BridgeConfig, flags: Record<string, string | boolean>): string {
  if (flags["local"]) return "";
  if (typeof flags["hub"] === "string" && flags["hub"].trim()) return flags["hub"].trim();
  return cfg.hubUrl?.trim() || "";
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function localDaemonBaseUrl(cfg: BridgeConfig): string {
  const host = cfg.bindHost === "0.0.0.0" || cfg.bindHost === "::" ? "127.0.0.1" : cfg.bindHost;
  return `http://${host}:${cfg.port}`;
}

async function isLocalHttpDaemonAlive(
  cfg: BridgeConfig,
  opts: { retries?: number; timeoutMs?: number; retryDelayMs?: number } = {},
): Promise<boolean> {
  const retries = Math.max(0, opts.retries ?? 2);
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 2000);
  const retryDelayMs = Math.max(50, opts.retryDelayMs ?? 250);
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(`${localDaemonBaseUrl(cfg)}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.ok) return true;
    } catch {
      // retry on transient startup/busy delay
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  return false;
}

function isUnixSocketAlive(path: string): Promise<boolean> {
  if (!existsSync(path)) return Promise.resolve(false);
  return new Promise((resolveDone) => {
    const sock = createConnection(path);
    const done = (ok: boolean) => {
      sock.destroy();
      resolveDone(ok);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    setTimeout(() => done(false), 600);
  });
}

function printHelp(): void {
  process.stdout.write(`tui-bridge — Portable, pluggable, multi-machine AI Agent & Work Command Center

Usage:
  tui-bridge                         Launch responsive TUI (auto-connects or runs local daemon)
  tui-bridge --demo                  Launch interactive TUI with synthetic 3-host demo data
  tui-bridge --hub <url>             Launch TUI connected to a remote Tailscale Hub
  tui-bridge init [--yes]            Interactive setup wizard (detects tools, writes config.toml & MCP snippets)
  tui-bridge onboard [--json]        Inspect machine readiness, detected plugins & MCP config (alias: doctor)
  tui-bridge daemon [options]        Run the always-on daemon (Unix socket + HTTP/WS + /mcp)
  tui-bridge mcp [--hub <url>]       Start Domain MCP over stdio (local daemon or remote Hub bridge)
  tui-bridge tui-mcp                 Start tui/agent UI MCP server over stdio (drives open TUI)
  tui-bridge status [--json|--demo]  Print current fleet, attention, work & usage snapshot
  tui-bridge plugin list             List all built-in and drop-in user plugins
  tui-bridge plugin new <name>       Scaffold a new drop-in plugin in ~/.config/tui-bridge/plugins
  tui-bridge plugin install <src>    Install & verify a drop-in plugin from GitHub, URL, or local path
  tui-bridge plugin remove <id>      Remove an installed drop-in plugin and reload daemon
  tui-bridge plugin verify [id|path] Validate plugin contract, collect(), and responsive TUI renders
  tui-bridge plugin docs [--json]    Print live environment + complete plugin authoring guide & contract
  tui-bridge plugin prompt "<goal>"  Print (or --copy) a ready-to-paste AI agent prompt to build a plugin
  tui-bridge docs [topic]            Print docs (customization | plugins | rex | tailscale | architecture)
  tui-bridge rex [setup|lua]         Print Rex init.lua hotkey snippet & integration status
  tui-bridge tailscale setup         Print tailscale serve & remote MCP agent config instructions
  tui-bridge service install         Install & start background daemon (Linux systemd / macOS launchd)
  tui-bridge service restart         Restart background daemon (loads new/updated plugins)
  tui-bridge service status          Check background daemon service status
  tui-bridge service uninstall       Stop and remove background daemon service
  tui-bridge update                  Fast-forward to origin/main, install deps only if they changed, restart service
  tui-bridge --version               Print version and git commit

Options:
  --config <path>   Explicit config.toml path
  --hub <url>       Hub URL (e.g. https://dev-box.<tailnet>.ts.net)
  --local           Force local daemon only on a spoke (skip configured hub_url)
  --role <role>     standalone | hub | spoke
  --port <port>     HTTP/WS/MCP listen port (default: 7742)
  --bind <ip>       HTTP bind address (default: 127.0.0.1)
  --token <token>   Shared bearer token for remote HTTP/WS/MCP access
  --theme <name>    Built-in (omarchy|obsidian|midnight|daylight) or custom [themes.<name>]
`);
}

async function runUi(cfg: BridgeConfig, flags: Record<string, string | boolean>): Promise<void> {
  const isDemo = Boolean(flags["demo"]);
  const remoteHub = resolveTargetHub(cfg, flags);
  const explicitTheme = typeof flags["theme"] === "string" ? flags["theme"].trim() : undefined;
  const state = createInitialUiState(explicitTheme, cfg.ui);
  let snapshot: BridgeSnapshot = isDemo
    ? createDemoSnapshot()
    : {
        generatedAt: Date.now(),
        localMachineId: "local",
        localHostname: cfg.machineName,
        role: cfg.role,
        machines: [],
        agents: [],
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: null,
        hostSections: [],
        customWidgets: [],
        attention: [],
        events: [],
        plugins: [],
      };

  let embeddedDaemon: BridgeDaemon | null = null;
  let client: DaemonClient | null = null;
  let app: ReturnType<typeof launchBridgeTui> | null = null;
  const rexReporter = createRexStatusReporter();

  const applySnapshot = (snap: BridgeSnapshot) => {
    snapshot = snap;
    rexReporter.report(snap);
    app?.redraw();
  };

  if (isDemo) {
    state.connected = true;
    state.connectionLabel = "demo";
    rexReporter.report(snapshot);
  } else if (remoteHub) {
    const localAlive = await isUnixSocketAlive(cfg.socketPath);
    state.connectionLabel = `hub`;
    client = new DaemonClient({
      hubUrl: remoteHub,
      authToken: cfg.authToken,
      fallbackSocketPath: localAlive ? cfg.socketPath : undefined,
      onSnapshot: applySnapshot,
      onStatus: (connected, label) => {
        state.connected = connected;
        state.connectionLabel = label;
        app?.redraw();
      },
    });
    client.start();
  } else if (await isUnixSocketAlive(cfg.socketPath)) {
    state.connectionLabel = "local daemon";
    client = new DaemonClient({
      socketPath: cfg.socketPath,
      onSnapshot: applySnapshot,
      onStatus: (connected, label) => {
        state.connected = connected;
        state.connectionLabel = label;
        app?.redraw();
      },
    });
    client.start();
  } else if (
    (await isLocalHttpDaemonAlive(cfg, { retries: 1, timeoutMs: 1500 })) ||
    checkBoardWriterLock(cfg.board?.dbPath).locked
  ) {
    state.connectionLabel = "local daemon";
    client = new DaemonClient({
      hubUrl: localDaemonBaseUrl(cfg),
      authToken: cfg.authToken,
      onSnapshot: applySnapshot,
      onStatus: (connected, label) => {
        state.connected = connected;
        state.connectionLabel = label;
        app?.redraw();
      },
    });
    client.start();
  } else {
    // Zero-setup experience: run an in-process embedded daemon when no background daemon is running.
    // Never bind/unlink `cfg.socketPath` here so a standalone TUI cannot hijack a live service socket.
    embeddedDaemon = new BridgeDaemon(cfg);
    await embeddedDaemon.start({ enableHttp: false, enableUnix: false });
    snapshot = embeddedDaemon.store.getBridgeSnapshot();
    rexReporter.report(snapshot);
    state.connected = true;
    state.connectionLabel = cfg.hubUrl ? "spoke" : "embedded";
    embeddedDaemon.store.subscribe(applySnapshot);
  }

  app = launchBridgeTui({
    getSnapshot: () => snapshot,
    state,
    uiConfig: cfg.ui,
    allowActions: cfg.mcp.allowActions,
    callbacks: {
      onRefresh: () => {
        if (client) void client.refresh();
        else if (embeddedDaemon) void embeddedDaemon.store.refreshAll();
      },
      onAction: async (act) => {
        if (isDemo) {
          if (act.id === "complete" && act.pluginId === "work-todoist") {
            const lane = snapshot.workLanes.find((l) => l.id === "todoist");
            const taskId = String(act.args?.["id"] || "");
            const task = lane?.items.find((i) => i.id === taskId);
            if (task) {
              task.checked = !task.checked;
              app?.redraw();
              return { ok: true, message: `Demo: ${task.checked ? "completed" : "reopened"} "${task.title}"` };
            }
          }
          if (act.id === "send") {
            return { ok: true, message: `Demo reply sent: "${String(act.args?.["text"] || "")}"` };
          }
          return { ok: true, message: `Demo: ${act.label}` };
        }
        // Open web URLs and same-host localhost ports directly from the TUI client process
        // (using `rex open` when inside Rex, or local `xdg-open`/`open` on desktop) so clicks
        // always open in the browser on the machine where the user is sitting!
        // Remote host loopback ports forward through the Hub to that host.
        const actionUrl = typeof act.args?.["url"] === "string" ? act.args["url"] : "";
        const canOpenLocally =
          !isLoopbackUrl(actionUrl) || !act.host || act.host === cfg.machineName;
        if (
          actionUrl &&
          canOpenLocally &&
          (act.id === "open" || act.id === "open_port" || act.id === "open_url")
        ) {
          return openExternalUrl(actionUrl, { preferRex: isRunningInRex() });
        }
        const res = client
          ? await client.runAction(act.pluginId, act.id, act.args, act.host)
          : embeddedDaemon
            ? await embeddedDaemon.store.runAction(act.pluginId, act.id, act.args, act.host)
            : { ok: false, message: "No daemon available" };
        const returnedUrl =
          res.ok && res.data && typeof res.data === "object" && typeof (res.data as Record<string, unknown>)["url"] === "string"
            ? String((res.data as Record<string, unknown>)["url"])
            : "";
        const isExplicitOpenAction =
          act.id === "open" || act.id === "open_port" || act.id === "open_url";
        if (returnedUrl && isExplicitOpenAction && !isLoopbackUrl(returnedUrl)) {
          await openExternalUrl(returnedUrl, { preferRex: isRunningInRex() });
        }
        return res;
      },
      onQuit: () => {
        rexReporter.clear();
        client?.stop();
        if (embeddedDaemon) void embeddedDaemon.stop();
      },
    },
  });
}

async function runDaemon(cfg: BridgeConfig): Promise<void> {
  if (cfg.role !== "spoke" && cfg.board?.enabled !== false) {
    const lock = checkBoardWriterLock(cfg.board?.dbPath);
    if (lock.locked) {
      process.stderr.write(
        `[tui-bridge] Refusing to start duplicate daemon: board writer lock (${lock.lockPath}) is already held by live PID ${lock.pid ?? "unknown"}.\n`,
      );
      process.exit(1);
    }
  }
  const daemon = new BridgeDaemon(cfg);
  await daemon.start({ enableHttp: true, enableUnix: true, strictBoardWriterLock: true });
  process.stderr.write(
    `[tui-bridge] daemon online (${cfg.role}) on http://${cfg.bindHost}:${cfg.port} (MCP: /mcp, Unix: ${cfg.socketPath})\n`,
  );
  if (cfg.hubUrl) {
    process.stderr.write(`[tui-bridge] spoke syncing to hub: ${cfg.hubUrl}\n`);
  }

  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function serveRemoteMcpStdio(hubUrl: string, token: string): void {
  const endpoint = hubUrl.replace(/\/$/, "").endsWith("/mcp")
    ? hubUrl.replace(/\/$/, "")
    : `${hubUrl.replace(/\/$/, "")}/mcp`;

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        void forwardLine(line);
      }
      idx = buffer.indexOf("\n");
    }
  });

  async function forwardLine(line: string): Promise<void> {
    let parsedId: string | number | null | undefined;
    try {
      const obj = JSON.parse(line) as { id?: string | number | null };
      parsedId = obj?.id;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers,
        body: line,
        signal: AbortSignal.timeout(20_000),
      });
      if (resp.status === 202) return;
      const text = (await resp.text()).trim();
      if (!resp.ok) {
        if (parsedId === undefined) return;
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: parsedId,
            error: { code: -32603, message: `Remote MCP HTTP ${resp.status}: ${text || resp.statusText}` },
          })}\n`,
        );
        return;
      }
      if (text) {
        process.stdout.write(`${text}\n`);
      }
    } catch (err) {
      if (parsedId === undefined) return;
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: parsedId,
          error: { code: -32603, message: `Remote MCP request failed: ${err instanceof Error ? err.message : String(err)}` },
        })}\n`,
      );
    }
  }
}

async function runDomainMcp(cfg: BridgeConfig, flags: Record<string, string | boolean>): Promise<void> {
  const token =
    (typeof flags["token"] === "string" ? flags["token"] : "") ||
    process.env["TUI_BRIDGE_MCP_TOKEN"] ||
    process.env["TUI_BRIDGE_TOKEN"] ||
    cfg.mcp.authToken ||
    cfg.authToken ||
    "";
  const explicitLocal = Boolean(flags["local"]);
  const remoteHub = explicitLocal
    ? ""
    : (typeof flags["hub"] === "string" ? flags["hub"] : "") ||
      process.env["TUI_BRIDGE_MCP_HUB"] ||
      cfg.hubUrl ||
      "";
  const writerLock = checkBoardWriterLock(cfg.board?.dbPath);
  const [localHttpAlive, localSocketAlive] = remoteHub || explicitLocal
    ? [false, false]
    : await Promise.all([
        cfg.mcp.enabled ? isLocalHttpDaemonAlive(cfg, { retries: 2, timeoutMs: 2000, retryDelayMs: 250 }) : Promise.resolve(false),
        isUnixSocketAlive(cfg.socketPath),
      ]);

  const decision = resolveMcpRuntimeMode({
    cfg,
    explicitLocal,
    remoteHub,
    localBaseUrl: localDaemonBaseUrl(cfg),
    localHttpAlive,
    localSocketAlive,
    writerLock,
  });

  if (decision.mode === "proxy") {
    serveRemoteMcpStdio(decision.url, token);
    return;
  }
  if (decision.mode === "refuse") {
    process.stderr.write(`[tui-bridge mcp] ${decision.error}\n`);
    process.exit(1);
  }
  const daemon = new BridgeDaemon(cfg);
  await daemon.start({ enableHttp: false, enableUnix: false, strictBoardWriterLock: true });
  daemon.mcp.serveStdio();
}

async function fetchLiveSnapshot(
  cfg: BridgeConfig,
  flags: Record<string, string | boolean> = {},
): Promise<BridgeSnapshot | null> {
  const remoteHub = resolveTargetHub(cfg, flags);
  if (remoteHub) {
    try {
      const headers: Record<string, string> = {};
      if (cfg.authToken) headers["Authorization"] = `Bearer ${cfg.authToken}`;
      const resp = await fetch(`${remoteHub.replace(/\/$/, "")}/api/snapshot`, {
        headers,
        signal: AbortSignal.timeout(3000),
      });
      if (resp.ok) return (await resp.json()) as BridgeSnapshot;
    } catch {
      // fall through to local daemon if hub is unreachable
    }
  }
  try {
    const headers: Record<string, string> = {};
    if (cfg.authToken) headers["Authorization"] = `Bearer ${cfg.authToken}`;
    const resp = await fetch(`${localDaemonBaseUrl(cfg)}/api/snapshot`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (resp.ok) return (await resp.json()) as BridgeSnapshot;
  } catch {
    // fallback to one-shot local collect
  }
  return null;
}

async function runStatus(
  cfg: BridgeConfig,
  asJson: boolean,
  isDemo = false,
  flags: Record<string, string | boolean> = {},
): Promise<void> {
  let snap = isDemo ? createDemoSnapshot() : await fetchLiveSnapshot(cfg, flags);
  if (!snap) {
    if (checkBoardWriterLock(cfg.board?.dbPath).locked) {
      process.stderr.write(
        `[tui-bridge] Local daemon holds board writer lock but did not respond on ${localDaemonBaseUrl(cfg)}/api/snapshot.\n`,
      );
      process.exit(1);
    }
    const daemon = new BridgeDaemon(cfg);
    await daemon.start({ enableHttp: false, enableUnix: false, strictBoardWriterLock: true });
    snap = daemon.store.getBridgeSnapshot();
    await daemon.stop();
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify(snap, null, 2)}\n`);
    return;
  }

  const onlineMachines = snap.machines.filter((x) => x.online);
  const m = snap.machines[0];
  process.stdout.write(
    `TUI Bridge · ${snap.localHostname} (${m?.tailscaleIp || m?.os || "local"})${onlineMachines.length > 1 ? ` · ${onlineMachines.length} machines online: ${onlineMachines.map((x) => x.hostname).join(", ")}` : ""}\n`,
  );
  process.stdout.write(
    `  Attention: ${snap.attention.length}  |  Live Agents: ${snap.agents.length}  |  Recent: ${snap.recentAgents.length}  |  Bots: ${snap.bots.length}\n`,
  );
  if (snap.usage) {
    const w7 = snap.usage.windows["7d"];
    process.stdout.write(
      `  Usage 7D : ${formatCompactNumber(w7.totalTokens)} tokens · ${formatUsd(w7.estimatedCostUsd)} est · ${w7.providers.length} providers (${snap.usage.scopeLabel})\n`,
    );
  }
  for (const lane of snap.workLanes) {
    process.stdout.write(
      `  Work     : ${lane.title.padEnd(10)} ${lane.items.length} items${lane.error ? ` (err: ${lane.error})` : ""}\n`,
    );
  }
  const activePlugins = snap.plugins.filter((p) => p.status === "ok").length;
  process.stdout.write(`  Plugins  : ${activePlugins}/${snap.plugins.length} active\n`);
  if (snap.attention.length > 0) {
    process.stdout.write(`\nNeeds Attention:\n`);
    for (const a of snap.attention.slice(0, 8)) {
      process.stdout.write(`  [${a.severity.toUpperCase()}] ${a.title} — ${a.subtitle}\n`);
    }
  }
}

async function runPluginCommand(
  cfg: BridgeConfig,
  rest: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const sub = rest[0] || "list";

  if (sub === "list") {
    const loaded = await loadAllPlugins(cfg);
    for (const p of loaded) {
      const m = p.manifest;
      process.stdout.write(
        `${m.id.padEnd(20)} ${m.kind.padEnd(14)} ${p.source.padEnd(8)} ${m.description}\n`,
      );
    }
    return;
  }

  if (sub === "docs") {
    const cliEntry = fileURLToPath(import.meta.url);
    const repoRoot = resolve(dirname(cliEntry), "..", "..", "..");
    await runPluginDocsCommand(cfg, repoRoot, flags);
    return;
  }

  if (sub === "install") {
    const rawSource = rest[1] || "";
    if (!rawSource) {
      process.stderr.write(
        "Usage: tui-bridge plugin install <owner/repo[/subpath]|git-url|raw-ts-url|local-path> [--dir <path>] [--name <id>] [--force] [--no-restart]\n",
      );
      process.exit(1);
    }
    try {
      const res = await installPluginFromSource(cfg, rawSource, {
        targetBaseDir: typeof flags["dir"] === "string" ? flags["dir"] : undefined,
        overrideName: typeof flags["name"] === "string" ? flags["name"] : undefined,
        force: Boolean(flags["force"]),
        noRestart: Boolean(flags["no-restart"]),
      });
      process.stdout.write(`✓ Installed plugin "${res.pluginId}" (${res.name})\n`);
      process.stdout.write(`  Path     : ${res.entryPath}\n`);
      process.stdout.write(`  Kind     : ${res.kind} · scope=${res.scope} · detected=${res.detected}\n`);
      if (res.actions.length > 0) {
        process.stdout.write(`  Actions  : ${res.actions.join(", ")}\n`);
      }
      if (res.mcpTools.length > 0) {
        process.stdout.write(`  MCP Tools: ${res.mcpTools.join(", ")}\n`);
      }
      if (!res.detected) {
        process.stdout.write(
          `  Config   : Add a [${res.pluginId}] section in ~/.config/tui-bridge/config.toml (or required env var) to activate.\n`,
        );
      }
      process.stdout.write(`  Daemon   : ${res.restartMessage}\n`);
    } catch (err) {
      process.stderr.write(`✗ ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    return;
  }

  if (sub === "remove" || sub === "uninstall") {
    const id = rest[1] || "";
    if (!id) {
      process.stderr.write("Usage: tui-bridge plugin remove <plugin-id> [--dir <path>] [--no-restart]\n");
      process.exit(1);
    }
    try {
      const res = await removeInstalledPlugin(id, {
        targetBaseDir: typeof flags["dir"] === "string" ? flags["dir"] : undefined,
        noRestart: Boolean(flags["no-restart"]),
      });
      process.stdout.write(`✓ Removed ${res.removedPath}\n`);
      process.stdout.write(`  Daemon : ${res.restartMessage}\n`);
    } catch (err) {
      process.stderr.write(`✗ ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
    return;
  }

  if (sub === "prompt") {
    const goal = rest.slice(1).join(" ");
    const rawKind = typeof flags["kind"] === "string" ? flags["kind"] : undefined;
    const kind: PluginKind | undefined =
      rawKind === "agent-source" ||
      rawKind === "usage-source" ||
      rawKind === "work-source" ||
      rawKind === "host-source" ||
      rawKind === "custom-widget"
        ? rawKind
        : undefined;
    const prompt = buildAgentPluginPrompt(goal, kind);
    process.stdout.write(`${prompt}\n`);
    if (flags["copy"]) {
      const copied = copyToClipboard(prompt);
      process.stderr.write(
        copied
          ? "\n✓ Copied prompt to clipboard — paste it into Claude Code, Codex, T3 Code, or Cursor.\n"
          : "\n(Clipboard tool not found; copy the prompt printed above.)\n",
      );
    }
    return;
  }

  if (sub === "new") {
    const rawName = rest[1] || "";
    const id = rawName.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
    if (!id) {
      process.stderr.write(
        "Usage: tui-bridge plugin new <plugin-name> [--kind work-source|agent-source|host-source|custom-widget|usage-source] [--dir <path>]\n",
      );
      process.exit(1);
    }
    const rawKind = typeof flags["kind"] === "string" ? flags["kind"] : "work-source";
    const kind: PluginKind =
      rawKind === "agent-source" ||
      rawKind === "usage-source" ||
      rawKind === "work-source" ||
      rawKind === "host-source" ||
      rawKind === "custom-widget"
        ? rawKind
        : "work-source";

    const targetBase =
      typeof flags["dir"] === "string" ? resolve(flags["dir"]) : join(configDir(), "plugins");
    const pluginDir = join(targetBase, id);
    mkdirSync(pluginDir, { recursive: true });
    const entry = join(pluginDir, "index.ts");

    const title = id
      .split("-")
      .map((s) => s[0]!.toUpperCase() + s.slice(1))
      .join(" ");

    const collectBody =
      kind === "agent-source"
        ? `    const now = ctx.nowMs();
    return {
      agents: [
        {
          id: \`\${ctx.host}:${id}:sample-1\`,
          name: "Sample ${title} Agent",
          kind: ${JSON.stringify(id)},
          kindLabel: ${JSON.stringify(title)},
          workspace: "my-repo",
          host: ctx.host,
          status: "working",
          statusLabel: "WORKING",
          activity: "Replace with live session status",
          latest: "Replace with latest agent output snippet",
          sinceMs: now,
          jump: { kind: "url", url: "https://example.com" },
          actions: [
            { id: "ping", pluginId: ${JSON.stringify(id)}, label: "Ping", host: ctx.host },
          ],
        },
      ],
    };`
        : kind === "host-source"
          ? `    return {
      hostSections: [
        {
          id: \`\${ctx.host}:${id}\`,
          pluginId: ${JSON.stringify(id)},
          host: ctx.host,
          title: ${JSON.stringify(title.toUpperCase())},
          subtitle: "online",
          priority: 45,
          meters: [
            { label: "UTIL", valueText: "42%", fraction: 0.42, tone: "accent" },
          ],
          rows: [
            { id: "row-1", primary: "Replace with live ${title} row", right: "OK", tone: "success" },
          ],
        },
      ],
    };`
          : kind === "custom-widget"
            ? `    return {
      customWidgets: [
        {
          id: ${JSON.stringify(id)},
          pluginId: ${JSON.stringify(id)},
          title: ${JSON.stringify(title.toUpperCase())},
          subtitle: ctx.host,
          host: ctx.host,
          priority: 50,
          keyValues: [
            { label: "Status", value: "Ready", tone: "success" },
          ],
          rows: [
            { id: "row-1", primary: "Replace with live ${title} data", right: "OK" },
          ],
          emptyHint: "No ${title} data",
        },
      ],
    };`
            : kind === "usage-source"
              ? `    const now = ctx.nowMs();
    return {
      usage: {
        generatedAt: now,
        sources: [{ id: ${JSON.stringify(id)}, label: ${JSON.stringify(title)}, status: "ok", updatedAt: now }],
      },
    };`
              : `    return {
      workLanes: [
        {
          id: ${JSON.stringify(id)},
          pluginId: ${JSON.stringify(id)},
          title: ${JSON.stringify(title.toUpperCase())},
          priority: 50,
          items: [
            {
              id: "sample-1",
              title: "Replace with live ${title} items",
              meta: \`collected on \${ctx.host}\`,
              tone: "accent",
            },
          ],
          emptyHint: "No ${title} items",
        },
      ],
    };`;

    const template = `// Drop-in TUI Bridge plugin — Node 24+ native TypeScript, zero external imports.
// Run \`tui-bridge plugin docs\` for full PluginManifest contract & examples.
// Optional config in ~/.config/tui-bridge/config.toml under [${id}] arrives in ctx.config.
interface Ctx {
  host: string;
  config: Record<string, unknown>;
  nowMs: () => number;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

const plugin = {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(title)},
  version: "0.1.0",
  description: "${title} plugin for TUI Bridge",
  kind: ${JSON.stringify(kind)},
  scope: ${kind === "host-source" || kind === "agent-source" || kind === "usage-source" ? '"machine"' : '"account"'},
  pollIntervalMs: ${kind === "agent-source" || kind === "host-source" ? "10_000" : "30_000"},

  async detect(_ctx: Ctx) {
    // Return false quickly if required binary/token isn't configured on this machine.
    return true;
  },

  async collect(ctx: Ctx) {
    // Use Node built-ins (fetch, node:child_process, node:fs, node:sqlite). Never write to stdout.
${collectBody}
  },

  actions: {
    ping: {
      id: "ping",
      description: "Example plugin action",
      mutating: false,
      async run(ctx: Ctx) {
        return { ok: true, message: \`${title} OK on \${ctx.host}\` };
      },
    },
  },

  mcpTools: [
    {
      name: "summary",
      description: "Returns a summary from ${title} (exposed as ${id}__summary)",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      async run(ctx: Ctx) {
        return { plugin: ${JSON.stringify(id)}, host: ctx.host, status: "ok" };
      },
    },
  ],
};

export default plugin;
`;
    writeFileSync(entry, template, "utf8");
    process.stdout.write(`Created ${kind} plugin scaffold: ${entry}\n`);
    process.stdout.write(
      `Next steps:\n  1. Edit ${entry}\n  2. Verify: tui-bridge plugin verify ${entry}\n  3. Load into running daemon: tui-bridge service restart\n`,
    );
    return;
  }

  if (sub === "verify") {
    const target = rest[1];
    const daemon = new BridgeDaemon(cfg);
    await daemon.start({ enableHttp: false, enableUnix: false });
    const store = daemon.store;

    let pluginsToCheck: PluginManifest[] = [];
    if (target && existsSync(resolve(target))) {
      const mod = (await import(pathToFileURL(resolve(target)).href)) as Record<string, unknown>;
      const exp = (mod["default"] ?? mod["plugin"]) as PluginManifest | undefined;
      if (!exp) {
        process.stderr.write(`No default/plugin export found in ${target}\n`);
        await daemon.stop();
        process.exit(1);
      }
      pluginsToCheck = [exp];
    } else if (target) {
      const found = store.getPlugin(target);
      if (!found) {
        process.stderr.write(`Plugin "${target}" not found.\n`);
        await daemon.stop();
        process.exit(1);
      }
      pluginsToCheck = [found.manifest];
    } else {
      pluginsToCheck = store.getAllLoadedPlugins().map((l) => l.manifest);
    }

    let failed = 0;
    for (const p of pluginsToCheck) {
      const report = await verifyPlugin(p, store.createContext(p.id));
      const mark = report.ok ? "✓" : "✗";
      process.stdout.write(
        `${mark} ${report.pluginId.padEnd(20)} detected=${String(report.detected).padEnd(5)} ${String(report.durationMs).padStart(4)}ms  agents=${report.summary.agents} work=${report.summary.workLanes} host=${report.summary.hostSections} usage=${report.summary.hasUsage ? 1 : 0}\n`,
      );
      for (const err of report.errors) {
        process.stderr.write(`    ERROR: ${err}\n`);
        failed++;
      }
      for (const warn of report.warnings) {
        process.stderr.write(`    WARN : ${warn}\n`);
      }
    }

    // Verify responsive TUI rendering across all 4 terminal size tiers headlessly!
    const snap = store.getBridgeSnapshot();
    const sizes: Array<[number, number, string]> = [
      [60, 18, "compact"],
      [100, 30, "standard"],
      [160, 40, "wide"],
      [240, 28, "ultrawide"],
    ];
    for (const [columns, rows, label] of sizes) {
      const uiState = createInitialUiState(undefined, cfg.ui);
      const { view, keys } = createBridgeView(() => snap, uiState, {}, cfg.ui);
      const testApp = createTestApp({ columns, rows, view, keys });
      for (const [k, tab] of [
        ["1", "cmd"],
        ["2", "work"],
        ["3", "desk"],
        ["4", "plugins"],
      ] as const) {
        testApp.press(k);
        testApp.settle();
        const lines = testApp.screen();
        if (lines.length !== rows) {
          process.stderr.write(`✗ Render height mismatch at ${columns}×${rows} (${label}, tab=${tab})\n`);
          failed++;
        }
      }
    }
    process.stdout.write(`✓ Headless responsive TUI layout verified at 60×18, 100×30, 160×40, and 240×28.\n`);
    await daemon.stop();
    if (failed > 0) process.exit(1);
    return;
  }

  process.stderr.write(
    `Unknown plugin subcommand "${sub}". Use: list | new | install | remove | verify | docs | prompt\n`,
  );
  process.exit(1);
}

async function runTailscaleSetup(cfg: BridgeConfig): Promise<void> {
  const ts = await safeExec("tailscale", ["status", "--json"], { timeoutMs: 3000 });
  let dnsName = `${cfg.machineName}.<your-tailnet>.ts.net`;
  let tsIp = "<tailscale-ip>";
  if (ts.ok) {
    try {
      const d = JSON.parse(ts.stdout) as {
        Self?: { DNSName?: string; TailscaleIPs?: string[] };
      };
      if (d.Self?.DNSName) dnsName = d.Self.DNSName.replace(/\.$/, "");
      if (d.Self?.TailscaleIPs?.[0]) tsIp = d.Self.TailscaleIPs[0];
    } catch {
      // ignore
    }
  }

  process.stdout.write(`TUI Bridge · Tailscale Hub & MCP Setup
======================================

1. Start the Hub daemon on this machine (${cfg.machineName} · ${tsIp}):
   export TUI_BRIDGE_TOKEN="$(openssl rand -hex 24)"
   tui-bridge daemon --role hub --bind 127.0.0.1 --port ${cfg.port} --token "$TUI_BRIDGE_TOKEN"

2. Expose privately over Tailscale HTTPS (automatic TLS + Tailscale ACLs):
   tailscale serve --bg http://127.0.0.1:${cfg.port}

   Hub URL     : https://${dnsName}
   MCP Endpoint: https://${dnsName}/mcp

3. Connect a laptop / remote machine as a push-spoke:
   tui-bridge daemon --role spoke --hub https://${dnsName} --token "$TUI_BRIDGE_TOKEN"

4. Open the TUI from any machine on your tailnet:
   tui-bridge --hub https://${dnsName} --token "$TUI_BRIDGE_TOKEN"

5. Connect any Streamable HTTP MCP client (remote bots, Claude, Codex, etc.):
   {
     "mcpServers": {
       "tui-bridge": {
         "url": "https://${dnsName}/mcp",
         "headers": { "Authorization": "Bearer <YOUR_TUI_BRIDGE_TOKEN>" }
       }
     }
   }

6. Connect a local stdio MCP client (Claude Code, Codex, Hermes, T3):
   Domain MCP (always-on):  tui-bridge mcp
   Live UI MCP (tui/agent): tui-bridge tui-mcp
`);
}

async function runServiceCommand(rest: string[]): Promise<void> {
  const sub = rest[0] || "status";
  const cliEntry = fileURLToPath(import.meta.url);
  const repoRoot = resolve(dirname(cliEntry), "..", "..", "..");
  const nodeBin = process.execPath;
  const home = homedir();
  const pathEnv = [
    dirname(nodeBin),
    join(home, ".local", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].join(":");

  if (process.platform === "linux") {
    const unitDir = join(home, ".config", "systemd", "user");
    const unitPath = join(unitDir, "tui-bridge.service");
    if (sub === "install") {
      mkdirSync(unitDir, { recursive: true });
      const unit = `[Unit]
Description=TUI Bridge Command Center Daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${repoRoot}
Environment=PATH=${pathEnv}
EnvironmentFile=-%h/.config/tui-bridge/env
ExecStart=${nodeBin} ${cliEntry} daemon
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
      writeFileSync(unitPath, unit, { mode: 0o600 });
      await safeExec("systemctl", ["--user", "daemon-reload"], { timeoutMs: 5000 });
      const en = await safeExec("systemctl", ["--user", "enable", "--now", "tui-bridge.service"], { timeoutMs: 8000 });
      if (!en.ok) {
        process.stderr.write(`Failed to enable systemd service: ${en.stderr}\n`);
        process.exit(1);
      }
      process.stdout.write(`Installed and started systemd user service: ${unitPath}\n`);
      return;
    }
    if (sub === "restart") {
      const res = await safeExec("systemctl", ["--user", "restart", "tui-bridge.service"], { timeoutMs: 10_000 });
      if (!res.ok) {
        process.stderr.write(`Failed to restart tui-bridge.service: ${res.stderr || res.stdout}\n`);
        process.exit(1);
      }
      process.stdout.write("Restarted tui-bridge.service\n");
      return;
    }
    if (sub === "uninstall") {
      await safeExec("systemctl", ["--user", "disable", "--now", "tui-bridge.service"], { timeoutMs: 5000 });
      if (existsSync(unitPath)) unlinkSync(unitPath);
      await safeExec("systemctl", ["--user", "daemon-reload"], { timeoutMs: 5000 });
      process.stdout.write("Stopped and removed tui-bridge.service\n");
      return;
    }
    const st = await safeExec("systemctl", ["--user", "status", "tui-bridge.service", "--no-pager"], { timeoutMs: 5000 });
    process.stdout.write(st.stdout || st.stderr);
    return;
  }

  if (process.platform === "darwin") {
    const agentsDir = join(home, "Library", "LaunchAgents");
    const plistPath = join(agentsDir, "dev.tuibridge.daemon.plist");
    if (sub === "install") {
      mkdirSync(agentsDir, { recursive: true });
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.tuibridge.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${cliEntry}</string>
    <string>daemon</string>
  </array>
  <key>WorkingDirectory</key><string>${repoRoot}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${pathEnv}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`;
      writeFileSync(plistPath, plist, "utf8");
      await safeExec("launchctl", ["unload", plistPath], { timeoutMs: 4000 });
      const load = await safeExec("launchctl", ["load", "-w", plistPath], { timeoutMs: 5000 });
      if (!load.ok) {
        process.stderr.write(`Failed to load launchd agent: ${load.stderr}\n`);
        process.exit(1);
      }
      process.stdout.write(`Installed and started macOS LaunchAgent: ${plistPath}\n`);
      return;
    }
    if (sub === "restart") {
      if (!existsSync(plistPath)) {
        process.stderr.write(`LaunchAgent not installed (${plistPath}). Run: tui-bridge service install\n`);
        process.exit(1);
      }
      await safeExec("launchctl", ["unload", plistPath], { timeoutMs: 4000 });
      const load = await safeExec("launchctl", ["load", "-w", plistPath], { timeoutMs: 5000 });
      if (!load.ok) {
        process.stderr.write(`Failed to reload launchd agent: ${load.stderr}\n`);
        process.exit(1);
      }
      process.stdout.write("Restarted dev.tuibridge.daemon\n");
      return;
    }
    if (sub === "uninstall") {
      await safeExec("launchctl", ["unload", "-w", plistPath], { timeoutMs: 4000 });
      if (existsSync(plistPath)) unlinkSync(plistPath);
      process.stdout.write("Stopped and removed dev.tuibridge.daemon\n");
      return;
    }
    const st = await safeExec("launchctl", ["list", "dev.tuibridge.daemon"], { timeoutMs: 4000 });
    process.stdout.write(st.stdout || st.stderr || "Not loaded\n");
    return;
  }

  process.stderr.write(`Service installer currently supports Linux (systemd) and macOS (launchd).\n`);
  process.exit(1);
}

async function runUpdateCommand(): Promise<void> {
  const cliEntry = fileURLToPath(import.meta.url);
  const repoRoot = resolve(dirname(cliEntry), "..", "..", "..");
  const ts = () => new Date().toISOString();
  const release = acquireUpdateLock();
  if (!release) {
    process.stderr.write(`[${ts()}] update skipped: another update is already running\n`);
    process.exitCode = 75;
    return;
  }
  try {
    process.stdout.write(`[${ts()}] updating TUI Bridge in ${repoRoot}...\n`);
    const outcome = await performUpdate({
      repoRoot,
      log: (line) => process.stdout.write(`[${ts()}] ${line}\n`),
      logError: (line) => process.stderr.write(`[${ts()}] ${line}\n`),
    });
    if (!outcome.ok) process.exitCode = 1;
  } finally {
    release();
  }
}

async function main(): Promise<void> {
  const { cmd, rest, flags } = parseArgs(process.argv.slice(2));
  if (flags["help"] || cmd === "help") {
    printHelp();
    return;
  }

  if (flags["version"] || cmd === "version" || process.argv.slice(2).includes("-v")) {
    const cliEntry = fileURLToPath(import.meta.url);
    process.stdout.write(`${await describeVersion(resolve(dirname(cliEntry), "..", "..", ".."))}\n`);
    return;
  }

  if (cmd === "tui-mcp") {
    serveTuiAgentMcp("tui-bridge");
    return;
  }

  const baseCfg = loadConfig(typeof flags["config"] === "string" ? flags["config"] : undefined);
  const cfg = applyFlagOverrides(baseCfg, flags);

  switch (cmd) {
    case "ui":
      await runUi(cfg, flags);
      break;
    case "init":
      await runInitCommand(cfg, flags, () => runServiceCommand(["install"]));
      break;
    case "onboard":
    case "doctor":
      await runOnboardCommand(cfg, flags);
      break;
    case "daemon":
      await runDaemon(cfg);
      break;
    case "mcp":
      await runDomainMcp(cfg, flags);
      break;
    case "status":
      await runStatus(cfg, Boolean(flags["json"]), Boolean(flags["demo"]), flags);
      break;
    case "plugin":
      await runPluginCommand(cfg, rest, flags);
      break;
    case "board":
      await runBoardCommand(cfg, rest, flags);
      break;
    case "herdr":
      await runHerdrCommand(rest, flags);
      break;
    case "docs": {
      const topic = (rest[0] || "customization").toLowerCase();
      const cliEntry = fileURLToPath(import.meta.url);
      const repoRoot = resolve(dirname(cliEntry), "..", "..", "..");
      const map: Record<string, string> = {
        customization: join(repoRoot, "docs", "customization.md"),
        tabs: join(repoRoot, "docs", "customization.md"),
        themes: join(repoRoot, "docs", "customization.md"),
        layout: join(repoRoot, "docs", "customization.md"),
        plugins: join(repoRoot, "docs", "creating-a-plugin.md"),
        board: join(repoRoot, "docs", "board.md"),
        herdr: join(repoRoot, "docs", "herdr.md"),
        rex: join(repoRoot, "docs", "rex.md"),
        tailscale: join(repoRoot, "docs", "tailscale-mcp.md"),
        mcp: join(repoRoot, "docs", "tailscale-mcp.md"),
        architecture: join(repoRoot, "docs", "architecture.md"),
      };
      const file = map[topic];
      if (!file || !existsSync(file)) {
        process.stderr.write(
          `Unknown docs topic "${topic}". Available: customization | plugins | board | herdr | rex | tailscale | architecture\n`,
        );
        process.exit(1);
      }
      process.stdout.write(readFileSync(file, "utf8"));
      break;
    }
    case "rex": {
      const sub = (rest[0] || "setup").toLowerCase();
      const luaSnippet = `-- TUI Bridge Command Center integration for Superlogical Rex (~/.config/rex/init.lua)
-- Opens TUI Bridge in a Rex window via Shift+Cmd+B (macOS) or Alt+B (Linux),
-- and also registers "Open TUI Bridge" in Rex's command palette.
rex.action{
  name = "tui_bridge",
  title = "Open TUI Bridge",
  description = "Launch TUI Bridge multi-machine AI Agent & Work Command Center",
  run = function(ctx, args)
    rex.session.new_window{
      label = "TUI Bridge",
      layout = rex.layout.block{
        flavor = "com.superlogical.terminal.shell",
        options = { command = { "tui-bridge" } },
      },
    }
  end,
}

rex.bind("shift+cmd+b", "tui_bridge")
rex.bind("alt+b", "tui_bridge")
`;
      if (sub === "lua") {
        process.stdout.write(luaSnippet);
        break;
      }
      const statusRes = await safeExec("rex", ["server", "status", "--autostart=false"], { timeoutMs: 2000 });
      process.stdout.write(`TUI Bridge · Superlogical Rex Integration\n`);
      process.stdout.write(`=========================================\n`);
      process.stdout.write(`  Inside Rex pane : ${isRunningInRex() ? `yes ($REX_BLOCK=${process.env["REX_BLOCK"]})` : "no (launch inside Rex to enable OSC 7501 & rex open)"}\n`);
      process.stdout.write(`  Local Rex server: ${statusRes.ok ? "running ✓" : "not running ○"}\n\n`);
      process.stdout.write(`1. Add hotkey + command palette action to ~/.config/rex/init.lua:\n`);
      process.stdout.write(`   tui-bridge rex lua >> ~/.config/rex/init.lua\n\n`);
      process.stdout.write(luaSnippet);
      process.stdout.write(`\n2. Optional dedicated REX tab in ~/.config/tui-bridge/config.toml:\n`);
      process.stdout.write(`   [[tabs]]\n   id = "rex"\n   label = "REX"\n   plugins = ["desk-rex", "usage"]\n\n`);
      process.stdout.write(`3. Full guide: tui-bridge docs rex\n`);
      break;
    }
    case "tailscale":
      await runTailscaleSetup(cfg);
      break;
    case "service":
      await runServiceCommand(rest);
      break;
    case "update":
      await runUpdateCommand();
      break;
    default:
      process.stderr.write(`Unknown command "${cmd}". Run \`tui-bridge --help\`.\n`);
      process.exit(1);
  }
}

void main();
