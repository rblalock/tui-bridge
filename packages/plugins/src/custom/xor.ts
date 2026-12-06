import {
  definePlugin,
  formatAge,
  openExternalUrl,
  type AttentionItem,
  type CustomWidget,
  type HostRow,
  type PluginCollectResult,
  type PluginContext,
} from "@tui-bridge/sdk";

interface XorResource {
  resourceId: string;
  project: string;
  kind: string;
  name: string;
  purpose?: string;
  status?: string;
  createdAt?: string;
  usageThisMonthUsd?: string;
  summary?: Record<string, unknown>;
}

interface XorAccount {
  availableCents?: number;
  availableUsd?: string;
  heldUsd?: string;
  spentThisMonthCents?: number;
  spentThisMonthUsd?: string;
  usageThisMonthUsd?: string;
  freeAllowanceUsd?: string;
  freeRemainingUsd?: string;
  setUp?: boolean;
  readOnly?: false | string;
  rules?: {
    monthlyCeilingCents?: number;
    monthlyCeilingUsd?: string;
  };
  pendingApprovals?: Array<{
    approvalId?: string;
    summary?: string;
    url?: string;
    requestedBy?: string;
  }>;
  notices?: Array<string | { message?: string; level?: string; url?: string }>;
}

interface XorMyStuff {
  resources?: Record<string, XorResource[]>;
  secrets?: Record<string, unknown[]>;
  keys?: unknown[];
}

interface XorKvEntry {
  project: string;
  store: string;
  key: string;
  value: unknown;
  truncated?: boolean;
}

interface XorFileEntry {
  project: string;
  space: string;
  path: string;
  size?: number;
  contentType?: string;
  createdAt?: string | number;
}

interface XorNoteEntry {
  id: number;
  createdAt: string;
  agent: string;
  project: string;
  kind: string;
  subject: string;
  body?: string;
  tags?: string;
  source?: string;
}

interface XorNotesStats {
  dbLabel: string;
  total: number;
  projects: number;
  agents: number;
}

interface ContentCache {
  fetchedAt: number;
  kvEntries: XorKvEntry[];
  recentFiles: XorFileEntry[];
  recentNotes: XorNoteEntry[];
  notesStats: XorNotesStats | null;
}

let contentCache: ContentCache | null = null;
let lastXorOverview: Record<string, unknown> | null = null;

function getXorConfig(ctx: PluginContext): Record<string, unknown> {
  return ctx.config ?? {};
}

function resolveApiKey(cfg: Record<string, unknown>): string {
  const raw =
    (typeof cfg["api_key"] === "string" && cfg["api_key"]) ||
    (typeof cfg["token"] === "string" && cfg["token"]) ||
    process.env["XOR_KEY"] ||
    "";
  return raw.trim();
}

function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function summarizeKvEntry(value: unknown): { preview: string; tag: string } {
  if (value === null || value === undefined) return { preview: "null", tag: "" };
  if (typeof value === "string") {
    return { preview: value.replace(/\s+/g, " ").trim().slice(0, 80), tag: "" };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { preview: String(value), tag: "" };
  }
  if (Array.isArray(value)) {
    return { preview: `[${value.length} items]`, tag: "" };
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const previewCandidate =
      obj["description"] ??
      obj["summary"] ??
      obj["note"] ??
      obj["title"] ??
      obj["value"] ??
      obj["text"] ??
      obj["purpose"];
    const tagCandidate = obj["date"] ?? obj["updated"] ?? obj["updatedAt"] ?? obj["agent"] ?? obj["by"];
    const preview =
      typeof previewCandidate === "string"
        ? previewCandidate.replace(/\s+/g, " ").trim().slice(0, 80)
        : JSON.stringify(obj).slice(0, 80);
    const tag = typeof tagCandidate === "string" ? tagCandidate.slice(0, 14) : "";
    return { preview, tag };
  }
  return { preview: String(value).slice(0, 80), tag: "" };
}

function unwrapUntrusted<T>(payload: Record<string, unknown>): T | undefined {
  // XOR wraps read data under `untrusted_content: { note, data }` (or directly in `data`)
  const uc = payload["untrusted_content"];
  if (uc !== undefined) {
    if (uc && typeof uc === "object" && !Array.isArray(uc) && "data" in uc) {
      return (uc as Record<string, unknown>)["data"] as T;
    }
    return uc as T;
  }
  const data = payload["data"];
  if (data !== undefined) return data as T;
  return undefined;
}

function parseSqlRows(res: Record<string, unknown>): Array<Record<string, unknown>> {
  const data = unwrapUntrusted<unknown>(res);
  // `sql_read` returns `[{ columns: [...], rows: [[...], ...] }]`
  const first = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : undefined;
  const cols = Array.isArray(first?.["columns"]) ? (first!["columns"] as string[]) : null;
  const rows = Array.isArray(first?.["rows"]) ? (first!["rows"] as unknown[][]) : null;
  if (!cols || !rows) return [];
  return rows.map((r) => {
    const obj: Record<string, unknown> = {};
    cols.forEach((c, i) => {
      obj[c] = r[i];
    });
    return obj;
  });
}

function parseUsdAmount(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

async function xorCall<T = Record<string, unknown>>(
  baseUrl: string,
  apiKey: string,
  tool: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  const url = `${baseUrl.replace(/\/$/, "")}/v1/${tool}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await resp.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    if (!resp.ok) throw new Error(`XOR ${tool} HTTP ${resp.status}`);
  }
  if (!resp.ok) {
    const errObj = parsed["error"] as { code?: string; message?: string } | undefined;
    throw new Error(errObj?.message || `XOR ${tool} HTTP ${resp.status}`);
  }
  return parsed as T;
}

export function buildXorDashboard(
  account: XorAccount,
  stuff: XorMyStuff,
  kvEntries: readonly XorKvEntry[],
  recentFiles: readonly XorFileEntry[],
  baseUrl: string,
  host: string,
  includeContents: boolean,
  defaultTab = "xor",
  recentNotes: readonly XorNoteEntry[] = [],
  notesStats: XorNotesStats | null = null,
): { widgets: CustomWidget[]; attention: AttentionItem[] } {
  const allResources: XorResource[] = [];
  const projects = Object.keys(stuff.resources ?? {}).sort((a, b) =>
    a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b),
  );
  for (const p of projects) {
    for (const r of stuff.resources?.[p] ?? []) {
      if (r.status !== "deleted") allResources.push(r);
    }
  }

  const byKind = new Map<string, XorResource[]>();
  for (const r of allResources) {
    const list = byKind.get(r.kind) ?? [];
    list.push(r);
    byKind.set(r.kind, list);
  }

  const stores = byKind.get("store") ?? [];
  const dbs = byKind.get("database") ?? [];
  const fileSpaces = byKind.get("files") ?? [];
  const pages = byKind.get("page") ?? [];
  const schedules = byKind.get("schedule") ?? [];
  const agents = byKind.get("agent") ?? [];
  const inboxes = byKind.get("inbox") ?? [];
  const attention: AttentionItem[] = [];

  // ── CARD 1: ACCOUNT & PROJECTS ─────────────────────────────────────────────
  const ceilingCents = account.rules?.monthlyCeilingCents ?? 0;
  const spentCents = account.spentThisMonthCents ?? 0;
  const spendFrac = ceilingCents > 0 ? Math.min(1, spentCents / ceilingCents) : 0;

  const accountKvs: NonNullable<CustomWidget["keyValues"]> = [
    {
      label: "",
      value: `${account.availableUsd ?? "$0.00"} available`,
      layout: "hero",
      tone: (account.availableCents ?? 0) <= 50 ? "warn" : "normal",
    },
    {
      label: "",
      value: [
        `Usage ${account.usageThisMonthUsd ?? account.spentThisMonthUsd ?? "$0.00"}`,
        account.freeRemainingUsd ? `Free left ${account.freeRemainingUsd}` : "",
        account.readOnly ? `READ-ONLY (${account.readOnly})` : "",
      ]
        .filter(Boolean)
        .join("  ·  "),
      layout: "subline",
      tone: account.readOnly ? "warn" : "muted",
    },
    { label: "", value: "", layout: "divider" },
    {
      label: "INVENTORY",
      value: `${allResources.length} resources · ${projects.length} proj`,
      layout: "heading",
      tone: "muted",
    },
    {
      label: "Storage",
      value: `${stores.length} kv · ${dbs.length} sql · ${fileSpaces.length} files`,
    },
    ...(notesStats
      ? [
          {
            label: "Memory DB",
            value: `${notesStats.total.toLocaleString("en-US")} notes · ${notesStats.projects}p · ${notesStats.agents}a`,
            tone: "accent" as const,
          },
        ]
      : [
          {
            label: "Active",
            value: `${pages.length}pg · ${schedules.length}cr · ${agents.length}ag · ${inboxes.length}in`,
          },
        ]),
  ];

  const accountRows: HostRow[] = projects.slice(0, 6).map((proj) => {
    const count = (stuff.resources?.[proj] ?? []).filter((r) => r.status !== "deleted").length;
    return {
      id: `xor-proj-${proj}`,
      primary: proj,
      right: `${count} item${count === 1 ? "" : "s"}`,
      tone: proj === "default" ? "accent" : "normal",
      actions: [
        {
          id: "open_url",
          pluginId: "xor",
          label: "Open XOR Account",
          args: { url: `${baseUrl.replace(/\/$/, "")}/account` },
        },
      ],
    };
  });

  if (accountRows.length === 0) {
    accountRows.push({
      id: "xor-open-account",
      primary: "↗ Open System of Reason",
      right: "account",
      tone: "accent",
      actions: [
        {
          id: "open_url",
          pluginId: "xor",
          label: "Open XOR Account",
          args: { url: `${baseUrl.replace(/\/$/, "")}/account` },
        },
      ],
    });
  }

  for (const ap of account.pendingApprovals ?? []) {
    attention.push({
      id: `xor-approval:${ap.approvalId ?? ap.summary ?? Date.now()}`,
      severity: "high",
      category: "custom",
      title: `XOR approval: ${ap.summary || "Action awaiting approval"}`,
      subtitle: ap.requestedBy ? `Requested by ${ap.requestedBy}` : "System of Reason",
      host,
      pluginId: "xor",
      action: ap.url
        ? { id: "open_url", pluginId: "xor", label: "Review Approval", args: { url: ap.url } }
        : undefined,
    });
  }

  for (const notice of account.notices ?? []) {
    const msg = typeof notice === "string" ? notice : notice.message || "Account notice";
    const url = typeof notice === "object" && notice ? notice.url : undefined;
    attention.push({
      id: `xor-notice:${msg.slice(0, 32)}`,
      severity: "normal",
      category: "custom",
      title: `XOR: ${msg}`,
      subtitle: "System of Reason account notice",
      host,
      pluginId: "xor",
      action: url
        ? { id: "open_url", pluginId: "xor", label: "Open Notice", args: { url } }
        : undefined,
    });
  }

  const accountWidget: CustomWidget = {
    id: "xor-account",
    pluginId: "xor",
    title: "XOR ACCOUNT",
    subtitle: "systemofreason.com",
    defaultTab,
    priority: 10,
    meters:
      ceilingCents > 0
        ? [
            {
              label: "MONTHLY CEILING",
              valueText: `${account.spentThisMonthUsd ?? "$0.00"} / ${account.rules?.monthlyCeilingUsd ?? ""}`,
              fraction: spendFrac,
              tone: spendFrac >= 0.85 ? "warn" : "accent",
            },
          ]
        : undefined,
    keyValues: accountKvs,
    rows: accountRows,
  };

  // ── CARD 2: RECENTLY LEARNED (SQLITE NOTES + KV) ───────────────────────────
  const learnedRows: HostRow[] = [];
  if (recentNotes.length > 0) {
    for (const n of recentNotes.slice(0, 16)) {
      const ms = parseTimestampMs(n.createdAt);
      const kindLower = n.kind.toLowerCase();
      const tone: HostRow["tone"] =
        kindLower.includes("decision") || kindLower.includes("preference")
          ? "accent"
          : kindLower.includes("lesson") || kindLower.includes("bug") || kindLower.includes("warn")
            ? "warn"
            : "normal";
      const cleanSubject = n.subject.replace(/^\d{4}-\d{2}-\d{2}\s+/, "");
      const bodyText = (n.body || "").trim() || n.subject;
      learnedRows.push({
        id: `note:${n.id}`,
        primary: cleanSubject,
        secondary: [n.project, n.kind].filter(Boolean).join(" · "),
        right: [n.agent, ms ? formatAge(ms) : ""].filter(Boolean).join(" · "),
        tone,
        detail: {
          title: cleanSubject,
          subtitle: `${n.project} · ${n.kind} · by ${n.agent}`,
          meta: [
            ...(n.createdAt ? [{ label: "Saved", value: n.createdAt.replace("T", " ").replace(/Z$/, " UTC") }] : []),
            ...(n.tags ? [{ label: "Tags", value: n.tags }] : []),
            ...(n.source ? [{ label: "Source", value: n.source }] : []),
          ],
          body: bodyText,
          copyText: `${n.subject}\n\n${bodyText}`,
          url: `${baseUrl.replace(/\/$/, "")}/account`,
        },
      });
    }
  } else if (kvEntries.length > 0) {
    const ordered = [...kvEntries].sort((a, b) => {
      const am = a.key.startsWith("memory/") ? 0 : 1;
      const bm = b.key.startsWith("memory/") ? 0 : 1;
      if (am !== bm) return am - bm;
      return a.key.localeCompare(b.key);
    });
    for (const e of ordered.slice(0, 14)) {
      const { preview, tag } = summarizeKvEntry(e.value);
      const shortKey = e.key.replace(/^memory\//, "");
      const fullJson =
        typeof e.value === "string" ? e.value : JSON.stringify(e.value, null, 2);
      learnedRows.push({
        id: `kv:${e.project}:${e.store}:${e.key}`,
        primary: shortKey,
        secondary: preview,
        right: tag || (e.project !== "default" ? e.project : ""),
        tone: e.key.startsWith("memory/user/") ? "accent" : "normal",
        detail: {
          title: e.key,
          subtitle: `KV store · ${e.project}/${e.store}`,
          body: fullJson,
          copyText: fullJson,
          url: `${baseUrl.replace(/\/$/, "")}/account`,
        },
      });
    }
  } else {
    for (const st of stores.slice(0, 8)) {
      learnedRows.push({
        id: `store:${st.resourceId}`,
        primary: st.project === "default" ? st.name : `${st.project}/${st.name}`,
        secondary: st.purpose || "Key-value store",
        right: st.usageThisMonthUsd || "",
      });
    }
  }

  const kvWidget: CustomWidget = {
    id: "xor-memory",
    pluginId: "xor",
    title: recentNotes.length > 0 ? "RECENTLY LEARNED" : "STORED MEMORY (KV)",
    subtitle:
      notesStats
        ? `${notesStats.total.toLocaleString("en-US")} notes · ${notesStats.dbLabel}`
        : kvEntries.length > 0
          ? `${kvEntries.length} keys`
          : includeContents
            ? `${stores.length} store${stores.length === 1 ? "" : "s"}`
            : "free-only mode",
    defaultTab,
    priority: 20,
    keyValues:
      learnedRows.length === 0
        ? [{ label: "Memory", value: "No memories saved yet", tone: "muted" }]
        : undefined,
    rows: learnedRows,
  };

  // ── CARD 3: PAGES & RECENT FILES ───────────────────────────────────────────
  const filePageRows: HostRow[] = [];
  for (const pg of pages.slice(0, 6)) {
    const s = pg.summary ?? {};
    const vis = typeof s["visibility"] === "string" ? s["visibility"] : "private";
    const ver = typeof s["version"] === "number" ? `v${s["version"]}` : "";
    const link = typeof s["link"] === "string" ? s["link"] : "";
    filePageRows.push({
      id: `page:${pg.resourceId}`,
      primary: `↗ ${pg.name}${pg.purpose ? ` — ${pg.purpose}` : ""}`,
      right: [vis, ver].filter(Boolean).join(" · "),
      tone: vis === "public" ? "success" : "accent",
      actions: link
        ? [{ id: "open_url", pluginId: "xor", label: `Open ${pg.name}`, args: { url: link } }]
        : undefined,
    });
  }

  const sortedFiles = [...recentFiles].sort((a, b) => {
    const am = parseTimestampMs(a.createdAt) ?? 0;
    const bm = parseTimestampMs(b.createdAt) ?? 0;
    return bm - am;
  });
  for (const f of sortedFiles.slice(0, 14)) {
    const ms = parseTimestampMs(f.createdAt);
    const shortProj = f.project.replace(/^(?:repo-[a-z0-9-]+?-|project-)/i, "");
    const parts = f.path.split("/").filter(Boolean);
    const fileName = parts[parts.length - 1] ?? f.path;
    const primary = f.project !== "default" ? `${shortProj}/${fileName}` : f.path;
    filePageRows.push({
      id: `file:${f.project}:${f.space}:${f.path}`,
      primary,
      right: [formatBytes(f.size), ms ? formatAge(ms) : ""].filter(Boolean).join(" · "),
      tone: "normal",
      actions: [
        {
          id: "open_file",
          pluginId: "xor",
          label: "Open / Download File",
          args: { project: f.project, space: f.space, path: f.path },
        },
      ],
      detail: {
        title: fileName,
        subtitle: `${f.project}/${f.space}`,
        meta: [
          ...(f.size !== undefined ? [{ label: "Size", value: formatBytes(f.size) }] : []),
          ...(f.contentType ? [{ label: "Type", value: f.contentType }] : []),
          ...(ms ? [{ label: "Saved", value: `${formatAge(ms)} ago` }] : []),
        ],
        body: `Path: ${f.path}\nProject: ${f.project}\nSpace: ${f.space}\n\nPress [o] or click "Open" to generate a temporary download link and open it in your browser.`,
        copyText: f.path,
      },
    });
  }

  const pagesFilesWidget: CustomWidget = {
    id: "xor-pages-files",
    pluginId: "xor",
    title: "PAGES & RECENT FILES",
    subtitle: `${pages.length} pages · ${recentFiles.length} recent`,
    defaultTab,
    priority: 30,
    keyValues:
      filePageRows.length === 0
        ? [{ label: "Files & Pages", value: "No published pages or recent files", tone: "muted" }]
        : undefined,
    rows: filePageRows,
  };

  // ── CARD 4: AUTOMATIONS, AGENTS & DATABASES ────────────────────────────────
  const autoRows: HostRow[] = [];

  for (const ag of agents) {
    const s = ag.summary ?? {};
    const running = s["running"] === true;
    const paused = s["paused"] === true;
    const outcome = typeof s["last_outcome"] === "string" ? s["last_outcome"] : "";
    const lastMs = parseTimestampMs(s["last_run_at"]);
    const stateLabel = running ? "RUNNING" : paused ? "PAUSED" : outcome ? outcome.toUpperCase() : "IDLE";
    const tone: HostRow["tone"] =
      outcome === "failed" || outcome === "error"
        ? "danger"
        : running
          ? "accent"
          : paused
            ? "warn"
            : "success";
    autoRows.push({
      id: `agent:${ag.resourceId}`,
      primary: `AGENT  ${ag.name}`,
      secondary: ag.purpose || (typeof s["model"] === "string" ? s["model"] : ""),
      right: [stateLabel, lastMs ? formatAge(lastMs) : ""].filter(Boolean).join(" · "),
      tone,
    });
    if (outcome === "failed" || outcome === "error") {
      attention.push({
        id: `xor-agent-fail:${ag.resourceId}`,
        severity: "high",
        category: "custom",
        title: `XOR agent failed: ${ag.name}`,
        subtitle: typeof s["last_reason"] === "string" ? s["last_reason"] : ag.purpose || "Check XOR run logs",
        host,
        pluginId: "xor",
        sinceMs: lastMs ?? undefined,
      });
    }
  }

  for (const sc of schedules) {
    const s = sc.summary ?? {};
    const paused = s["paused"] === true;
    const fails = typeof s["failures_in_row"] === "number" ? s["failures_in_row"] : 0;
    const when = typeof s["when"] === "string" ? s["when"] : "";
    const nextMs = parseTimestampMs(s["next_run"]);
    const nextStr = nextMs
      ? new Date(nextMs).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
      : "";
    autoRows.push({
      id: `sched:${sc.resourceId}`,
      primary: `CRON   ${sc.name}`,
      secondary: when || sc.purpose || "",
      right: fails > 0 ? `${fails} fail` : paused ? "PAUSED" : nextStr ? `next ${nextStr}` : "active",
      tone: fails > 0 ? "danger" : paused ? "warn" : "success",
    });
    if (fails > 0) {
      attention.push({
        id: `xor-sched-fail:${sc.resourceId}`,
        severity: "high",
        category: "custom",
        title: `XOR schedule failing: ${sc.name}`,
        subtitle: `${fails} failure${fails === 1 ? "" : "s"} in a row · ${when}`,
        host,
        pluginId: "xor",
      });
    }
  }

  for (const ib of inboxes) {
    const s = ib.summary ?? {};
    const events = typeof s["events"] === "number" ? s["events"] : typeof s["kept"] === "number" ? s["kept"] : null;
    autoRows.push({
      id: `inbox:${ib.resourceId}`,
      primary: `INBOX  ${ib.name}`,
      secondary: ib.purpose || "",
      right: events !== null ? `${events} events` : "ready",
      tone: "normal",
    });
  }

  // When SQLite notes occupy Card 2, surface KV memory keys in Card 4 alongside automations & DBs
  if (recentNotes.length > 0 && kvEntries.length > 0) {
    for (const e of kvEntries.slice(0, 8)) {
      const { preview, tag } = summarizeKvEntry(e.value);
      const fullJson =
        typeof e.value === "string" ? e.value : JSON.stringify(e.value, null, 2);
      autoRows.push({
        id: `kv-card4:${e.project}:${e.store}:${e.key}`,
        primary: `KV  ${e.key.replace(/^memory\//, "")}`,
        secondary: preview,
        right: tag || (e.project !== "default" ? e.project : ""),
        tone: e.key.startsWith("memory/user/") ? "accent" : "normal",
        detail: {
          title: e.key,
          subtitle: `KV store · ${e.project}/${e.store}`,
          body: fullJson,
          copyText: fullJson,
          url: `${baseUrl.replace(/\/$/, "")}/account`,
        },
      });
    }
  }

  for (const db of dbs.slice(0, 4)) {
    autoRows.push({
      id: `db:${db.resourceId}`,
      primary: `SQL    ${db.project === "default" ? db.name : `${db.project}/${db.name}`}`,
      secondary: db.purpose || "SQLite database",
      right: db.usageThisMonthUsd || "",
      tone: "muted",
      detail: {
        title: `SQLite · ${db.project}/${db.name}`,
        subtitle: db.usageThisMonthUsd ? `Usage this month: ${db.usageThisMonthUsd}` : "SQLite database",
        body: db.purpose || "Default SQLite database for this project.",
        url: `${baseUrl.replace(/\/$/, "")}/account`,
      },
    });
  }

  const automationsWidget: CustomWidget = {
    id: "xor-automations",
    pluginId: "xor",
    title: agents.length + schedules.length + inboxes.length > 0 ? "AUTOMATIONS & DATA" : "KV & DATABASES",
    subtitle:
      agents.length + schedules.length + inboxes.length > 0
        ? `${agents.length} agt · ${schedules.length} cron · ${dbs.length} sql`
        : `${kvEntries.length} kv · ${dbs.length} sql`,
    defaultTab,
    priority: 40,
    keyValues:
      autoRows.length === 0
        ? [{ label: "Automations", value: "No background agents, schedules, or inboxes", tone: "muted" }]
        : undefined,
    rows: autoRows,
  };

  return {
    widgets: [accountWidget, kvWidget, pagesFilesWidget, automationsWidget],
    attention,
  };
}

export const xorPlugin = definePlugin({
  id: "xor",
  name: "System of Reason (XOR)",
  version: "0.1.0",
  kind: "custom-widget",
  scope: "account",
  description: "Running dashboard for System of Reason memories, files, pages, schedules, and background agents",
  pollIntervalMs: 60_000,
  detect(ctx) {
    return resolveApiKey(getXorConfig(ctx)).length > 0;
  },
  async collect(ctx): Promise<PluginCollectResult> {
    const cfg = getXorConfig(ctx);
    const apiKey = resolveApiKey(cfg);
    if (!apiKey) {
      return {
        customWidgets: [
          {
            id: "xor-account",
            pluginId: "xor",
            title: "XOR ACCOUNT",
            priority: 10,
            error: "Set XOR_KEY or [xor] api_key in config.toml (read-only access key recommended)",
          },
        ],
      };
    }

    const baseUrl = String(cfg["base_url"] || "https://systemofreason.com");
    const projectFilter = typeof cfg["project"] === "string" && cfg["project"].trim() ? cfg["project"].trim() : undefined;
    const includeContents = cfg["include_contents"] !== false;
    const contentPollMs = typeof cfg["content_poll_ms"] === "number" ? Math.max(60_000, cfg["content_poll_ms"]) : 300_000;

    try {
      // Tier 1: FREE endpoints ($0.00)
      const [account, stuff] = await Promise.all([
        xorCall<XorAccount>(baseUrl, apiKey, "account", {}),
        xorCall<XorMyStuff>(baseUrl, apiKey, "my_stuff", projectFilter ? { project: projectFilter } : {}),
      ]);

      // Tier 2: Gentle 5-min cached reads for KV memory entries, SQLite notes, & recent files
      let kvEntries: XorKvEntry[] = contentCache?.kvEntries ?? [];
      let recentFiles: XorFileEntry[] = contentCache?.recentFiles ?? [];
      let recentNotes: XorNoteEntry[] = contentCache?.recentNotes ?? [];
      let notesStats: XorNotesStats | null = contentCache?.notesStats ?? null;
      const cacheStale = !contentCache || Date.now() - contentCache.fetchedAt >= contentPollMs;

      if (includeContents && cacheStale) {
        const allRes = Object.values(stuff.resources ?? {}).flat().filter((r) => r.status !== "deleted");
        const byActivity = (a: XorResource, b: XorResource) =>
          parseUsdAmount(b.usageThisMonthUsd) - parseUsdAmount(a.usageThisMonthUsd) ||
          (parseTimestampMs(b.createdAt) ?? 0) - (parseTimestampMs(a.createdAt) ?? 0);

        const stores = allRes.filter((r) => r.kind === "store").sort(byActivity).slice(0, 4);
        const spaces = allRes.filter((r) => r.kind === "files").sort(byActivity).slice(0, 6);
        const dbs = allRes.filter((r) => r.kind === "database").sort(byActivity);
        const memoryDb =
          dbs.find((d) => /memory|notes/i.test(`${d.name} ${d.purpose ?? ""}`)) ?? dbs[0];

        const nextKv: XorKvEntry[] = [];
        const nextFiles: XorFileEntry[] = [];
        const nextNotes: XorNoteEntry[] = [];
        let nextNotesStats: XorNotesStats | null = null;

        const jobs: Promise<void>[] = [];
        for (const st of stores) {
          jobs.push(
            xorCall<Record<string, unknown>>(baseUrl, apiKey, "kv_read", {
              op: "entries",
              project: st.project,
              store: st.name,
              limit: 25,
            })
              .then((res) => {
                const list = unwrapUntrusted<Array<{ key: string; value: unknown; truncated?: boolean }>>(res);
                if (Array.isArray(list)) {
                  for (const item of list) {
                    if (item && typeof item.key === "string") {
                      nextKv.push({
                        project: st.project,
                        store: st.name,
                        key: item.key,
                        value: item.value,
                        truncated: item.truncated,
                      });
                    }
                  }
                }
              })
              .catch(() => {}),
          );
        }

        for (const sp of spaces) {
          jobs.push(
            xorCall<Record<string, unknown>>(baseUrl, apiKey, "files_read", {
              op: "recent",
              project: sp.project,
              space: sp.name,
              limit: 10,
            })
              .then((res) => {
                const list = unwrapUntrusted<
                  Array<{ path: string; size?: number; content_type?: string; contentType?: string; created_at?: string | number; createdAt?: string | number }>
                >(res);
                if (Array.isArray(list)) {
                  for (const f of list) {
                    if (f && typeof f.path === "string") {
                      nextFiles.push({
                        project: sp.project,
                        space: sp.name,
                        path: f.path,
                        size: f.size,
                        contentType: f.contentType ?? f.content_type,
                        createdAt: f.createdAt ?? f.created_at,
                      });
                    }
                  }
                }
              })
              .catch(() => {}),
          );
        }

        if (memoryDb) {
          jobs.push(
            Promise.all([
              xorCall<Record<string, unknown>>(baseUrl, apiKey, "sql_read", {
                op: "query",
                project: memoryDb.project,
                database: memoryDb.name,
                sql: "SELECT count(*) AS total, count(DISTINCT project) AS projects, count(DISTINCT agent) AS agents FROM notes WHERE superseded_by IS NULL",
              }),
              xorCall<Record<string, unknown>>(baseUrl, apiKey, "sql_read", {
                op: "query",
                project: memoryDb.project,
                database: memoryDb.name,
                sql: "SELECT id, created_at, agent, project, kind, subject, substr(body, 1, 2000) AS body, tags, source FROM notes WHERE superseded_by IS NULL ORDER BY id DESC LIMIT 18",
              }),
            ])
              .then(([statsRes, rowsRes]) => {
                const statRow = parseSqlRows(statsRes)[0];
                if (statRow && typeof statRow["total"] === "number") {
                  nextNotesStats = {
                    dbLabel: `${memoryDb.project}/${memoryDb.name}`,
                    total: Number(statRow["total"]),
                    projects: Number(statRow["projects"] ?? 0),
                    agents: Number(statRow["agents"] ?? 0),
                  };
                }
                for (const r of parseSqlRows(rowsRes)) {
                  if (typeof r["subject"] === "string") {
                    nextNotes.push({
                      id: Number(r["id"] ?? 0),
                      createdAt: String(r["created_at"] ?? ""),
                      agent: String(r["agent"] ?? ""),
                      project: String(r["project"] ?? ""),
                      kind: String(r["kind"] ?? ""),
                      subject: r["subject"],
                      body: typeof r["body"] === "string" ? r["body"] : undefined,
                      tags: typeof r["tags"] === "string" ? r["tags"] : undefined,
                      source: typeof r["source"] === "string" ? r["source"] : undefined,
                    });
                  }
                }
              })
              .catch(() => {}),
          );
        }

        await Promise.allSettled(jobs);
        kvEntries = nextKv;
        recentFiles = nextFiles;
        recentNotes = nextNotes;
        notesStats = nextNotesStats;
        contentCache = { fetchedAt: Date.now(), kvEntries, recentFiles, recentNotes, notesStats };
      }

      const defaultTab = typeof cfg["tab"] === "string" && cfg["tab"].trim() ? cfg["tab"].trim().toLowerCase() : "xor";
      const { widgets, attention } = buildXorDashboard(
        account,
        stuff,
        kvEntries,
        recentFiles,
        baseUrl,
        ctx.host,
        includeContents,
        defaultTab,
        recentNotes,
        notesStats,
      );

      lastXorOverview = {
        updatedAt: Date.now(),
        account: {
          availableUsd: account.availableUsd,
          usageThisMonthUsd: account.usageThisMonthUsd ?? account.spentThisMonthUsd,
          readOnly: account.readOnly,
        },
        projects: Object.keys(stuff.resources ?? {}),
        kvCount: kvEntries.length,
        recentFilesCount: recentFiles.length,
        notesStats,
      };

      return { customWidgets: widgets, attention };
    } catch (err) {
      return {
        customWidgets: [
          {
            id: "xor-account",
            pluginId: "xor",
            title: "XOR ACCOUNT",
            priority: 10,
            error: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  },
  actions: {
    open_url: {
      id: "open_url",
      description: "Open System of Reason page, approval, or account URL",
      run: async (_ctx, args) => {
        if (typeof args["url"] === "string") return openExternalUrl(args["url"]);
        return { ok: false, message: "Missing URL" };
      },
    },
    open_file: {
      id: "open_file",
      description: "Generate a temporary download link for an XOR file and open it",
      run: async (ctx, args) => {
        const cfg = getXorConfig(ctx);
        const apiKey = resolveApiKey(cfg);
        if (!apiKey) return { ok: false, message: "Missing XOR API key" };
        const baseUrl = String(cfg["base_url"] || "https://systemofreason.com");
        const project = String(args["project"] || "default");
        const space = String(args["space"] || "default");
        const path = String(args["path"] || "");
        if (!path) return { ok: false, message: "Missing file path" };
        try {
          const res = await xorCall<Record<string, unknown>>(baseUrl, apiKey, "files_read", {
            op: "download_link",
            project,
            space,
            path,
          });
          const data = unwrapUntrusted<Record<string, unknown>>(res) ?? res;
          const url =
            (typeof data["url"] === "string" && data["url"]) ||
            (typeof data["download_url"] === "string" && data["download_url"]) ||
            (typeof (res["fields"] as Record<string, unknown> | undefined)?.["url"] === "string" &&
              String((res["fields"] as Record<string, unknown>)["url"])) ||
            "";
          if (!url) return { ok: false, message: "Could not obtain download link" };
          return { ok: true, message: `Opened ${path}`, data: { url } };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      },
    },
  },
  mcpTools: [
    {
      name: "overview",
      description: "Cached System of Reason (XOR) account, projects, KV memory, and automation overview",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => lastXorOverview ?? { error: "XOR not yet collected" },
    },
  ],
});
