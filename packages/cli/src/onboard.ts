import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { loadAllPlugins } from "@tui-bridge/daemon";
import {
  cacheDir,
  configDir,
  safeExec,
  stableMachineId,
  stateDir,
  type BridgeConfig,
  type PluginContext,
  type PluginKind,
} from "@tui-bridge/sdk";

export interface DetectedPluginSummary {
  id: string;
  name: string;
  kind: PluginKind;
  scope: "machine" | "account";
  source: "builtin" | "user";
  detected: boolean;
  description: string;
  hint?: string;
}

export interface OnboardReport {
  nodeVersion: string;
  nodeOk: boolean;
  platform: string;
  hostname: string;
  role: BridgeConfig["role"];
  configPath: string;
  configExists: boolean;
  configMode?: string;
  pluginsDir: string;
  userDirs: string[];
  daemonRunning: boolean;
  serviceInstalled: boolean;
  tailscale: {
    installed: boolean;
    connected: boolean;
    dnsName?: string;
    ip?: string;
  };
  detectedPlugins: DetectedPluginSummary[];
  inactivePlugins: DetectedPluginSummary[];
  userPlugins: DetectedPluginSummary[];
  mcpSnippets: {
    localStdio: Record<string, unknown>;
    remoteHttp?: Record<string, unknown>;
    liveUiStdio: Record<string, unknown>;
  };
  recommendedCommands: string[];
}

const OPTIONAL_HINTS: Record<string, string> = {
  "agents-herdr": "Auto-detects herdr-core (hc) / herdr-app",
  "agents-rex": "Auto-detects SuperLogix rex CLI",
  "agents-t3": "Auto-detects local ~/.t3 Code threads",
  "agents-sessions": "Auto-detects local Claude Code, Codex CLI & Hermes sessions",
  "agents-devin": "Set DEVIN_API_KEY or [agents-devin] api_key in config.toml",
  "agents-cursor": "Set CURSOR_API_KEY or [agents-cursor] api_key in config.toml",
  "work-github": "Run `gh auth login` (uses your existing GitHub CLI session)",
  "work-todoist": "Set TODOIST_API_TOKEN or [todoist] token in config.toml",
  "work-calendar": "Add [[calendar]] name/url entries in config.toml",
  "work-linear": "Opt-in: set [linear] enabled = true + LINEAR_API_KEY",
  "desk-docker": "Auto-detects running Docker daemon",
  "desk-network": "Auto-detects Wi-Fi/LAN & Tailscale status",
  "desk-system": "Built-in cross-platform CPU/RAM/Battery collector",
  "usage-aggregator": "Auto-merges Claude, Codex, Gemini & T3 token usage",
};

function checkSocketAlive(path: string): Promise<boolean> {
  if (!existsSync(path)) return Promise.resolve(false);
  return new Promise((resolveDone) => {
    const sock = createConnection(path);
    const done = (ok: boolean) => {
      sock.destroy();
      resolveDone(ok);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    setTimeout(() => done(false), 500);
  });
}

export async function isServiceInstalled(): Promise<boolean> {
  const home = homedir();
  if (process.platform === "linux") {
    return existsSync(join(home, ".config", "systemd", "user", "tui-bridge.service"));
  }
  if (process.platform === "darwin") {
    return existsSync(join(home, "Library", "LaunchAgents", "dev.tuibridge.daemon.plist"));
  }
  return false;
}

export async function restartServiceIfRunning(): Promise<{ restarted: boolean; message: string }> {
  if (process.platform === "linux") {
    const active = await safeExec("systemctl", ["--user", "is-active", "tui-bridge.service"], { timeoutMs: 3000 });
    if (active.ok) {
      const res = await safeExec("systemctl", ["--user", "restart", "tui-bridge.service"], { timeoutMs: 10_000 });
      if (res.ok) return { restarted: true, message: "Restarted systemd user service (tui-bridge.service)" };
      return { restarted: false, message: `Could not restart tui-bridge.service: ${res.stderr || res.stdout}` };
    }
    return { restarted: false, message: "Background service not active (relaunch `tui-bridge` or run `tui-bridge service install`)." };
  }
  if (process.platform === "darwin") {
    const plist = join(homedir(), "Library", "LaunchAgents", "dev.tuibridge.daemon.plist");
    if (existsSync(plist)) {
      await safeExec("launchctl", ["unload", plist], { timeoutMs: 4000 });
      const load = await safeExec("launchctl", ["load", "-w", plist], { timeoutMs: 5000 });
      if (load.ok) return { restarted: true, message: "Restarted macOS LaunchAgent (dev.tuibridge.daemon)" };
      return { restarted: false, message: `Could not reload dev.tuibridge.daemon: ${load.stderr}` };
    }
    return { restarted: false, message: "Background LaunchAgent not installed (relaunch `tui-bridge` or run `tui-bridge service install`)." };
  }
  return { restarted: false, message: "Relaunch `tui-bridge` to pick up changes." };
}

export async function detectTailscaleInfo(): Promise<OnboardReport["tailscale"]> {
  const ts = await safeExec("tailscale", ["status", "--json"], { timeoutMs: 2500 });
  if (!ts.ok) {
    const which = await safeExec("which", ["tailscale"], { timeoutMs: 1500 });
    return { installed: which.ok, connected: false };
  }
  try {
    const data = JSON.parse(ts.stdout) as {
      BackendState?: string;
      Self?: { DNSName?: string; TailscaleIPs?: string[] };
    };
    const dnsName = data.Self?.DNSName ? data.Self.DNSName.replace(/\.$/, "") : undefined;
    const ip = data.Self?.TailscaleIPs?.[0];
    return {
      installed: true,
      connected: data.BackendState === "Running" || Boolean(ip),
      dnsName,
      ip,
    };
  } catch {
    return { installed: true, connected: false };
  }
}

export async function scanOnboarding(cfg: BridgeConfig, explicitConfigPath?: string): Promise<OnboardReport> {
  const nodeMajor = Number(process.versions.node.split(".")[0] || "0");
  const cfgPath = explicitConfigPath || process.env["TUI_BRIDGE_CONFIG"] || join(configDir(), "config.toml");
  const cfgExists = existsSync(cfgPath);
  let cfgMode: string | undefined;
  if (cfgExists) {
    try {
      cfgMode = (statSync(cfgPath).mode & 0o777).toString(8).padStart(3, "0");
    } catch {
      // ignore
    }
  }

  const [daemonRunning, serviceInstalled, tailscale, loaded] = await Promise.all([
    checkSocketAlive(cfg.socketPath),
    isServiceInstalled(),
    detectTailscaleInfo(),
    loadAllPlugins(cfg),
  ]);

  const summaries: DetectedPluginSummary[] = await Promise.all(
    loaded.map(async (entry) => {
      const m = entry.manifest;
      const ctx: PluginContext = {
        host: cfg.machineName,
        machineId: stableMachineId(cfg.machineName),
        config: cfg.plugins.config[m.id] ?? {},
        globalConfig: cfg,
        cacheDir: cacheDir(),
        stateDir: stateDir(),
        nowMs: () => Date.now(),
        log: () => {},
      };
      let detected = true;
      if (m.detect) {
        try {
          detected = Boolean(await m.detect(ctx));
        } catch {
          detected = false;
        }
      }
      return {
        id: m.id,
        name: m.name,
        kind: m.kind,
        scope: m.scope,
        source: entry.source,
        detected,
        description: m.description,
        hint: OPTIONAL_HINTS[m.id],
      };
    }),
  );

  const detectedPlugins = summaries.filter((p) => p.detected);
  const inactivePlugins = summaries.filter((p) => !p.detected);
  const userPlugins = summaries.filter((p) => p.source === "user");

  const dns = tailscale.dnsName || `${cfg.machineName}.<your-tailnet>.ts.net`;
  const mcpSnippets: OnboardReport["mcpSnippets"] = {
    localStdio: {
      mcpServers: {
        "tui-bridge": {
          command: "tui-bridge",
          args: ["mcp"],
        },
      },
    },
    liveUiStdio: {
      mcpServers: {
        "tui-bridge-ui": {
          command: "tui-bridge",
          args: ["tui-mcp"],
        },
      },
    },
  };
  if (cfg.role === "hub" || tailscale.connected) {
    mcpSnippets.remoteHttp = {
      mcpServers: {
        "tui-bridge": {
          url: `https://${dns}/mcp`,
          headers: { Authorization: "Bearer <YOUR_TUI_BRIDGE_TOKEN>" },
        },
      },
    };
  }

  const recommendedCommands: string[] = [];
  if (!cfgExists) recommendedCommands.push("tui-bridge init");
  if (!serviceInstalled) recommendedCommands.push("tui-bridge service install");
  if (cfg.role === "hub" && tailscale.connected) {
    recommendedCommands.push(`tailscale serve --bg http://127.0.0.1:${cfg.port}`);
  }
  recommendedCommands.push("tui-bridge");
  recommendedCommands.push("tui-bridge board setup --install");
  recommendedCommands.push('tui-bridge plugin prompt "Monitor my custom tool or API"');

  return {
    nodeVersion: process.versions.node,
    nodeOk: nodeMajor >= 24,
    platform: `${process.platform}/${process.arch}`,
    hostname: cfg.machineName,
    role: cfg.role,
    configPath: cfgPath,
    configExists: cfgExists,
    configMode: cfgMode,
    pluginsDir: join(configDir(), "plugins"),
    userDirs: cfg.plugins.userDirs,
    daemonRunning,
    serviceInstalled,
    tailscale,
    detectedPlugins,
    inactivePlugins,
    userPlugins,
    mcpSnippets,
    recommendedCommands,
  };
}

const useColor = () => Boolean(process.stdout.isTTY) && !process.env["NO_COLOR"];
const c = {
  bold: (s: string) => (useColor() ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor() ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s: string) => (useColor() ? `\x1b[32m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor() ? `\x1b[36m${s}\x1b[0m` : s),
  amber: (s: string) => (useColor() ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor() ? `\x1b[31m${s}\x1b[0m` : s),
};

function clipLine(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}

export async function runOnboardCommand(
  cfg: BridgeConfig,
  flags: Record<string, string | boolean>,
): Promise<void> {
  const explicitPath = typeof flags["config"] === "string" ? flags["config"] : undefined;
  const report = await scanOnboarding(cfg, explicitPath);

  if (flags["json"]) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const descMax = Math.max(36, Math.min(72, (process.stdout.columns || 100) - 48));
  process.stdout.write(
    `${c.bold("TUI Bridge")} ${c.dim("·")} Machine Readiness & Onboarding ${c.dim(`(${report.hostname} · ${report.platform})`)}\n`,
  );
  process.stdout.write(`${c.dim("─".repeat(72))}\n`);
  process.stdout.write(
    `  ${c.dim("Node.js   :")} v${report.nodeVersion} ${report.nodeOk ? c.green("✓") : c.red("✗ (requires Node 24+)")}\n`,
  );
  process.stdout.write(
    `  ${c.dim("Config    :")} ${report.configPath} ${report.configExists ? c.green(`✓ (mode ${report.configMode ?? "?"})`) : c.amber("○ not created yet (run `tui-bridge init`)")}\n`,
  );
  process.stdout.write(`  ${c.dim("Role      :")} ${c.cyan(report.role)}\n`);
  process.stdout.write(
    `  ${c.dim("Daemon    :")} ${report.daemonRunning ? c.green("✓ running") : c.amber("○ stopped")} ${c.dim("·")} boot service ${report.serviceInstalled ? c.green("installed ✓") : c.dim("not installed ○")}\n`,
  );
  process.stdout.write(
    `  ${c.dim("Tailscale :")} ${report.tailscale.connected ? c.green(`✓ ${report.tailscale.dnsName || report.tailscale.ip}`) : report.tailscale.installed ? c.amber("○ installed (not connected)") : c.dim("○ not installed")}\n`,
  );
  process.stdout.write(
    `  ${c.dim("Plugins   :")} ${report.pluginsDir} ${c.dim(`(${report.userPlugins.length} user drop-in)`)}\n`,
  );

  process.stdout.write(`\n${c.bold(`Auto-Detected & Ready (${report.detectedPlugins.length}):`)}\n`);
  for (const p of report.detectedPlugins) {
    process.stdout.write(
      `  ${c.green("✓")} ${c.bold(p.id.padEnd(19))} ${c.cyan(p.kind.padEnd(13))} ${c.dim(p.source.padEnd(7))} ${c.dim(clipLine(p.description, descMax))}\n`,
    );
  }

  if (report.inactivePlugins.length > 0) {
    process.stdout.write(`\n${c.bold(`Optional / Not Configured (${report.inactivePlugins.length}):`)}\n`);
    for (const p of report.inactivePlugins) {
      process.stdout.write(
        `  ${c.dim("○")} ${p.id.padEnd(19)} ${c.dim(clipLine(p.hint || p.description, descMax + 18))}\n`,
      );
    }
  }

  process.stdout.write(`\n${c.bold("Local Agent MCP Snippet")} ${c.dim("(Claude Code / Codex / T3 Code / Cursor)")}:\n`);
  process.stdout.write(
    `  { "mcpServers": { "tui-bridge": { "command": "tui-bridge", "args": ["mcp"] } } }\n`,
  );

  process.stdout.write(`\n${c.bold("Next Steps:")}\n`);
  for (const cmd of report.recommendedCommands) {
    process.stdout.write(`  ${c.cyan("$")} ${cmd}\n`);
  }
}

function escapeTomlString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function renderInitConfigToml(opts: {
  role: "standalone" | "hub" | "spoke";
  machineName: string;
  port: number;
  hubUrl?: string;
  authToken?: string;
  mcpAuthToken?: string;
  trustTailscaleUser?: string;
  userDirs?: string[];
  todoistToken?: string;
  devinApiKey?: string;
}): string {
  const lines: string[] = [
    "# TUI Bridge configuration (generated by `tui-bridge init`)",
    "# Permissions should remain 0600 (`chmod 600 ~/.config/tui-bridge/config.toml`).",
    "",
    "[daemon]",
    `role = "${opts.role}"`,
    `machine_name = "${escapeTomlString(opts.machineName)}"`,
    'bind_host = "127.0.0.1"',
    `port = ${opts.port}`,
  ];
  if (opts.role === "spoke" && opts.hubUrl) {
    lines.push(`hub_url = "${escapeTomlString(opts.hubUrl)}"`);
  }
  if (opts.authToken) {
    lines.push(`auth_token = "${escapeTomlString(opts.authToken)}"`);
  } else {
    lines.push('# auth_token = ""  # Required when exposing Hub/Spoke over Tailscale');
  }

  lines.push("", "[mcp]", "allow_actions = []");
  if (opts.mcpAuthToken) {
    lines.push(`auth_token = "${escapeTomlString(opts.mcpAuthToken)}"`);
  } else {
    lines.push('# auth_token = ""  # Optional separate token for remote POST /mcp clients');
  }
  if (opts.trustTailscaleUser) {
    lines.push(`trust_tailscale_users = ["${escapeTomlString(opts.trustTailscaleUser)}"]`);
    lines.push("tailscale_read_only = true");
  } else {
    lines.push('# trust_tailscale_users = ["you@example.com"]  # Opt-in zero-token Tailscale identity auth');
    lines.push("# tailscale_read_only = true");
  }

  const dirs = (opts.userDirs ?? []).filter(Boolean);
  lines.push(
    "",
    "[plugins]",
    "disabled = []",
    dirs.length > 0
      ? `user_dirs = [${dirs.map((d) => `"${escapeTomlString(d)}"`).join(", ")}]`
      : '# user_dirs = ["~/my-private-tui-bridge-plugins"]',
  );

  if (opts.todoistToken) {
    lines.push("", "[todoist]", `token = "${escapeTomlString(opts.todoistToken)}"`);
  } else {
    lines.push("", "# [todoist]", '# token = "your-todoist-api-token"');
  }

  if (opts.devinApiKey) {
    lines.push("", "[agents-devin]", `api_key = "${escapeTomlString(opts.devinApiKey)}"`);
  } else {
    lines.push("", "# [agents-devin]", '# api_key = "cog_..."');
  }

  lines.push(
    "",
    "# Optional ICS calendars:",
    "# [[calendar]]",
    '# name = "Work"',
    '# url = "https://calendar.google.com/calendar/ical/.../basic.ics"',
    "",
  );
  return lines.join("\n");
}

export async function runInitCommand(
  cfg: BridgeConfig,
  flags: Record<string, string | boolean>,
  installServiceFn: () => Promise<void>,
): Promise<void> {
  const explicitPath = typeof flags["config"] === "string" ? flags["config"] : undefined;
  const cfgPath = explicitPath || process.env["TUI_BRIDGE_CONFIG"] || join(configDir(), "config.toml");
  const nonInteractive = Boolean(flags["yes"]) || !process.stdin.isTTY;
  const force = Boolean(flags["force"]);

  const descMax = Math.max(40, Math.min(68, (process.stdout.columns || 100) - 28));
  process.stdout.write(`${c.bold("TUI Bridge Setup")} ${c.dim(`— scanning ${cfg.machineName}...`)}\n\n`);
  const report = await scanOnboarding(cfg, explicitPath);

  process.stdout.write(`${c.bold(`Detected on ${report.hostname}`)} ${c.dim(`(${report.platform}):`)}\n`);
  for (const p of report.detectedPlugins) {
    process.stdout.write(
      `  ${c.green("✓")} ${c.bold(p.id.padEnd(19))} ${c.dim(clipLine(p.description, descMax))}\n`,
    );
  }
  if (report.inactivePlugins.length > 0) {
    const n = report.inactivePlugins.length;
    process.stdout.write(
      `  ${c.dim(`(${n} optional ${n === 1 ? "plugin" : "plugins"} skipped silently until configured)`)}\n`,
    );
  }
  process.stdout.write("\n");

  let role: "standalone" | "hub" | "spoke" =
    flags["role"] === "hub" || flags["role"] === "spoke" || flags["role"] === "standalone"
      ? flags["role"]
      : cfg.role;
  let hubUrl = typeof flags["hub"] === "string" ? flags["hub"] : cfg.hubUrl;
  let authToken = typeof flags["token"] === "string" ? flags["token"] : cfg.authToken;
  let trustTailscaleUser = "";
  let todoistToken = "";
  const defaultPluginsDir = join(configDir(), "plugins");
  let userDirs: string[] = cfg.plugins.userDirs.filter((d) => d !== defaultPluginsDir);
  let wantService = Boolean(flags["install-service"]);
  let shouldWrite = !existsSync(cfgPath) || force;

  if (!nonInteractive) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ask = async (prompt: string): Promise<string | null> => {
      try {
        return (await rl.question(prompt)).trim();
      } catch {
        return null;
      }
    };
    try {
      if (existsSync(cfgPath) && !force) {
        const ans = await ask(`Config already exists at ${cfgPath}. Backup and regenerate? [y/N] `);
        if (ans === null) {
          process.stdout.write("\nSetup cancelled.\n");
          return;
        }
        shouldWrite = ans.toLowerCase() === "y" || ans.toLowerCase() === "yes";
      }

      if (shouldWrite) {
        const roleAns = await ask(
          `Machine role — standalone (1 host), hub (always-on primary), or spoke (secondary) [${role}]: `,
        );
        if (roleAns === null) {
          process.stdout.write("\nSetup cancelled.\n");
          return;
        }
        const roleLower = roleAns.toLowerCase();
        if (roleLower === "hub" || roleLower === "spoke" || roleLower === "standalone") {
          role = roleLower;
        }

        if (role === "hub") {
          if (!authToken) {
            authToken = randomBytes(24).toString("hex");
            process.stdout.write(`  ${c.green("✓")} Generated bearer token for Hub/Spoke auth (saved with 0600 perms).\n`);
          }
          if (report.tailscale.connected) {
            const tsUser = await ask(
              "Optional Tailscale login email for zero-token read-only MCP (Enter to skip): ",
            );
            if (tsUser === null) {
              process.stdout.write("\nSetup cancelled.\n");
              return;
            }
            if (tsUser) trustTailscaleUser = tsUser;
          }
        } else if (role === "spoke") {
          const hubAns = await ask(
            `Hub URL (e.g. https://hub.<tailnet>.ts.net)${hubUrl ? ` [${hubUrl}]` : ""}: `,
          );
          if (hubAns === null) {
            process.stdout.write("\nSetup cancelled.\n");
            return;
          }
          if (hubAns) hubUrl = hubAns;
          const tokAns = await ask(
            "Hub bearer token (paste from Hub's config.toml, Enter to set later): ",
          );
          if (tokAns === null) {
            process.stdout.write("\nSetup cancelled.\n");
            return;
          }
          if (tokAns) authToken = tokAns;
        }

        if (!report.detectedPlugins.some((p) => p.id === "work-todoist")) {
          const tdAns = await ask("Optional Todoist API token (Enter to skip): ");
          if (tdAns === null) {
            process.stdout.write("\nSetup cancelled.\n");
            return;
          }
          if (tdAns) todoistToken = tdAns;
        }

        const extraDir = await ask("Optional extra drop-in plugin directory (Enter to skip): ");
        if (extraDir === null) {
          process.stdout.write("\nSetup cancelled.\n");
          return;
        }
        if (extraDir && !userDirs.includes(extraDir)) {
          userDirs.push(extraDir);
        }
      }

      if (!report.serviceInstalled && !wantService) {
        const svcAns = await ask("Install & start the background daemon service now? [Y/n] ");
        if (svcAns === null) {
          process.stdout.write("\nSetup cancelled.\n");
          return;
        }
        const lower = svcAns.toLowerCase();
        wantService = lower === "" || lower === "y" || lower === "yes";
      }
    } finally {
      rl.close();
    }
  } else {
    if (role === "hub" && !authToken) {
      authToken = randomBytes(24).toString("hex");
    }
  }

  mkdirSync(dirname(cfgPath), { recursive: true, mode: 0o700 });
  mkdirSync(join(configDir(), "plugins"), { recursive: true, mode: 0o700 });

  if (shouldWrite) {
    if (existsSync(cfgPath)) {
      const backup = `${cfgPath}.bak.${Date.now()}`;
      copyFileSync(cfgPath, backup);
      process.stdout.write(`Backed up previous config to ${backup}\n`);
    }
    const content = renderInitConfigToml({
      role,
      machineName: cfg.machineName,
      port: cfg.port,
      hubUrl,
      authToken,
      trustTailscaleUser: trustTailscaleUser || undefined,
      userDirs,
      todoistToken: todoistToken || undefined,
    });
    writeFileSync(cfgPath, content, { encoding: "utf8", mode: 0o600 });
    process.stdout.write(`✓ Wrote ${cfgPath} (mode 0600, role=${role})\n`);
  } else {
    process.stdout.write(`Kept existing config at ${cfgPath}\n`);
  }

  if (wantService) {
    await installServiceFn();
  }

  const dns = report.tailscale.dnsName || `${cfg.machineName}.<your-tailnet>.ts.net`;
  process.stdout.write(`\n${c.green("✓ Setup complete!")} ${c.bold("Quick next commands:")}\n`);
  if (role === "hub") {
    process.stdout.write(`  1. Expose Hub privately on your tailnet:\n`);
    process.stdout.write(`       ${c.cyan(`tailscale serve --bg http://127.0.0.1:${cfg.port}`)}\n`);
    process.stdout.write(`     Remote MCP endpoint: ${c.cyan(`https://${dns}/mcp`)}\n`);
  }
  process.stdout.write(`  • Launch TUI        : ${c.cyan("tui-bridge")}\n`);
  process.stdout.write(`  • Try 3-host demo   : ${c.cyan("tui-bridge --demo")}\n`);
  process.stdout.write(`  • Install a plugin  : ${c.cyan("tui-bridge plugin install <owner/repo-or-path>")}\n`);
  process.stdout.write(`  • Build with an AI  : ${c.cyan('tui-bridge plugin prompt "Monitor Vercel deploys"')}\n`);
  process.stdout.write(`\n${c.bold("MCP Client Config")} ${c.dim("(Claude Code / Codex / T3 Code / Cursor)")}:\n`);
  process.stdout.write(
    `  { "mcpServers": { "tui-bridge": { "command": "tui-bridge", "args": ["mcp"] } } }\n`,
  );
}
