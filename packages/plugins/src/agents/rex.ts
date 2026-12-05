import { spawn, type ChildProcess } from "node:child_process";
import { basename } from "node:path";
import {
  definePlugin,
  openExternalUrl,
  safeExec,
  type AgentItem,
  type AgentStatus,
} from "@tui-bridge/sdk";

type SubAgentNode = NonNullable<AgentItem["graph"]>[number];

const KNOWN_AGENTS: Record<string, { kind: string; label: string }> = {
  claude: { kind: "claude", label: "Claude" },
  codex: { kind: "codex", label: "Codex" },
  grok: { kind: "grok", label: "Grok" },
  opencode: { kind: "opencode", label: "OpenCode" },
  devin: { kind: "devin", label: "Devin" },
  gemini: { kind: "gemini", label: "Gemini" },
  pi: { kind: "pi", label: "Pi" },
  hermes: { kind: "hermes", label: "Hermes" },
  "cursor-agent": { kind: "cursor", label: "Cursor" },
  amp: { kind: "amp", label: "Amp" },
  aider: { kind: "aider", label: "Aider" },
  copilot: { kind: "copilot", label: "Copilot" },
};

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export interface RexProgramStatusRecord {
  id?: string;
  app?: string;
  effective_app?: string;
  state: "idle" | "working" | "done" | "blocked" | "error" | string;
  kind?: "permission" | "question" | "auth" | string;
  title?: string;
  msg?: string;
  progress?: number | null;
  updated_at?: string;
  owner?: { name?: string; pid?: number } | null;
}

export interface RexListeningPort {
  address: string;
  port: number;
  pid?: number;
  processName: string;
  blockId: string;
  sessionLabel: string;
  host: string;
  url: string;
}

export interface RexClientSummary {
  clientId: string;
  kind: string;
  platform: string;
  name: string;
  version: string;
  label: string;
  state: string;
  sessionCount: number;
}

// Event-driven watcher (`rex events --all --json`): avoids unnecessary CLI subprocess polling when Rex is quiet!
interface RexEventWatcherState {
  proc: ChildProcess | null;
  dirty: boolean;
  lastCollectAt: number;
  cachedAgents: AgentItem[];
  lastEventType: string;
  eventCount: number;
  started: boolean;
}

const watcher: RexEventWatcherState = {
  proc: null,
  dirty: true,
  lastCollectAt: 0,
  cachedAgents: [],
  lastEventType: "",
  eventCount: 0,
  started: false,
};

function ensureRexEventWatcher(): void {
  if (watcher.started) return;
  watcher.started = true;
  try {
    const child = spawn("rex", ["events", "--all", "--json", "--autostart=false"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    watcher.proc = child;
    child.unref?.();
    let buf = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          watcher.dirty = true;
          watcher.eventCount++;
          try {
            const ev = JSON.parse(line) as { type?: string };
            if (ev.type) watcher.lastEventType = ev.type;
          } catch {
            // ignore non-JSON lines
          }
        }
        idx = buf.indexOf("\n");
      }
    });
    const cleanup = () => {
      watcher.proc = null;
      watcher.started = false;
      watcher.dirty = true;
    };
    child.once("exit", cleanup);
    child.once("error", cleanup);
    process.once("exit", () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    });
  } catch {
    watcher.started = false;
  }
}

export function stopRexEventWatcher(): void {
  if (watcher.proc) {
    try {
      watcher.proc.kill();
    } catch {
      // ignore
    }
    watcher.proc = null;
  }
  watcher.started = false;
  watcher.dirty = true;
}

function cleanTailLine(raw: string): string {
  const lines = raw
    .replace(ANSI_RE, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(
      (l) =>
        l.length > 3 &&
        !/^[❯$%#>]+$/.test(l) &&
        !/^~\s*\d+[smh]?$/.test(l) &&
        !/^←\s*for\s+agents/i.test(l) &&
        !/^\?\s*for\s+shortcuts/i.test(l) &&
        !/^[─━═┄┈\s]+$/.test(l),
    );
  return (lines[lines.length - 1] || "").slice(0, 140);
}

function matchKnownAgent(
  name: string,
  argv0: string,
  title: string,
  appName = "",
): { kind: string; label: string } | null {
  const hay = `${appName} ${name} ${argv0} ${title}`.toLowerCase();
  for (const [key, info] of Object.entries(KNOWN_AGENTS)) {
    if (
      appName.toLowerCase() === key ||
      name.toLowerCase() === key ||
      argv0.toLowerCase().includes(key) ||
      hay.includes(key)
    ) {
      return info;
    }
  }
  return null;
}

export function serverArgs(server?: string): string[] {
  return server ? ["-S", server, "--autostart=false"] : ["--autostart=false"];
}

export function mapProgramStatus(records: readonly RexProgramStatusRecord[]): {
  status: AgentStatus;
  statusLabel: string;
  latest: string;
  title: string;
  app: string;
  sinceMs: number | null;
  graph: SubAgentNode[];
} {
  if (records.length === 0) {
    return {
      status: "working",
      statusLabel: "WORKING",
      latest: "",
      title: "",
      app: "",
      sinceMs: null,
      graph: [],
    };
  }

  // Pick highest-urgency root or active record as primary status
  const rank = (s: string) =>
    s === "blocked" ? 0 : s === "error" ? 1 : s === "working" ? 2 : s === "done" ? 3 : 4;
  const sorted = [...records].sort((a, b) => rank(a.state) - rank(b.state));
  const primary = sorted[0]!;

  let status: AgentStatus = "working";
  let statusLabel = "WORKING";
  const st = (primary.state || "").toLowerCase();
  const kind = (primary.kind || "").toLowerCase();

  if (st === "blocked") {
    status = "blocked";
    statusLabel =
      kind === "permission"
        ? "APPROVAL"
        : kind === "question"
          ? "QUESTION"
          : kind === "auth"
            ? "AUTH NEEDED"
            : "BLOCKED";
  } else if (st === "error" || st === "failed") {
    status = "blocked";
    statusLabel = "ERROR";
  } else if (st === "done" || st === "finished") {
    status = "review";
    statusLabel = "REVIEW READY";
  } else if (st === "idle") {
    status = "idle";
    statusLabel = "READY";
  } else {
    status = "working";
    const pct = typeof primary.progress === "number" && primary.progress >= 0 && primary.progress <= 100
      ? ` ${primary.progress}%`
      : "";
    statusLabel = `WORKING${pct}`;
  }

  // Hierarchical OSC 7501 child records (non-primary records, e.g. id with `/`) -> sub-agent graph nodes!
  const graph: SubAgentNode[] = [];
  for (const r of records) {
    if (r === primary) continue;
    if (r.id || r.title || r.msg) {
      const childSt: SubAgentNode["status"] =
        r.state === "blocked" || r.state === "error"
          ? "blocked"
          : r.state === "done" || r.state === "idle"
            ? "done"
            : "working";
      const rid = r.id || r.title || `sub-${graph.length + 1}`;
      graph.push({
        id: rid,
        label: r.title || rid.split("/").pop() || r.effective_app || r.app || "task",
        status: childSt,
        detail: r.msg || (typeof r.progress === "number" ? `${r.progress}%` : undefined),
      });
    }
  }

  const parsedAt = primary.updated_at ? Date.parse(primary.updated_at) : Number.NaN;
  return {
    status,
    statusLabel,
    latest: (primary.msg || "").trim().slice(0, 160),
    title: (primary.title || "").trim(),
    app: (primary.effective_app || primary.app || primary.owner?.name || "").trim(),
    sinceMs: Number.isFinite(parsedAt) ? parsedAt : null,
    graph,
  };
}

export async function listRexSessionsAndBlocks(server?: string): Promise<
  Array<{
    sessionId: string;
    sessionLabel: string;
    blocks: Array<Record<string, unknown>>;
  }>
> {
  const sArgs = serverArgs(server);
  const sessRes = await safeExec("rex", ["session", "ls", "--json", ...sArgs], { timeoutMs: 2500 });
  if (!sessRes.ok) return [];

  let sessions: Array<{ session_id?: string; label?: string }> = [];
  try {
    const parsed = JSON.parse(sessRes.stdout) as { sessions?: Array<{ session_id?: string; label?: string }> };
    sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  } catch {
    return [];
  }

  return Promise.all(
    sessions.slice(0, 12).map(async (s) => {
      const sessionId = String(s.session_id || "");
      const sessionLabel = String(s.label || "");
      if (!sessionId) return { sessionId: "", sessionLabel, blocks: [] };
      const bRes = await safeExec("rex", ["block", "ls", "-s", sessionId, "--json", ...sArgs], {
        timeoutMs: 2500,
      });
      if (!bRes.ok) return { sessionId, sessionLabel, blocks: [] };
      try {
        const parsed = JSON.parse(bRes.stdout) as { blocks?: Array<Record<string, unknown>> };
        return {
          sessionId,
          sessionLabel,
          blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
        };
      } catch {
        return { sessionId, sessionLabel, blocks: [] };
      }
    }),
  );
}

export async function collectRexListeningPorts(
  hostLabel: string,
  server?: string,
): Promise<RexListeningPort[]> {
  const sArgs = serverArgs(server);
  const sessions = await listRexSessionsAndBlocks(server);
  const shellBlocks = sessions.flatMap((s) =>
    s.blocks
      .filter((b) => String(b["flavor"] || "").includes("terminal.shell"))
      .map((b) => ({ blockId: String(b["block_id"] || ""), sessionLabel: s.sessionLabel })),
  );

  const found: RexListeningPort[] = [];
  await Promise.all(
    shellBlocks.slice(0, 20).map(async ({ blockId, sessionLabel }) => {
      if (!blockId) return;
      const res = await safeExec("rex", ["block", "call", "-b", blockId, "ports", ...sArgs], {
        timeoutMs: 2000,
      });
      if (!res.ok) return;
      try {
        const parsed = JSON.parse(res.stdout) as {
          ports?: Array<{ address?: string; port?: number; pid?: number }>;
          processes?: Array<{ pid?: number; name?: string; script?: string }>;
        };
        const procMap = new Map<number, string>();
        for (const p of parsed.processes ?? []) {
          if (typeof p.pid === "number") {
            const label = p.script ? basename(p.script) : p.name || "proc";
            procMap.set(p.pid, label);
          }
        }
        for (const pt of parsed.ports ?? []) {
          if (typeof pt.port !== "number" || pt.port <= 0) continue;
          const address = pt.address || "127.0.0.1";
          const hostForUrl =
            address === "0.0.0.0" || address === "::" || address === "::1" ? "127.0.0.1" : address;
          found.push({
            address,
            port: pt.port,
            pid: pt.pid,
            processName: (typeof pt.pid === "number" ? procMap.get(pt.pid) : undefined) || "server",
            blockId,
            sessionLabel,
            host: hostLabel,
            url: `http://${hostForUrl}:${pt.port}`,
          });
        }
      } catch {
        // ignore
      }
    }),
  );

  // Deduplicate by port+blockId
  const seen = new Set<string>();
  return found
    .filter((p) => {
      const k = `${p.blockId}:${p.port}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.port - b.port);
}

export async function listRexClients(server?: string): Promise<RexClientSummary[]> {
  const res = await safeExec("rex", ["client", "ls", "--json", ...serverArgs(server)], { timeoutMs: 2000 });
  if (!res.ok) return [];
  try {
    const parsed = JSON.parse(res.stdout) as {
      clients?: Array<{
        client_id?: string;
        info?: { kind?: string; platform?: string; name?: string; version?: string; label?: string };
        connection_state?: string;
        session_ids?: string[];
      }>;
    };
    return (parsed.clients ?? []).map((cl) => ({
      clientId: cl.client_id || "",
      kind: cl.info?.kind || "cli",
      platform: cl.info?.platform || "",
      name: cl.info?.name || "rex",
      version: cl.info?.version || "",
      label: cl.info?.label || "",
      state: cl.connection_state || "connected",
      sessionCount: Array.isArray(cl.session_ids) ? cl.session_ids.length : 0,
    }));
  } catch {
    return [];
  }
}

async function captureFormattedOutput(
  blockId: string,
  lines: number,
  server?: string,
): Promise<{ ok: boolean; output: string; error?: string }> {
  const sArgs = serverArgs(server);
  const fmtRes = await safeExec(
    "rex",
    [
      "block",
      "call",
      "-b",
      blockId,
      "format",
      ...sArgs,
      JSON.stringify({ format: "plain", trim: true, unwrap: true, max_bytes: 16384 }),
    ],
    { timeoutMs: 2500 },
  );
  if (fmtRes.ok) {
    try {
      const parsed = JSON.parse(fmtRes.stdout) as { text?: string; output?: string; data?: string };
      const body = parsed.text ?? parsed.output ?? parsed.data;
      if (typeof body === "string" && body.trim().length > 0) {
        const tail = body.replace(ANSI_RE, "").split(/\r?\n/).slice(-lines).join("\n").slice(-6000);
        return { ok: true, output: tail };
      }
    } catch {
      // fall through to `rex capture`
    }
  }
  const cap = await safeExec("rex", ["capture", "-b", blockId, ...sArgs], { timeoutMs: 3000 });
  if (!cap.ok) return { ok: false, output: "", error: cap.stderr.trim() || "capture failed" };
  const tail = cap.stdout.replace(ANSI_RE, "").split(/\r?\n/).slice(-lines).join("\n").slice(-6000);
  return { ok: true, output: tail };
}

async function collectFromRexServer(
  hostLabel: string,
  server: string | undefined,
  localHost: string,
  nowMs: number,
): Promise<AgentItem[]> {
  const sArgs = serverArgs(server);
  const sessions = await listRexSessionsAndBlocks(server);
  if (sessions.length === 0) return [];

  const shellBlocks: Array<Record<string, unknown>> = sessions.flatMap((s) =>
    s.blocks
      .filter((b) => String(b["flavor"] || "").includes("terminal.shell"))
      .map((b): Record<string, unknown> => ({ ...b, __sessionLabel: s.sessionLabel })),
  );

  const agents: AgentItem[] = [];
  await Promise.all(
    shellBlocks.slice(0, 24).map(async (b) => {
      const blockId = String(b["block_id"] || "");
      if (!blockId) return;

      const [procRes, titleRes, statusRes, resumeRes] = await Promise.all([
        safeExec("rex", ["block", "call", "-b", blockId, "process", ...sArgs], { timeoutMs: 2000 }),
        safeExec("rex", ["block", "call", "-b", blockId, "title", ...sArgs], { timeoutMs: 2000 }),
        safeExec("rex", ["block", "call", "-b", blockId, "program_status", ...sArgs], { timeoutMs: 2000 }),
        safeExec("rex", ["block", "call", "-b", blockId, "program_resume_records", ...sArgs], {
          timeoutMs: 2000,
        }),
      ]);

      let fgName = "";
      let fgArgv0 = "";
      let cwd = "";
      if (procRes.ok) {
        try {
          const p = JSON.parse(procRes.stdout) as {
            foreground?: { name?: string; argv0?: string; cwd?: string };
            child?: { name?: string; argv0?: string; cwd?: string };
          };
          fgName = p.foreground?.name || p.child?.name || "";
          fgArgv0 = p.foreground?.argv0 || p.child?.argv0 || "";
          cwd = p.foreground?.cwd || p.child?.cwd || "";
        } catch {
          // ignore
        }
      }

      // Safely inspect ONLY program basename from program_resume_records (NEVER log/store flags or env vars!)
      let resumeProgramName = "";
      if (resumeRes.ok) {
        try {
          const rr = JSON.parse(resumeRes.stdout) as {
            records?: Array<{ chosen?: boolean; command?: string[] }>;
          };
          const chosen = rr.records?.find((r) => r.chosen) ?? rr.records?.[0];
          const bin = chosen?.command?.[0];
          if (typeof bin === "string" && bin.trim()) {
            resumeProgramName = basename(bin.trim());
          }
        } catch {
          // ignore
        }
      }

      let termTitle = "";
      if (titleRes.ok) {
        try {
          const t = JSON.parse(titleRes.stdout) as { title?: string };
          termTitle = t.title || "";
        } catch {
          // ignore
        }
      }

      let progRecords: RexProgramStatusRecord[] = [];
      if (statusRes.ok) {
        try {
          const ps = JSON.parse(statusRes.stdout) as { records?: RexProgramStatusRecord[] };
          progRecords = Array.isArray(ps.records) ? ps.records : [];
        } catch {
          // ignore
        }
      }

      // Ignore our own tui-bridge pane so TUI Bridge doesn't list itself as a coding agent!
      const mappedStatus = mapProgramStatus(progRecords);
      if (mappedStatus.app.toLowerCase() === "tui-bridge") return;

      const matched = matchKnownAgent(fgName || resumeProgramName, fgArgv0, termTitle, mappedStatus.app);
      if (!matched && progRecords.length === 0) {
        return;
      }

      const workspace = cwd
        ? basename(cwd)
        : String(b["__sessionLabel"] || b["label"] || "Rex");

      let latest = mappedStatus.latest;
      if (!latest) {
        const cap = await captureFormattedOutput(blockId, 20, server);
        if (cap.ok) latest = cleanTailLine(cap.output);
      }
      if (!latest) latest = termTitle || fgName || mappedStatus.app || "Running in Rex";

      const resumeCmd = server
        ? `rex -S ${server} block focus ${blockId}`
        : `rex block focus ${blockId}`;

      const cleanTitle = termTitle.includes(" | ") ? termTitle.split(" | ")[0]!.trim() : termTitle;
      const isGenericShellTitle = /^(node|python3?|zsh|bash|fish|sh)(\s|$)/i.test(cleanTitle);
      const displayName =
        mappedStatus.title ||
        (cleanTitle && !cleanTitle.includes("@") && !isGenericShellTitle
          ? cleanTitle
          : `${matched?.label || mappedStatus.app || fgName || "Rex"} · ${workspace}`);

      agents.push({
        id: `rex:${hostLabel}:${blockId}`,
        name: displayName,
        kind: matched?.kind || "rex",
        kindLabel: `Rex · ${matched?.label || mappedStatus.app || fgName || "Block"}`,
        workspace,
        host: hostLabel,
        status: mappedStatus.status,
        statusLabel: mappedStatus.statusLabel,
        activity: mappedStatus.statusLabel,
        latest,
        sinceMs: mappedStatus.sinceMs ?? nowMs,
        graph: mappedStatus.graph.length > 0 ? mappedStatus.graph : undefined,
        jump: {
          kind: "resume",
          target: blockId,
          cwd: cwd || undefined,
          workspace,
          resumeCommand: resumeCmd,
        },
        actions: [
          {
            id: "focus",
            pluginId: "agents-rex",
            label: "Focus Rex Block",
            host: localHost,
            args: { blockId, ...(server ? { server } : {}) },
            mutating: true,
          },
          {
            id: "send",
            pluginId: "agents-rex",
            label: "Reply",
            host: localHost,
            args: { blockId, ...(server ? { server } : {}) },
            mutating: true,
          },
          {
            id: "interrupt",
            pluginId: "agents-rex",
            label: "Interrupt (Ctrl+C)",
            host: localHost,
            args: { blockId, ...(server ? { server } : {}) },
            mutating: true,
          },
        ],
      });
    }),
  );

  return agents;
}

export const rexPlugin = definePlugin({
  id: "agents-rex",
  name: "Superlogical Rex",
  version: "1.0.0",
  description:
    "Event-driven Superlogical Rex integration (OSC 7501 program status, clean capture, focus, reply, interrupt, and ports/sessions MCP)",
  kind: "agent-source",
  scope: "machine",
  pollIntervalMs: 4000,

  async detect() {
    const res = await safeExec("which", ["rex"], { timeoutMs: 1500 });
    return res.ok;
  },

  async collect(ctx) {
    const now = ctx.nowMs();
    ensureRexEventWatcher();

    // Fast path: if event watcher is healthy, zero events arrived, and cache is < 15s old, skip spawning subprocesses!
    if (watcher.proc && !watcher.dirty && now - watcher.lastCollectAt < 15_000) {
      return { agents: watcher.cachedAgents };
    }

    const targets: Array<{ hostLabel: string; server?: string }> = [{ hostLabel: ctx.host }];

    // Optional explicit additional servers (e.g. shared-server sockets) from [agents-rex] servers = [...]
    const extraServers = Array.isArray(ctx.config["servers"])
      ? ctx.config["servers"].filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    for (const s of extraServers) {
      targets.push({ hostLabel: s, server: s });
    }

    // Avoid duplicate SSH polling across Hub/Spoke machines that already run TUI Bridge locally:
    // default include_remote_hosts = true only in standalone mode (or when explicitly enabled in config.toml).
    const includeRemote =
      typeof ctx.config["include_remote_hosts"] === "boolean"
        ? ctx.config["include_remote_hosts"]
        : ctx.globalConfig.role === "standalone";

    if (includeRemote) {
      const hostsRes = await safeExec("rex", ["hosts", "--json", "--autostart=false"], { timeoutMs: 2000 });
      if (hostsRes.ok) {
        try {
          const parsed = JSON.parse(hostsRes.stdout) as {
            hosts?: Array<{
              label?: string;
              this_machine?: boolean;
              reached?: boolean;
              host?: { label?: string };
            }>;
          };
          for (const h of parsed.hosts ?? []) {
            const label = h.label || h.host?.label || "";
            if (label && !h.this_machine && h.reached !== false && !targets.some((t) => t.hostLabel === label)) {
              targets.push({ hostLabel: label, server: label });
            }
          }
        } catch {
          // ignore
        }
      }
    }

    const batches = await Promise.all(
      targets.slice(0, 6).map((t) => collectFromRexServer(t.hostLabel, t.server, ctx.host, now)),
    );
    const agents = batches.flat();
    watcher.cachedAgents = agents;
    watcher.lastCollectAt = now;
    watcher.dirty = false;
    return { agents };
  },

  actions: {
    focus: {
      id: "focus",
      description: "Focus (and optionally zoom) a Superlogical Rex terminal block",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          blockId: { type: "string" },
          server: { type: "string" },
          zoom: { type: "boolean" },
        },
        required: ["blockId"],
      },
      async run(_ctx, args) {
        const blockId = String(args["blockId"] || "");
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        if (!blockId) return { ok: false, message: "Missing blockId" };
        const res = await safeExec("rex", ["block", "focus", blockId, ...serverArgs(server)], {
          timeoutMs: 3000,
        });
        if (res.ok && args["zoom"] === true) {
          await safeExec("rex", ["zoom", "-b", blockId, ...serverArgs(server)], { timeoutMs: 2000 });
        }
        return res.ok
          ? { ok: true, message: `Focused Rex block ${blockId}` }
          : { ok: false, message: res.stderr.trim() || "Failed to focus Rex block" };
      },
    },
    send: {
      id: "send",
      description: "Send text + Enter to a Superlogical Rex terminal block",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          blockId: { type: "string" },
          text: { type: "string" },
          server: { type: "string" },
        },
        required: ["blockId", "text"],
      },
      async run(_ctx, args) {
        const blockId = String(args["blockId"] || "");
        const text = String(args["text"] || "").trim();
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        if (!blockId || !text) return { ok: false, message: "Missing blockId or text" };
        const sendRes = await safeExec("rex", ["send", "-b", blockId, ...serverArgs(server), "--", text], {
          timeoutMs: 3000,
        });
        if (!sendRes.ok) {
          return { ok: false, message: sendRes.stderr.trim() || "Failed to send to Rex block" };
        }
        const keyRes = await safeExec("rex", ["send-key", "-b", blockId, ...serverArgs(server), "enter"], {
          timeoutMs: 2000,
        });
        watcher.dirty = true;
        return keyRes.ok
          ? { ok: true, message: `Sent reply to Rex block ${blockId}` }
          : { ok: true, message: `Sent text to Rex block ${blockId}` };
      },
    },
    interrupt: {
      id: "interrupt",
      description: "Send Ctrl+C interrupt to a Superlogical Rex terminal block",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          blockId: { type: "string" },
          server: { type: "string" },
        },
        required: ["blockId"],
      },
      async run(_ctx, args) {
        const blockId = String(args["blockId"] || "");
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        if (!blockId) return { ok: false, message: "Missing blockId" };
        const res = await safeExec("rex", ["send-key", "-b", blockId, ...serverArgs(server), "ctrl+c"], {
          timeoutMs: 2500,
        });
        watcher.dirty = true;
        return res.ok
          ? { ok: true, message: `Sent Ctrl+C to Rex block ${blockId}` }
          : { ok: false, message: res.stderr.trim() || "Failed to interrupt Rex block" };
      },
    },
    open_url: {
      id: "open_url",
      description: "Open a URL or localhost dev server on the active Rex client (auto-forwards localhost)",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        const url = String(args["url"] || "").trim();
        if (!url) return { ok: false, message: "Missing url" };
        return openExternalUrl(url, { preferRex: true });
      },
    },
    read_output: {
      id: "read_output",
      description: "Capture clean formatted terminal output from a Rex block",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { blockId: { type: "string" }, lines: { type: "number" }, server: { type: "string" } },
        required: ["blockId"],
      },
      async run(_ctx, args) {
        const blockId = String(args["blockId"] || args["target"] || "");
        const lines = Math.min(120, Math.max(5, Number(args["lines"] || 40)));
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        if (!blockId) return { ok: false, message: "Missing blockId" };
        const cap = await captureFormattedOutput(blockId, lines, server);
        if (!cap.ok) return { ok: false, message: cap.error || "capture failed" };
        return { ok: true, message: `Captured ${lines} lines from ${blockId}`, data: { blockId, output: cap.output } };
      },
    },
  },

  mcpTools: [
    {
      name: "sessions",
      description: "List Rex sessions, blocks, and active OSC 7501 program statuses on this host",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: { server: { type: "string", description: "Optional Rex host label or server address" } },
      },
      async run(ctx, args) {
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        const sessions = await listRexSessionsAndBlocks(server);
        return {
          host: server || ctx.host,
          sessionCount: sessions.length,
          sessions: sessions.map((s) => ({
            sessionId: s.sessionId,
            label: s.sessionLabel,
            blockCount: s.blocks.length,
            blocks: s.blocks.map((b) => ({
              blockId: b["block_id"],
              label: b["label"],
              flavor: b["flavor"],
            })),
          })),
        };
      },
    },
    {
      name: "capture",
      description: "Capture clean formatted recent terminal output from a Superlogical Rex block",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          blockId: { type: "string" },
          lines: { type: "number" },
          server: { type: "string" },
        },
        required: ["blockId"],
      },
      async run(_ctx, args) {
        const blockId = String(args["blockId"] || "");
        const lines = Math.min(120, Math.max(5, Number(args["lines"] || 30)));
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        const cap = await captureFormattedOutput(blockId, lines, server);
        if (!cap.ok) return { ok: false, error: cap.error || "capture failed" };
        return { ok: true, blockId, output: cap.output };
      },
    },
    {
      name: "ports",
      description: "List live listening TCP dev-server ports inside Rex terminal blocks",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: { server: { type: "string", description: "Optional Rex host label or server address" } },
      },
      async run(ctx, args) {
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        const ports = await collectRexListeningPorts(server || ctx.host, server);
        return { host: server || ctx.host, count: ports.length, ports };
      },
    },
    {
      name: "clients",
      description: "List Rex clients (macOS app, CLI, remote) currently connected to the Rex server",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: { server: { type: "string", description: "Optional Rex host label or server address" } },
      },
      async run(ctx, args) {
        const server = typeof args["server"] === "string" ? args["server"] : undefined;
        const clients = await listRexClients(server);
        return { host: server || ctx.host, count: clients.length, clients };
      },
    },
  ],
});
