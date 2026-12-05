import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  definePlugin,
  safeExec,
  type AgentItem,
  type AgentStatus,
  type GraphNode,
} from "@tui-bridge/sdk";

const KNOWN_AGENTS = new Set([
  "claude",
  "codex",
  "grok",
  "opencode",
  "gemini",
  "pi",
  "devin",
  "cursor",
  "hermes",
  "aider",
  "amp",
  "goose",
  "cline",
  "kiro",
  "copilot",
]);

const SHELL_NAMES = new Set(["bash", "zsh", "fish", "sh", "nu", "nushell", "pwsh", "tcsh", "dash"]);
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function cleanTailPreview(raw: string): string {
  const lines = raw
    .replace(ANSI_RE, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 3 &&
        !/^[❯$%#>^C/]+$/.test(l) &&
        !/^~\s*\d+[smh]?$/.test(l) &&
        !/^[─━═┄┈\s]+$/.test(l),
    );
  return (lines[lines.length - 1] || "").slice(0, 140);
}

function mapHerdrStatus(raw: string): { status: AgentStatus; label: string } {
  const s = raw.toLowerCase();
  if (s === "blocked" || s === "approval" || s === "needs_input" || s === "input" || s === "permission") {
    return { status: "blocked", label: "BLOCKED" };
  }
  if (s === "done" || s === "review" || s === "waiting" || s === "finished") {
    return { status: "review", label: "REVIEW READY" };
  }
  if (s === "working" || s === "running" || s === "busy" || s === "thinking" || s === "streaming") {
    return { status: "working", label: "WORKING" };
  }
  if (s === "idle" || s === "ready") return { status: "idle", label: "READY" };
  return { status: "idle", label: raw ? raw.toUpperCase() : "READY" };
}

function kindLabel(kind: string): string {
  const map: Record<string, string> = {
    claude: "Claude",
    codex: "Codex",
    grok: "Grok",
    opencode: "OpenCode",
    gemini: "Gemini",
    pi: "Pi",
    devin: "Devin",
    cursor: "Cursor",
    hermes: "Hermes",
    aider: "Aider",
    amp: "Amp",
  };
  return map[kind.toLowerCase()] || (kind ? kind[0]!.toUpperCase() + kind.slice(1) : "Agent");
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolveHerdrCoreBin(): string | null {
  const home = homedir();
  const candidates = [
    join(home, ".local", "bin", "herdr-core"),
    join(home, ".local", "bin", "hc"),
    "/usr/local/bin/herdr-core",
    "/usr/bin/herdr-core",
    "/opt/homebrew/bin/herdr-core",
    "/opt/homebrew/bin/hc",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

interface HerdrCoreLsTerminal {
  address: string;
  agent?: string;
  cwd?: string;
  state?: string;
  status?: string | { app?: string; state?: string } | null;
  turn?: number;
  where?: string;
  parent?: string | null;
}

interface HerdrCoreDetail {
  address: string;
  cwd?: string;
  title?: string;
  name?: string | null;
  state?: string;
  parent?: string | null;
  created_ms?: number;
  status_ms?: number;
  turn?: number;
  labels?: Record<string, string>;
  foreground?: { name?: string; cwd?: string; argv?: string[] } | null;
  status?: { app?: string; state?: string } | string | null;
}

function isAgentTerminal(t: HerdrCoreLsTerminal): boolean {
  if (t.state && t.state !== "live") return false;
  if (t.status) return true;
  const ag = (t.agent || "").toLowerCase();
  if (KNOWN_AGENTS.has(ag)) return true;
  if (ag && !SHELL_NAMES.has(ag) && (ag.includes("codex") || ag.includes("claude") || ag.includes("agent"))) {
    return true;
  }
  return false;
}

async function collectHerdrCore(host: string, nowMs: number): Promise<AgentItem[]> {
  const bin = resolveHerdrCoreBin() ?? "herdr-core";
  const lsRes = await safeExec(bin, ["ls", "--json"], { timeoutMs: 3500 });
  if (!lsRes.ok) return [];

  const parsed = parseJsonSafe(lsRes.stdout) as { terminals?: HerdrCoreLsTerminal[] } | null;
  const allTerms = Array.isArray(parsed?.terminals) ? parsed.terminals : [];
  const agentTerms = allTerms.filter(isAgentTerminal).slice(0, 24);
  if (agentTerms.length === 0) return [];

  // Fetch rich detail + recent terminal output tail in parallel
  const details = await Promise.all(
    agentTerms.map(async (t) => {
      const [detRes, readRes] = await Promise.all([
        safeExec(bin, ["get", t.address, "--json"], { timeoutMs: 2500 }),
        safeExec(bin, ["read", t.address], { timeoutMs: 2000 }),
      ]);
      const det = detRes.ok ? (parseJsonSafe(detRes.stdout) as HerdrCoreDetail | null) : null;
      const tail = readRes.ok ? cleanTailPreview(readRes.stdout) : "";
      return { summary: t, detail: det, tail };
    }),
  );

  // Index canonical IDs & titles by address so child terminals link via `parentId`/`parentName` AND populate `graph`
  const metaByAddr = new Map<string, { canonicalId: string; title: string }>();
  for (const { summary, detail } of details) {
    const addr = summary.address;
    const slashIdx = addr.indexOf("/");
    const termHost = slashIdx > 0 ? addr.slice(0, slashIdx) : host;
    const localTermId = slashIdx > 0 ? addr.slice(slashIdx + 1) : addr;
    let title = (detail?.name || detail?.title || "").trim();
    if (title.includes(" | ")) {
      const [head] = title.split(" | ");
      if (head && head.trim().length > 2) title = head.trim();
    }
    metaByAddr.set(addr, {
      canonicalId: `herdr-core:${termHost}/${localTermId}`,
      title: title || summary.agent || addr,
    });
  }

  const childrenByParent = new Map<string, GraphNode[]>();
  const parentAddrByChild = new Map<string, string>();
  for (const { summary, detail } of details) {
    const parentAddr = detail?.parent || summary.parent || "";
    if (!parentAddr) continue;
    parentAddrByChild.set(summary.address, parentAddr);
    const rawState =
      typeof detail?.status === "object" && detail.status?.state
        ? detail.status.state
        : typeof summary.status === "string"
          ? summary.status
          : "working";
    const mapped = mapHerdrStatus(rawState);
    const label = metaByAddr.get(summary.address)?.title || summary.address;
    const list = childrenByParent.get(parentAddr) ?? [];
    list.push({
      id: summary.address,
      label: label.slice(0, 48),
      status: mapped.status === "blocked" ? "blocked" : mapped.status === "working" ? "working" : "done",
      detail: summary.agent || undefined,
    });
    childrenByParent.set(parentAddr, list);
  }

  const out: AgentItem[] = [];
  for (const { summary, detail, tail } of details) {
    const addr = summary.address;
    const slashIdx = addr.indexOf("/");
    const termHost = slashIdx > 0 ? addr.slice(0, slashIdx) : host;
    const localTermId = slashIdx > 0 ? addr.slice(slashIdx + 1) : addr;
    // Canonical ID across Hub SSH + Spoke local collection so duplicates merge cleanly!
    const canonicalId = `herdr-core:${termHost}/${localTermId}`;
    const parentAddr = parentAddrByChild.get(addr);
    const parentMeta = parentAddr ? metaByAddr.get(parentAddr) : undefined;

    const cwd = detail?.foreground?.cwd || detail?.cwd || summary.cwd || "";
    const where = detail?.labels?.["where"] || summary.where || "";

    const rawKind =
      (typeof detail?.status === "object" && detail.status?.app) ||
      summary.agent ||
      detail?.foreground?.name ||
      "agent";
    const kind = rawKind.toLowerCase();

    const rawStatus =
      (typeof detail?.status === "object" && detail.status?.state) ||
      (typeof detail?.status === "string" ? detail.status : "") ||
      (typeof summary.status === "string" ? summary.status : "") ||
      "working";
    const mapped = mapHerdrStatus(rawStatus);

    const workspaceFromWhere = where.split("/")[0]?.trim() || "";
    const workspace = (cwd ? basename(cwd) : "") || workspaceFromWhere || "Herdr";

    let title = (detail?.name || detail?.title || "").trim();
    if (title.includes(" | ")) {
      const [head] = title.split(" | ");
      if (head && head.trim().length > 2) title = head.trim();
    }
    if (!title) {
      title = `${kindLabel(kind)} (${addr})`;
    }

    const sinceMs = detail?.status_ms || detail?.created_ms || nowMs;
    const turns = detail?.turn ?? summary.turn;
    const activity =
      mapped.status === "working"
        ? "Working in Herdr"
        : mapped.status === "blocked"
          ? "Waiting for input"
          : turns
            ? `Turn ${turns} · waiting for response`
            : "Waiting for your response";
    const latest = tail || activity;

    out.push({
      id: canonicalId,
      name: title,
      kind,
      kindLabel: `${kindLabel(kind)} · Herdr`,
      workspace,
      host: termHost,
      status: mapped.status,
      statusLabel: mapped.label,
      activity,
      latest,
      sinceMs,
      parentId: parentMeta?.canonicalId,
      parentName: parentMeta?.title,
      graph: childrenByParent.get(addr),
      jump: {
        kind: "herdr",
        target: addr,
        cwd,
        workspace,
        resumeCommand: `herdr-core attach ${addr}`,
      },
      actions: [
        {
          id: "focus",
          pluginId: "agents-herdr",
          label: "Focus Herdr",
          host,
          args: { target: addr, backend: "herdr-core" },
          mutating: true,
        },
        {
          id: "send",
          pluginId: "agents-herdr",
          label: "Reply",
          host,
          args: { target: addr },
          mutating: true,
        },
        {
          id: "interrupt",
          pluginId: "agents-herdr",
          label: "Interrupt",
          host,
          args: { target: addr },
          mutating: true,
        },
      ],
    });
  }

  return out;
}

async function collectLegacyHerdr(host: string, nowMs: number): Promise<AgentItem[]> {
  const sock = join(homedir(), ".config", "herdr", "herdr.sock");
  if (!existsSync(sock)) return [];

  const [agentRes, wsRes] = await Promise.all([
    safeExec("herdr", ["agent", "list"], { timeoutMs: 3000 }),
    safeExec("herdr", ["workspace", "list"], { timeoutMs: 3000 }),
  ]);

  let rawAgents: unknown[] = [];
  const wsMap: Record<string, string> = {};

  if (wsRes.ok) {
    const wsParsed = parseJsonSafe(wsRes.stdout) as Record<string, unknown> | unknown[] | null;
    const wsResult =
      wsParsed && !Array.isArray(wsParsed)
        ? ((wsParsed["result"] as Record<string, unknown> | undefined) ?? wsParsed)
        : null;
    const wsList = Array.isArray(wsParsed)
      ? wsParsed
      : Array.isArray(wsResult?.["workspaces"])
        ? (wsResult["workspaces"] as unknown[])
        : [];
    for (const item of wsList) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const id = String(rec["id"] || rec["workspace_id"] || "");
        const label = String(rec["label"] || rec["name"] || "");
        if (id && label) wsMap[id] = label;
      }
    }
  }

  if (agentRes.ok) {
    const parsed = parseJsonSafe(agentRes.stdout) as Record<string, unknown> | unknown[] | null;
    const resultObj =
      parsed && !Array.isArray(parsed)
        ? ((parsed["result"] as Record<string, unknown> | undefined) ?? parsed)
        : null;
    rawAgents = Array.isArray(parsed)
      ? parsed
      : Array.isArray(resultObj?.["agents"])
        ? (resultObj["agents"] as unknown[])
        : [];
  } else {
    const snap = await safeExec("herdr", ["api", "snapshot"], { timeoutMs: 3000 });
    if (!snap.ok) return [];
    const parsed = parseJsonSafe(snap.stdout) as Record<string, unknown> | null;
    const snapshot =
      ((parsed?.["result"] as Record<string, unknown> | undefined)?.["snapshot"] as Record<string, unknown> | undefined) ??
      parsed;
    rawAgents = Array.isArray(snapshot?.["agents"]) ? (snapshot["agents"] as unknown[]) : [];
    const wsList = Array.isArray(snapshot?.["workspaces"]) ? (snapshot["workspaces"] as unknown[]) : [];
    for (const item of wsList) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const id = String(rec["id"] || rec["workspace_id"] || "");
        const label = String(rec["label"] || rec["name"] || "");
        if (id && label) wsMap[id] = label;
      }
    }
  }

  return normalizeLegacyList(rawAgents, wsMap, host, nowMs);
}

export const herdrPlugin = definePlugin({
  id: "agents-herdr",
  name: "Herdr Agents",
  version: "0.3.0",
  description: "Live terminal coding agents managed by Herdr (herdr-core / herdr-app & legacy herdr) with read/send/interrupt/spawn",
  kind: "agent-source",
  scope: "machine",
  pollIntervalMs: 4000,

  async detect() {
    if (resolveHerdrCoreBin()) return true;
    const sock = join(homedir(), ".config", "herdr", "herdr.sock");
    if (existsSync(sock)) return true;
    const [hcRes, v1Res] = await Promise.all([
      safeExec("which", ["herdr-core"], { timeoutMs: 1200 }),
      safeExec("which", ["herdr"], { timeoutMs: 1200 }),
    ]);
    return hcRes.ok || v1Res.ok;
  },

  async collect(ctx) {
    const [coreAgents, legacyAgents] = await Promise.all([
      collectHerdrCore(ctx.host, ctx.nowMs()),
      collectLegacyHerdr(ctx.host, ctx.nowMs()),
    ]);
    return { agents: [...coreAgents, ...legacyAgents] };
  },

  actions: {
    focus: {
      id: "focus",
      description: "Focus a Herdr agent pane or window on this machine",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string" },
          backend: { type: "string" },
        },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        const backend = String(args["backend"] || "");
        if (!target) return { ok: false, message: "Missing agent target" };

        if (backend === "herdr-core") {
          if (process.platform === "linux") {
            const hypr = await safeExec("hyprctl", ["dispatch", "focuswindow", "class:herdr-app"], {
              timeoutMs: 1500,
            });
            if (hypr.ok) {
              return { ok: true, message: `Focused herdr-app (${target})` };
            }
          } else if (process.platform === "darwin") {
            const mac = await safeExec("open", ["-a", "Herdr"], { timeoutMs: 1500 });
            if (mac.ok) return { ok: true, message: `Focused Herdr (${target})` };
          }
          return { ok: true, message: `Attach with: herdr-core attach ${target}` };
        }

        const res = await safeExec("herdr", ["agent", "focus", target], { timeoutMs: 4000 });
        return res.ok
          ? { ok: true, message: `Focused Herdr pane ${target}` }
          : { ok: false, message: res.stderr.trim() || "Failed to focus Herdr pane" };
      },
    },
    send: {
      id: "send",
      description: "Send a prompt or reply to a live herdr-core terminal",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string" },
          text: { type: "string" },
        },
        required: ["target", "text"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        const text = String(args["text"] || "").trim();
        if (!target || !text) return { ok: false, message: "Missing target or text" };
        const bin = resolveHerdrCoreBin() ?? "herdr-core";
        const res = await safeExec(bin, ["send", target, text], { timeoutMs: 4000 });
        return res.ok
          ? { ok: true, message: `Sent reply to ${target}` }
          : { ok: false, message: res.stderr.trim() || `Failed to send to ${target}` };
      },
    },
    interrupt: {
      id: "interrupt",
      description: "Interrupt a running herdr-core agent terminal",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        if (!target) return { ok: false, message: "Missing target" };
        const bin = resolveHerdrCoreBin() ?? "herdr-core";
        const res = await safeExec(bin, ["interrupt", target], { timeoutMs: 4000 });
        return res.ok
          ? { ok: true, message: `Interrupted ${target}` }
          : { ok: false, message: res.stderr.trim() || `Failed to interrupt ${target}` };
      },
    },
    spawn: {
      id: "spawn",
      description: "Launch a new background agent in herdr-core (optionally on a remote machine)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string" },
          task: { type: "string" },
          machine: { type: "string" },
        },
        required: ["command"],
      },
      async run(_ctx, args) {
        const command = String(args["command"] || "").trim();
        const task = String(args["task"] || "").trim();
        const machine = String(args["machine"] || "").trim();
        if (!command) return { ok: false, message: "Missing command/template (e.g. codex, claude)" };
        const bin = resolveHerdrCoreBin() ?? "herdr-core";
        const cliArgs = ["run", "--bg"];
        if (machine) cliArgs.push("--on", machine);
        cliArgs.push(command);
        if (task) cliArgs.push(task);
        const res = await safeExec(bin, cliArgs, { timeoutMs: 6000 });
        return res.ok
          ? { ok: true, message: `Launched ${command}${machine ? ` on ${machine}` : ""}: ${res.stdout.trim()}` }
          : { ok: false, message: res.stderr.trim() || "Failed to launch in herdr-core" };
      },
    },
    read_output: {
      id: "read_output",
      description: "Read recent terminal output for a herdr-core agent",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" }, lines: { type: "number" } },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        const lines = Math.min(120, Math.max(5, Number(args["lines"] || 40)));
        if (!target) return { ok: false, message: "Missing target" };
        const bin = resolveHerdrCoreBin() ?? "herdr-core";
        const res = await safeExec(bin, ["read", target], { timeoutMs: 4000 });
        if (!res.ok) return { ok: false, message: res.stderr.trim() || "read failed" };
        const tail = res.stdout.replace(ANSI_RE, "").split(/\r?\n/).slice(-lines).join("\n").slice(-6000);
        return { ok: true, message: `Read ${lines} lines from ${target}`, data: { target, output: tail } };
      },
    },
  },

  mcpTools: [
    {
      name: "read_terminal",
      description: "Read the recent screen & history output of a live herdr-core terminal",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", description: "Terminal address, e.g. t13 or laptop/t4" },
          lines: { type: "number", description: "Max trailing lines to return (default 40)" },
        },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        const lines = Math.min(150, Math.max(5, Number(args["lines"] || 40)));
        if (!target) return { ok: false, error: "Missing target" };
        const bin = resolveHerdrCoreBin() ?? "herdr-core";
        const res = await safeExec(bin, ["read", target], { timeoutMs: 4000 });
        if (!res.ok) return { ok: false, error: res.stderr.trim() || "read failed" };
        const tail = res.stdout.replace(ANSI_RE, "").split(/\r?\n/).slice(-lines).join("\n");
        return { ok: true, target, output: tail };
      },
    },
  ],
});

function normalizeLegacyList(
  rawList: unknown[],
  wsMap: Record<string, string>,
  host: string,
  nowMs: number,
): AgentItem[] {
  const out: AgentItem[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const paneId = String(r["pane_id"] || r["paneId"] || "");
    const rawName = String(r["title"] || r["name"] || paneId || "Agent");
    const kind = String(r["display_agent"] || r["agent"] || r["kind"] || "agent").toLowerCase();
    const cwd = String(r["foreground_cwd"] || r["cwd"] || "");
    const wsId = String(r["workspace_id"] || r["workspaceId"] || "");
    const workspace = wsMap[wsId] || (cwd ? basename(cwd) : "Herdr");
    const mapped = mapHerdrStatus(String(r["agent_status"] || r["status"] || "idle"));
    const target = paneId || String(r["name"] || rawName);
    const since =
      typeof r["state_changed_at"] === "number"
        ? r["state_changed_at"]
        : typeof r["updated_at"] === "number"
          ? r["updated_at"]
          : nowMs;

    out.push({
      id: `herdr:${host}:${paneId || rawName}`,
      name: rawName,
      kind,
      kindLabel: `${kindLabel(kind)} · Herdr`,
      workspace,
      host,
      status: mapped.status,
      statusLabel: mapped.label,
      activity: mapped.status === "working" ? "Working" : mapped.label,
      latest: String(r["latest"] || r["summary"] || (mapped.status === "blocked" ? "Waiting for input" : "")),
      sinceMs: since < 1e12 ? since * 1000 : since,
      focused: Boolean(r["focused"]),
      jump: {
        kind: "herdr",
        target,
        cwd,
        workspace,
        resumeCommand: `herdr agent focus ${target}`,
      },
      actions: [
        {
          id: "focus",
          pluginId: "agents-herdr",
          label: "Focus Pane",
          host,
          args: { target, backend: "herdr" },
          mutating: true,
        },
      ],
    });
  }
  return out;
}
