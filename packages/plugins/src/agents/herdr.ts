import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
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

export interface HerdrMachineInfo {
  name: string;
  host?: string;
  id?: string;
  state: string;
  target?: string;
  version?: string;
  temporary?: boolean;
  via?: boolean;
}

export interface HerdrTemplateInfo {
  name: string;
  command?: string;
  argv?: string[];
  description?: string;
}

export interface HerdrAppTerminalEntry {
  terminal: string;
  pane?: string;
  status?: string | null;
  app?: string | null;
  name?: string | null;
  pinned?: boolean;
  sub_agents?: Array<{ terminal?: string; status?: string | null; app?: string | null; name?: string | null }>;
}

export interface HerdrAppSpace {
  id: string;
  name: string;
  folder?: string;
  machine?: string | null;
  active?: boolean;
  tabs?: Array<{
    id: string;
    name: string;
    active?: boolean;
    settled?: boolean;
    terminals?: HerdrAppTerminalEntry[];
  }>;
}

export interface HerdrCoreLsTerminal {
  address: string;
  agent?: string;
  cwd?: string;
  state?: string;
  status?: string | { app?: string; state?: string } | null;
  turn?: number;
  where?: string;
  parent?: string | null;
  labels?: Record<string, string>;
}

export interface HerdrCoreDetail {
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

export interface HerdrWindowTermMeta {
  spaceId: string;
  spaceName: string;
  tabId: string;
  tabName: string;
  paneId?: string;
  settled: boolean;
  pinned: boolean;
  activeSpace: boolean;
  activeTab: boolean;
  subAgents: Array<{ terminal: string; status: string; app?: string; name?: string }>;
}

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

export function mapHerdrStatus(raw: string): { status: AgentStatus; label: string } {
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

export function resolveHerdrCoreBin(): string | null {
  const home = homedir();
  const candidates = [
    join(home, ".local", "bin", "hc"),
    join(home, ".local", "bin", "herdr-core"),
    "/opt/homebrew/bin/hc",
    "/opt/homebrew/bin/herdr-core",
    "/usr/local/bin/hc",
    "/usr/local/bin/herdr-core",
    "/usr/bin/herdr-core",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function resolveHerdrAppBin(): string | null {
  const home = homedir();
  const candidates = [
    join(home, ".local", "bin", "herdr-app"),
    "/opt/homebrew/bin/herdr-app",
    "/usr/local/bin/herdr-app",
    "/usr/bin/herdr-app",
    "/Applications/Herdr.app/Contents/MacOS/herdr-app",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function hasHerdrAppRunning(): boolean {
  const appHome = process.env["HERDR_APP_HOME"] || join(homedir(), ".config", "herdr-app");
  return existsSync(join(appHome, "herdr-app.sock"));
}

// Optional lightweight background `hc events` watcher so rapid changes mark our event clock
let hcEventsChild: ChildProcess | null = null;
let hcEventsStarted = false;
let hcLastEventMs = 0;

function ensureHcEventsWatcher(): void {
  if (hcEventsStarted) return;
  const bin = resolveHerdrCoreBin();
  if (!bin) return;
  hcEventsStarted = true;
  try {
    const child = spawn(bin, ["events", "--json"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    child.unref?.();
    hcEventsChild = child;
    child.stdout?.on("data", () => {
      hcLastEventMs = Date.now();
    });
    child.on("exit", () => {
      hcEventsChild = null;
      hcEventsStarted = false;
    });
    child.on("error", () => {
      hcEventsChild = null;
      hcEventsStarted = false;
    });
  } catch {
    hcEventsStarted = false;
  }
}

export function stopHcEventsWatcher(): void {
  try {
    hcEventsChild?.kill();
  } catch {
    // ignore
  }
  hcEventsChild = null;
  hcEventsStarted = false;
}

export function getLastHerdrEventMs(): number {
  return hcLastEventMs;
}

export async function listHerdrTerminals(includeFinished = false): Promise<{
  terminals: HerdrCoreLsTerminal[];
  hiddenFinished: number;
  machines: Array<{ name: string; state: string }>;
}> {
  const bin = resolveHerdrCoreBin();
  if (!bin) return { terminals: [], hiddenFinished: 0, machines: [] };
  const args = includeFinished ? ["ls", "--all", "--json"] : ["ls", "--json"];
  const res = await safeExec(bin, args, { timeoutMs: 3500 });
  if (!res.ok) return { terminals: [], hiddenFinished: 0, machines: [] };
  const parsed = parseJsonSafe(res.stdout) as {
    terminals?: HerdrCoreLsTerminal[];
    hidden_finished?: number;
    machines?: Array<{ name: string; state: string }>;
  } | null;
  return {
    terminals: Array.isArray(parsed?.terminals) ? parsed.terminals : [],
    hiddenFinished: Number(parsed?.hidden_finished ?? 0) || 0,
    machines: Array.isArray(parsed?.machines) ? parsed.machines : [],
  };
}

export async function listHerdrMachines(): Promise<HerdrMachineInfo[]> {
  const bin = resolveHerdrCoreBin();
  if (!bin) return [];
  const res = await safeExec(bin, ["machine", "ls", "--json"], { timeoutMs: 3000 });
  if (!res.ok) return [];
  const parsed = parseJsonSafe(res.stdout) as { machines?: HerdrMachineInfo[] } | HerdrMachineInfo[] | null;
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed?.machines) ? parsed.machines : [];
}

export async function listHerdrTemplates(): Promise<HerdrTemplateInfo[]> {
  const bin = resolveHerdrCoreBin();
  if (!bin) return [];
  const res = await safeExec(bin, ["templates", "--json"], { timeoutMs: 2500 });
  if (!res.ok) return [];
  const parsed = parseJsonSafe(res.stdout) as { templates?: HerdrTemplateInfo[] } | HerdrTemplateInfo[] | null;
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed?.templates) ? parsed.templates : [];
}

export async function listHerdrSpaces(): Promise<HerdrAppSpace[]> {
  if (!hasHerdrAppRunning()) return [];
  const appBin = resolveHerdrAppBin();
  if (!appBin) return [];
  const res = await safeExec(appBin, ["ls"], { timeoutMs: 2000 });
  if (!res.ok) return [];
  const parsed = parseJsonSafe(res.stdout) as { spaces?: HerdrAppSpace[] } | null;
  return Array.isArray(parsed?.spaces) ? parsed.spaces : [];
}

export async function runHerdrAppCommand(
  command: string,
  payload?: Record<string, unknown>,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const appBin = resolveHerdrAppBin();
  if (!appBin || !hasHerdrAppRunning()) {
    return { ok: false, stdout: "", stderr: "herdr-app is not running" };
  }
  const args = ["do", command];
  if (payload && Object.keys(payload).length > 0) {
    args.push(JSON.stringify(payload));
  }
  const res = await safeExec(appBin, args, { timeoutMs: 4000 });
  return { ok: res.ok, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

export function buildWindowMetaByTerminal(spaces: HerdrAppSpace[]): Map<string, HerdrWindowTermMeta> {
  const map = new Map<string, HerdrWindowTermMeta>();
  for (const sp of spaces) {
    for (const tab of sp.tabs ?? []) {
      for (const term of tab.terminals ?? []) {
        if (!term.terminal) continue;
        const subs = (term.sub_agents ?? [])
          .filter((s) => Boolean(s.terminal))
          .map((s) => ({
            terminal: String(s.terminal),
            status: String(s.status ?? "working"),
            app: s.app ?? undefined,
            name: s.name ?? undefined,
          }));
        map.set(term.terminal, {
          spaceId: sp.id,
          spaceName: sp.name || "Herdr",
          tabId: tab.id,
          tabName: tab.name || "1",
          paneId: term.pane,
          settled: Boolean(tab.settled),
          pinned: Boolean(term.pinned),
          activeSpace: Boolean(sp.active),
          activeTab: Boolean(tab.active),
          subAgents: subs,
        });
      }
    }
  }
  return map;
}

export function isAgentTerminal(t: HerdrCoreLsTerminal): boolean {
  if (t.state && t.state !== "live") return false;
  if (t.status) return true;
  if (t.labels?.["board.thread"]) return true;
  const ag = (t.agent || "").toLowerCase();
  if (KNOWN_AGENTS.has(ag)) return true;
  if (ag && !SHELL_NAMES.has(ag) && (ag.includes("codex") || ag.includes("claude") || ag.includes("agent"))) {
    return true;
  }
  return false;
}

async function collectHerdrCore(host: string, nowMs: number): Promise<AgentItem[]> {
  const bin = resolveHerdrCoreBin();
  if (!bin) return [];
  ensureHcEventsWatcher();

  const [lsData, spaces] = await Promise.all([listHerdrTerminals(false), listHerdrSpaces()]);
  const windowMeta = buildWindowMetaByTerminal(spaces);
  const agentTerms = lsData.terminals.filter(isAgentTerminal).slice(0, 24);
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
    const winMeta = windowMeta.get(addr);

    const cwd = detail?.foreground?.cwd || detail?.cwd || summary.cwd || "";
    const where = detail?.labels?.["where"] || summary.where || "";
    const boardThread = detail?.labels?.["board.thread"] || summary.labels?.["board.thread"] || "";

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
    let mapped = mapHerdrStatus(rawStatus);

    // Settled Herdr tabs stay quiet (idle) unless actively blocked
    if (winMeta?.settled && mapped.status !== "blocked") {
      mapped = { status: "idle", label: "SETTLED" };
    }

    const workspaceFromWhere = where.split("/")[0]?.trim() || "";
    const spaceLabel =
      winMeta && winMeta.spaceName && winMeta.spaceName !== "~"
        ? winMeta.tabName && winMeta.tabName !== "1"
          ? `${winMeta.spaceName} / ${winMeta.tabName}`
          : winMeta.spaceName
        : "";
    const workspace = spaceLabel || (cwd ? basename(cwd) : "") || workspaceFromWhere || "Herdr";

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
    const boardBit = boardThread ? ` · board:${boardThread}` : "";
    const pinBit = winMeta?.pinned ? "★ " : "";
    const activity =
      mapped.status === "working"
        ? `Working in Herdr${boardBit}`
        : mapped.status === "blocked"
          ? `Waiting for input${boardBit}`
          : turns
            ? `Turn ${turns} · waiting for response${boardBit}`
            : `Waiting for your response${boardBit}`;
    const latest = tail || activity;

    // Merge sub-agents from hc parent graph and herdr-app window metadata
    const mergedGraph: GraphNode[] = [...(childrenByParent.get(addr) ?? [])];
    const seenSub = new Set(mergedGraph.map((g) => g.id));
    for (const sub of winMeta?.subAgents ?? []) {
      if (seenSub.has(sub.terminal)) continue;
      seenSub.add(sub.terminal);
      const subMapped = mapHerdrStatus(sub.status);
      mergedGraph.push({
        id: sub.terminal,
        label: (sub.name || sub.app || sub.terminal).slice(0, 48),
        status: subMapped.status === "blocked" ? "blocked" : subMapped.status === "working" ? "working" : "done",
        detail: sub.app,
      });
    }

    const actions: NonNullable<AgentItem["actions"]> = [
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
    ];
    if (parentAddr && hasHerdrAppRunning()) {
      actions.splice(1, 0, {
        id: "peek",
        pluginId: "agents-herdr",
        label: "Peek Sub-Agent",
        host,
        args: { target: addr },
        mutating: true,
      });
    }

    out.push({
      id: canonicalId,
      name: `${pinBit}${title}`,
      kind,
      kindLabel: `${kindLabel(kind)} · Herdr`,
      workspace,
      host: termHost,
      status: mapped.status,
      statusLabel: mapped.label,
      activity,
      latest,
      sinceMs,
      focused: Boolean(winMeta?.activeSpace && winMeta?.activeTab),
      parentId: parentMeta?.canonicalId,
      parentName: parentMeta?.title,
      graph: mergedGraph.length > 0 ? mergedGraph : undefined,
      jump: {
        kind: "herdr",
        target: addr,
        cwd,
        workspace,
        resumeCommand: `hc attach ${addr}`,
      },
      actions,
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

  if (!agentRes.ok || !agentRes.stdout.trim()) return [];
  const parsed = parseJsonSafe(agentRes.stdout);
  const wsMap: Record<string, string> = {};

  if (wsRes.ok && wsRes.stdout.trim()) {
    const wsParsed = parseJsonSafe(wsRes.stdout);
    const list = Array.isArray(wsParsed)
      ? wsParsed
      : Array.isArray((wsParsed as Record<string, unknown> | null)?.["workspaces"])
        ? ((wsParsed as Record<string, unknown>)["workspaces"] as unknown[])
        : [];
    for (const w of list) {
      if (w && typeof w === "object") {
        const rec = w as Record<string, unknown>;
        const id = String(rec["id"] || rec["workspace_id"] || "");
        const name = String(rec["name"] || rec["title"] || "");
        if (id && name) wsMap[id] = name;
      }
    }
  }

  if (Array.isArray(parsed)) return normalizeLegacyList(parsed, wsMap, host, nowMs);
  if (parsed && typeof parsed === "object") {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec["agents"])) return normalizeLegacyList(rec["agents"], wsMap, host, nowMs);
  }
  return [];
}

export const herdrPlugin = definePlugin({
  id: "agents-herdr",
  name: "Herdr Agents",
  version: "2.0.0",
  description:
    "Live terminal coding agents managed by herdr-core (hc) & herdr-app with event streaming, real space/tab focus, sub-agent peek, keep/park, templates, and window capture",
  kind: "agent-source",
  scope: "machine",
  pollIntervalMs: 4000,

  async detect() {
    if (resolveHerdrCoreBin()) return true;
    const sock = join(homedir(), ".config", "herdr", "herdr.sock");
    if (existsSync(sock)) return true;
    const which = await safeExec("which", ["herdr-core"], { timeoutMs: 1500 });
    return which.ok;
  },

  async collect(ctx) {
    const nowMs = Date.now();
    const [coreAgents, legacyAgents] = await Promise.all([
      collectHerdrCore(ctx.host, nowMs),
      collectLegacyHerdr(ctx.host, nowMs),
    ]);
    return { agents: [...coreAgents, ...legacyAgents] };
  },

  actions: {
    focus: {
      id: "focus",
      description: "Focus a Herdr terminal/agent directly in herdr-app (space, tab, and pane)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" }, backend: { type: "string" } },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        const backend = String(args["backend"] || "herdr-core");
        if (!target) return { ok: false, message: "Missing Herdr target" };

        if (backend === "herdr-core") {
          // 1. Real native focus inside herdr-app (switches to exact space, tab, pane, or sub-agent!)
          const appFocus = await runHerdrAppCommand("agent.focus", { terminal: target });
          const paneFocus = appFocus.ok ? appFocus : await runHerdrAppCommand("pane.focus", { terminal: target });

          // 2. Also raise the desktop window cleanly
          if (process.platform === "linux") {
            await safeExec("hyprctl", ["dispatch", "focuswindow", "class:^(herdr|herdr-app)$"], { timeoutMs: 1200 });
          } else if (process.platform === "darwin") {
            await safeExec("open", ["-a", "Herdr"], { timeoutMs: 1500 });
          }

          if (paneFocus.ok) {
            return { ok: true, message: `Focused ${target} in herdr-app` };
          }
          return { ok: true, message: `Attach with: hc attach ${target}` };
        }

        const res = await safeExec("herdr", ["agent", "focus", target], { timeoutMs: 4000 });
        return res.ok
          ? { ok: true, message: `Focused Herdr pane ${target}` }
          : { ok: false, message: res.stderr.trim() || "Failed to focus Herdr pane" };
      },
    },
    peek: {
      id: "peek",
      description: "Open a Herdr sub-agent or terminal in a floating peek overlay inside herdr-app",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        if (!target) return { ok: false, message: "Missing target" };
        const res = await runHerdrAppCommand("terminal.peek", { terminal: target });
        return res.ok
          ? { ok: true, message: `Peeking ${target} in herdr-app` }
          : { ok: false, message: res.stderr || `Failed to peek ${target}` };
      },
    },
    send: {
      id: "send",
      description: "Send a prompt or reply to a live herdr-core terminal (respects draft_wait)",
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
        const bin = resolveHerdrCoreBin() ?? "hc";
        const res = await safeExec(bin, ["send", target, text], { timeoutMs: 4000 });
        return res.ok
          ? { ok: true, message: `Sent reply to ${target}` }
          : { ok: false, message: res.stderr.trim() || `Failed to send to ${target}` };
      },
    },
    keys: {
      id: "keys",
      description: "Send raw key presses (e.g. enter, esc, ctrl+c) to a herdr-core terminal",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string" },
          keys: { type: "array", items: { type: "string" } },
        },
        required: ["target", "keys"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        const keyList = Array.isArray(args["keys"]) ? args["keys"].map(String).filter(Boolean) : [];
        if (!target || keyList.length === 0) return { ok: false, message: "Missing target or keys" };
        const bin = resolveHerdrCoreBin() ?? "hc";
        const res = await safeExec(bin, ["keys", target, ...keyList], { timeoutMs: 4000 });
        return res.ok
          ? { ok: true, message: `Sent keys [${keyList.join(", ")}] to ${target}` }
          : { ok: false, message: res.stderr.trim() || `Failed to send keys to ${target}` };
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
        const bin = resolveHerdrCoreBin() ?? "hc";
        const res = await safeExec(bin, ["interrupt", target], { timeoutMs: 4000 });
        return res.ok
          ? { ok: true, message: `Interrupted ${target}` }
          : { ok: false, message: res.stderr.trim() || `Failed to interrupt ${target}` };
      },
    },
    spawn: {
      id: "spawn",
      description:
        "Launch a new resilient (--keep) background agent or template in herdr-core (optionally on a remote machine with labels)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string" },
          task: { type: "string" },
          machine: { type: "string" },
          keep: { type: "boolean" },
          labels: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["command"],
      },
      async run(_ctx, args) {
        const command = String(args["command"] || "").trim();
        const task = String(args["task"] || "").trim();
        const machine = String(args["machine"] || "").trim();
        const keep = args["keep"] !== false;
        const labels =
          args["labels"] && typeof args["labels"] === "object" && !Array.isArray(args["labels"])
            ? (args["labels"] as Record<string, string>)
            : {};
        if (!command) return { ok: false, message: "Missing command/template (e.g. codex, claude, reviewer)" };
        const bin = resolveHerdrCoreBin() ?? "hc";
        const cliArgs = ["run", "--bg"];
        if (keep) cliArgs.push("--keep");
        if (machine) cliArgs.push("--on", machine);
        for (const [k, v] of Object.entries(labels)) {
          if (k && v) cliArgs.push("--label", `${k}=${v}`);
        }
        cliArgs.push(command);
        if (task) cliArgs.push(task);
        const res = await safeExec(bin, cliArgs, { timeoutMs: 6000 });
        return res.ok
          ? {
              ok: true,
              message: `Launched ${command}${machine ? ` on ${machine}` : ""}: ${res.stdout.trim()}`,
              data: { output: res.stdout.trim() },
              refresh: true,
            }
          : { ok: false, message: res.stderr.trim() || "Failed to launch in herdr-core" };
      },
    },
    keep: {
      id: "keep",
      description: "Promote a background Herdr sub-agent into a real pane in herdr-app",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" }, place: { type: "string", enum: ["tab", "right", "down"] } },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        if (!target) return { ok: false, message: "Missing target" };
        const place = typeof args["place"] === "string" ? args["place"] : "tab";
        const res = await runHerdrAppCommand("terminal.keep", { terminal: target, place });
        return res.ok
          ? { ok: true, message: `Promoted ${target} into a Herdr pane (${place})`, refresh: true }
          : { ok: false, message: res.stderr || `Failed to keep ${target}` };
      },
    },
    park: {
      id: "park",
      description: "Park a Herdr terminal (remove its pane while keeping it running in background)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" } },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        if (!target) return { ok: false, message: "Missing target" };
        const res = await runHerdrAppCommand("terminal.park", { terminal: target });
        return res.ok
          ? { ok: true, message: `Parked ${target}`, refresh: true }
          : { ok: false, message: res.stderr || `Failed to park ${target}` };
      },
    },
    pin: {
      id: "pin",
      description: "Pin or unpin an agent at the top of Herdr's agent lists",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" }, pinned: { type: "boolean" } },
        required: ["target"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        if (!target) return { ok: false, message: "Missing target" };
        const pinned = args["pinned"] !== false;
        const res = await runHerdrAppCommand("terminal.pin", { terminal: target, pinned });
        return res.ok
          ? { ok: true, message: `${pinned ? "Pinned" : "Unpinned"} ${target}`, refresh: true }
          : { ok: false, message: res.stderr || `Failed to pin ${target}` };
      },
    },
    settle: {
      id: "settle",
      description: "Settle a Herdr tab (quietly tuck it out of active lists while it keeps running)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { tabId: { type: "string" } },
      },
      async run(_ctx, args) {
        const tabId = typeof args["tabId"] === "string" ? args["tabId"] : undefined;
        const res = await runHerdrAppCommand("tab.settle", tabId ? { id: tabId } : undefined);
        return res.ok
          ? { ok: true, message: "Settled Herdr tab", refresh: true }
          : { ok: false, message: res.stderr || "Failed to settle Herdr tab" };
      },
    },
    put_file: {
      id: "put_file",
      description: "Drop a local file beside a herdr-core terminal (works across remote machines)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { target: { type: "string" }, path: { type: "string" } },
        required: ["target", "path"],
      },
      async run(_ctx, args) {
        const target = String(args["target"] || "");
        const filePath = String(args["path"] || "");
        if (!target || !filePath) return { ok: false, message: "Missing target or path" };
        const bin = resolveHerdrCoreBin() ?? "hc";
        const res = await safeExec(bin, ["put", target, filePath], { timeoutMs: 8000 });
        return res.ok
          ? { ok: true, message: `Delivered file to ${target}: ${res.stdout.trim()}`, data: { destination: res.stdout.trim() } }
          : { ok: false, message: res.stderr.trim() || "Failed to deliver file" };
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
        const bin = resolveHerdrCoreBin() ?? "hc";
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
      readOnly: true,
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
        const bin = resolveHerdrCoreBin() ?? "hc";
        const res = await safeExec(bin, ["read", target], { timeoutMs: 4000 });
        if (!res.ok) return { ok: false, error: res.stderr.trim() || "read failed" };
        const tail = res.stdout.replace(ANSI_RE, "").split(/\r?\n/).slice(-lines).join("\n");
        return { ok: true, target, output: tail };
      },
    },
    {
      name: "terminals",
      description: "List live (or all) herdr-core terminals with parent trees, labels, and connected machines",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          includeFinished: { type: "boolean", description: "Include finished terminals (--all)" },
        },
      },
      async run(_ctx, args) {
        const data = await listHerdrTerminals(Boolean(args["includeFinished"]));
        return { ok: true, count: data.terminals.length, ...data };
      },
    },
    {
      name: "spaces",
      description: "List live herdr-app desktop spaces, tabs, settled state, active panes, and sub-agents",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      async run() {
        const spaces = await listHerdrSpaces();
        return { ok: true, running: hasHerdrAppRunning(), count: spaces.length, spaces };
      },
    },
    {
      name: "machines",
      description: "List remote machines connected to herdr-core (hc machine ls) with connection state and versions",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      async run() {
        const machines = await listHerdrMachines();
        return { ok: true, count: machines.length, machines };
      },
    },
    {
      name: "templates",
      description: "List configured herdr-core agent templates (hc templates) available for spawning",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      async run() {
        const templates = await listHerdrTemplates();
        return { ok: true, count: templates.length, templates };
      },
    },
    {
      name: "shot",
      description: "Capture the live herdr-app GPU window frame to a PNG path without screen-recording permissions",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          outputPath: { type: "string", description: "Optional destination PNG path (defaults to temp dir)" },
        },
      },
      async run(_ctx, args) {
        const appBin = resolveHerdrAppBin();
        if (!appBin || !hasHerdrAppRunning()) {
          return { ok: false, error: "herdr-app is not running" };
        }
        const outPath =
          typeof args["outputPath"] === "string" && args["outputPath"].trim()
            ? args["outputPath"].trim()
            : join(tmpdir(), `herdr-shot-${Date.now()}.png`);
        const res = await safeExec(appBin, ["shot", outPath], { timeoutMs: 5000 });
        return res.ok
          ? { ok: true, path: res.stdout.trim() || outPath }
          : { ok: false, error: res.stderr.trim() || "herdr-app shot failed" };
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
