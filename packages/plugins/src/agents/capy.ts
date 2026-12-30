import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  definePlugin,
  openExternalUrl,
  type AgentItem,
  type AgentStatus,
  type GraphNode,
  type PluginActionRef,
  type ProviderUsageRow,
  type UsageSnapshot,
  type UsageWindowKey,
  type UsageWindowSummary,
} from "@tui-bridge/sdk";

const DEFAULT_API_BASE = "https://api.capy.ai";
const DEFAULT_WEB_BASE = "https://capy.ai";
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_GRACE_MS = 60 * 60 * 1000;
const CACHE_TTL_MS = 25_000;
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;

const CAPY_USAGE_WINDOW_DAYS: Record<UsageWindowKey, number> = {
  "24h": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

interface CapyUsageSeriesTokens {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CapyUsageSeriesItem {
  start?: string;
  end?: string;
  llmDollars?: number;
  imageDollars?: number;
  vmDollars?: number;
  standaloneTokenFeeDollars?: number;
  billedDollars?: number;
  referenceDollars?: {
    connectedSubscription?: number;
    byok?: number;
  };
  tokens?: CapyUsageSeriesTokens;
}

export interface CapyUsageModelItem {
  model?: string;
  label?: string;
  dollars?: number;
  unbilled?: boolean;
  tokens?: CapyUsageSeriesTokens;
}

export interface CapyUsageBalanceResponse {
  currency?: string;
  grantedDollars?: number;
  usedDollars?: number;
  remainingDollars?: number;
  unlimited?: boolean;
  resetsAt?: string;
  included?: Array<{
    feature?: string;
    unit?: string;
    granted?: number;
    used?: number;
    remaining?: number;
    resetsAt?: string;
  }>;
}

interface CapyUsageTotals {
  llmCredits?: number | string;
  imageCredits?: number | string;
  vmCredits?: number | string;
  totalCredits?: number | string;
}

interface CapyThreadRecord {
  id: string;
  projectId?: string | null;
  title?: string | null;
  status?: string;
  archived?: boolean;
  needsYou?: boolean;
  ask?: unknown;
  hasUnreads?: boolean;
  lastModelId?: string | null;
  usage?: CapyUsageTotals | null;
  createdAt?: string;
  updatedAt?: string;
}

interface CapySubagentRecord {
  id: string;
  threadId: string;
  parentId?: string;
  subagentPath?: string;
  taskPath?: string;
  title?: string | null;
  status?: string;
  archived?: boolean;
  usage?: CapyUsageTotals | null;
  updatedAt?: string;
  lastActivityAt?: string | null;
}

interface CapyMessageRecord {
  id: string;
  source?: "user" | "assistant" | "tool" | string;
  tool?: string;
  text?: string;
  authorName?: string;
  model?: string;
  createdAt?: string;
}

interface CapyProjectRecord {
  id: string;
  name?: string;
  slug?: string;
}

interface CachedThreadTail {
  cursor: string | null;
  latestText: string;
  lastAssistantText: string;
  lastAssistantAt: number;
  fetchedAt: number;
}

let pollCache: { at: number; live: AgentItem[]; recent: AgentItem[] } | null = null;
let usageCache: { at: number; snapshot: UsageSnapshot | null } | null = null;
let projectCache: { at: number; byId: Map<string, string>; list: CapyProjectRecord[] } | null = null;
const threadTailCache = new Map<string, CachedThreadTail>();

export function resetCapyCache(): void {
  pollCache = null;
  usageCache = null;
  projectCache = null;
  threadTailCache.clear();
}

export function resolveCapyApiKey(config: Record<string, unknown> = {}): string {
  const direct = config["apiKey"] ?? config["api_key"] ?? config["token"];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const envName = String(config["apiKeyEnv"] ?? config["api_key_env"] ?? "CAPY_API_KEY").trim();
  if (envName && process.env[envName]?.trim()) return process.env[envName]!.trim();
  return (process.env["CAPY_API_KEY"] || "").trim();
}

function resolveApiBase(config: Record<string, unknown> = {}): string {
  const raw = config["baseUrl"] ?? config["base_url"] ?? process.env["CAPY_API_BASE_URL"];
  return (typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_API_BASE).replace(/\/+$/, "");
}

function resolveWebBase(config: Record<string, unknown> = {}): string {
  const raw = config["webUrl"] ?? config["web_url"];
  return (typeof raw === "string" && raw.trim() ? raw.trim() : DEFAULT_WEB_BASE).replace(/\/+$/, "");
}

export function detectCapyDesktopScheme(config: Record<string, unknown> = {}): "capy" | null {
  const configured = String(config["desktopScheme"] ?? config["desktop_scheme"] ?? "").trim().toLowerCase();
  if (configured === "web" || configured === "none" || configured === "false") return null;
  if (configured === "capy") return "capy";

  if (process.platform === "darwin") {
    return existsSync("/Applications/Capy.app") ? "capy" : null;
  }
  const home = homedir();
  if (
    existsSync(join(home, ".local", "share", "applications", "ai.capy.desktop.url-handler.desktop")) ||
    existsSync(join(home, ".local", "share", "capy", "protocols", "capy")) ||
    existsSync("/usr/share/applications/ai.capy.desktop.url-handler.desktop")
  ) {
    return "capy";
  }
  return null;
}

export function buildCapyThreadUrls(
  threadId: string,
  config: Record<string, unknown> = {},
  kind: "thread" | "captain" = "thread",
): { primaryUrl: string; webUrl: string; isDesktop: boolean } {
  const webBase = resolveWebBase(config);
  const pathPart = kind === "captain" ? `captains/${encodeURIComponent(threadId)}` : `threads/${encodeURIComponent(threadId)}`;
  const webUrl = `${webBase}/${pathPart}`;
  const scheme = detectCapyDesktopScheme(config);
  if (scheme) {
    return {
      primaryUrl: `${scheme}://${pathPart}`,
      webUrl,
      isDesktop: true,
    };
  }
  return { primaryUrl: webUrl, webUrl, isDesktop: false };
}

function parseStampMs(raw: unknown): number {
  if (typeof raw === "number") return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === "string" && raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function numericCredit(val: number | string | undefined): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export function formatCapyUsage(usage?: CapyUsageTotals | null): string | undefined {
  if (!usage) return undefined;
  const total = numericCredit(usage.totalCredits);
  if (total <= 0) return undefined;
  return `$${total.toFixed(2)}`;
}

function shortModelLabel(raw?: string | null): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  const tail = s.includes("/") ? s.slice(s.lastIndexOf("/") + 1) : s;
  return tail.length > 26 ? `${tail.slice(0, 25)}…` : tail;
}

async function capyFetch<T>(
  config: Record<string, unknown>,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  const apiKey = resolveCapyApiKey(config);
  if (!apiKey) return { ok: false, status: 0, error: "CAPY_API_KEY not configured" };
  const base = resolveApiBase(config);
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  try {
    const resp = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? 8000),
    });
    const text = await resp.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!resp.ok) {
      const errObj = parsed as { _tag?: string; message?: string } | undefined;
      const detail = errObj?.message || errObj?._tag || text.slice(0, 140) || `HTTP ${resp.status}`;
      return { ok: false, status: resp.status, error: `Capy API ${resp.status}: ${detail}` };
    }
    return { ok: true, status: resp.status, data: parsed as T };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

async function fetchProjects(config: Record<string, unknown>, now: number): Promise<Map<string, string>> {
  if (projectCache && now - projectCache.at < 5 * 60_000) {
    return projectCache.byId;
  }
  const res = await capyFetch<{ items?: CapyProjectRecord[] }>(config, "/api/v1/projects");
  const byId = new Map<string, string>();
  const list = res.ok && Array.isArray(res.data?.items) ? res.data!.items : [];
  for (const p of list) {
    if (p?.id) byId.set(p.id, String(p.name || p.slug || p.id).trim());
  }
  if (res.ok) {
    projectCache = { at: now, byId, list };
  }
  return byId;
}

async function resolveProjectId(config: Record<string, unknown>, rawProject?: string): Promise<string | undefined> {
  const clean = (rawProject ?? "").trim();
  if (!clean) return undefined;
  const res = await capyFetch<{ items?: CapyProjectRecord[] }>(config, "/api/v1/projects");
  const list = res.ok && Array.isArray(res.data?.items) ? res.data!.items : projectCache?.list ?? [];
  const lower = clean.toLowerCase();
  const exact = list.find(
    (p) =>
      p.id === clean ||
      (p.name && p.name.toLowerCase() === lower) ||
      (p.slug && p.slug.toLowerCase() === lower),
  );
  if (exact) return exact.id;
  const partial = list.find(
    (p) =>
      (p.name && p.name.toLowerCase().includes(lower)) ||
      (p.slug && p.slug.toLowerCase().includes(lower)),
  );
  return partial?.id ?? clean;
}

async function fetchThreadTail(
  config: Record<string, unknown>,
  threadId: string,
  now: number,
): Promise<CachedThreadTail | null> {
  const prev = threadTailCache.get(threadId);
  if (prev && now - prev.fetchedAt < 20_000) return prev;

  let cursor = prev?.cursor ?? null;
  let latestText = prev?.latestText ?? "";
  let lastAssistantText = prev?.lastAssistantText ?? "";
  let lastAssistantAt = prev?.lastAssistantAt ?? 0;

  // Walk at most 3 forward pages from saved cursor so polling stays cheap and bounded
  for (let page = 0; page < 3; page++) {
    const qs = new URLSearchParams({ limit: "50" });
    if (cursor) qs.set("after", cursor);
    const res = await capyFetch<{ items?: CapyMessageRecord[]; cursor?: string | null }>(
      config,
      `/api/v1/threads/${encodeURIComponent(threadId)}/messages?${qs.toString()}`,
      { timeoutMs: 5000 },
    );
    if (!res.ok || !res.data) break;
    const items = Array.isArray(res.data.items) ? res.data.items : [];
    for (const m of items) {
      const text = String(m.text ?? "").trim();
      if (text) latestText = text;
      if (m.source === "assistant" && text) {
        lastAssistantText = text;
        lastAssistantAt = parseStampMs(m.createdAt) || now;
      }
    }
    const nextCursor = typeof res.data.cursor === "string" && res.data.cursor ? res.data.cursor : null;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  const next: CachedThreadTail = {
    cursor,
    latestText,
    lastAssistantText,
    lastAssistantAt,
    fetchedAt: now,
  };
  threadTailCache.set(threadId, next);
  return next;
}

function mapSubagentStatus(raw?: string): GraphNode["status"] {
  const s = (raw ?? "").toLowerCase();
  if (s === "working") return "working";
  if (s === "failed") return "blocked";
  return "done";
}

export function mapCapyThreadToAgent(opts: {
  thread: CapyThreadRecord;
  workspace: string;
  now: number;
  config: Record<string, unknown>;
  isCaptain?: boolean;
  subagents?: CapySubagentRecord[];
  crew?: CapyThreadRecord[];
  tail?: CachedThreadTail | null;
}): { item: AgentItem; isLive: boolean } {
  const { thread, workspace, now, config, isCaptain = false, subagents = [], crew = [], tail } = opts;
  const sid = thread.id;
  const since = parseStampMs(thread.updatedAt || thread.createdAt) || now;
  const statusRaw = String(thread.status || "").toLowerCase();
  const archived = Boolean(thread.archived) || statusRaw === "archived";

  let status: AgentStatus = "done";
  let statusLabel = "RECENT";
  let activity = "";
  let isLive = false;

  if (thread.needsYou || thread.ask) {
    status = thread.ask ? "blocked" : "review";
    statusLabel = thread.ask ? "APPROVAL" : "NEEDS YOU";
    activity = thread.ask ? "Waiting for approval" : "Needs your reply";
    isLive = !archived;
  } else if (statusRaw === "working") {
    status = "working";
    statusLabel = "WORKING";
    activity = isCaptain ? "Captain directing crew…" : "Capy is working…";
    isLive = true;
  } else if (statusRaw === "failed") {
    status = "blocked";
    statusLabel = "FAILED";
    activity = "Last run failed";
    isLive = !archived && now - since < 24 * 60 * 60 * 1000;
  } else if (statusRaw === "waiting") {
    status = "idle";
    statusLabel = "WAITING";
    activity = "Waiting on CI, timer, or subagent";
    isLive = !archived;
  } else if (statusRaw === "idle" && !archived && now - since < LIVE_GRACE_MS) {
    status = "review";
    statusLabel = "READY";
    activity = "Waiting for your reply";
    isLive = true;
  }

  const urls = buildCapyThreadUrls(sid, config, isCaptain ? "captain" : "thread");
  const modelShort = shortModelLabel(thread.lastModelId);
  const kindLabel = isCaptain
    ? modelShort
      ? `Capy Captain · ${modelShort}`
      : "Capy Captain"
    : modelShort
      ? `Capy · ${modelShort}`
      : "Capy";

  const graph: GraphNode[] = [];
  for (const sub of subagents.slice(0, 12)) {
    const pathPrefix = sub.subagentPath || sub.taskPath || "";
    const subTitle = String(sub.title || sub.id).trim();
    const label = pathPrefix ? `${pathPrefix} · ${subTitle}` : subTitle;
    const subCost = formatCapyUsage(sub.usage);
    graph.push({
      id: sub.id,
      label: label.slice(0, 56),
      status: mapSubagentStatus(sub.status),
      detail: [sub.status, subCost].filter(Boolean).join(" · ") || undefined,
      agentId: `capy:subagent:${sub.id}`,
      jumpUrl: urls.primaryUrl,
    });
  }
  for (const member of crew.slice(0, 12)) {
    const mUrls = buildCapyThreadUrls(member.id, config, "thread");
    graph.push({
      id: member.id,
      label: String(member.title || member.id).trim().slice(0, 56),
      status: mapSubagentStatus(member.status),
      detail: [member.status, formatCapyUsage(member.usage)].filter(Boolean).join(" · ") || undefined,
      agentId: `capy:thread:${member.id}`,
      jumpUrl: mUrls.primaryUrl,
    });
  }

  const summary = tail?.lastAssistantText || tail?.latestText || "";
  const latest = summary
    ? summary.replace(/\s+/g, " ").trim().slice(0, 140)
    : activity || statusLabel;

  const actions: PluginActionRef[] = [
    {
      id: "open",
      pluginId: "agents-capy",
      label: urls.isDesktop ? "Open in Capy Desktop" : "Open in Capy",
      args: { url: urls.primaryUrl },
      mutating: true,
    },
    ...(urls.isDesktop
      ? [
          {
            id: "open_web",
            pluginId: "agents-capy",
            label: "Open on web",
            args: { url: urls.webUrl },
            mutating: true,
          },
        ]
      : []),
    {
      id: "send",
      pluginId: "agents-capy",
      label: "Reply to Capy",
      args: { threadId: sid, delivery: "steer" },
      mutating: true,
    },
    ...(status === "working"
      ? [
          {
            id: "interrupt",
            pluginId: "agents-capy",
            label: "Interrupt",
            args: { threadId: sid },
            mutating: true,
          },
        ]
      : []),
  ];

  const item: AgentItem = {
    id: isCaptain ? `capy:captain:${sid}` : `capy:thread:${sid}`,
    name: String(thread.title || (isCaptain ? "Capy Captain" : "Capy thread")).trim().slice(0, 100),
    kind: "capy",
    kindLabel,
    workspace: workspace || "Capy",
    host: "cloud",
    status,
    statusLabel,
    activity: activity || statusLabel,
    latest,
    lastTurnSummary: tail?.lastAssistantText ? tail.lastAssistantText.slice(0, 1200) : undefined,
    lastTurnAt: tail?.lastAssistantAt || undefined,
    sinceMs: since,
    isRecent: !isLive,
    usageModel: thread.lastModelId || undefined,
    usageCost: formatCapyUsage(thread.usage),
    graph: graph.length > 0 ? graph : undefined,
    jump: {
      kind: "url",
      url: urls.primaryUrl,
      sessionId: sid,
      workspace: workspace || "Capy",
    },
    actions,
  };

  return { item, isLive };
}

function formatCapyLocalDay(ms: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  } catch {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
}

function formatCapyResetCountdown(resetMs: number | undefined, nowMs: number): string | undefined {
  if (!resetMs || resetMs <= 0) return undefined;
  const diffSec = Math.floor((resetMs - nowMs) / 1000);
  if (diffSec <= 0) return "reset passed";
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  if (d > 0) return `resets ${d}d ${h}h`;
  if (h > 0) return `resets ${h}h ${m}m`;
  return `resets ${Math.max(1, m)}m`;
}

function normalizeCapyTokens(t?: CapyUsageSeriesTokens): {
  total: number;
  uncachedInput: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
} {
  const rawInput = Math.max(0, Number(t?.inputTokens ?? 0) || 0);
  const output = Math.max(0, Number(t?.outputTokens ?? 0) || 0);
  const cacheRead = Math.max(0, Number(t?.cacheReadTokens ?? 0) || 0);
  const cacheWrite = Math.max(0, Number(t?.cacheWriteTokens ?? 0) || 0);
  // Capy's inputTokens includes cacheReadTokens + cacheWriteTokens; avoid double-counting cache tokens.
  const uncachedInput = Math.max(0, rawInput - cacheRead - cacheWrite);
  const total = Math.max(rawInput, cacheRead + cacheWrite) + output;
  return { total, uncachedInput, output, cacheRead, cacheWrite };
}

function capyFeatureLabel(feature: string): string {
  const key = feature.trim().toLowerCase();
  if (key === "machine_minutes") return "VM min";
  if (key === "review_credits") return "Reviews";
  return key
    .split("_")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ") || "Quota";
}

function selectCapyPlanQuota(
  balance: CapyUsageBalanceResponse | null,
  nowMs: number,
): {
  quotaUsedPct: number | null;
  quotaLabel?: string;
  resetLabel?: string;
  note?: string;
} {
  if (!balance) return { quotaUsedPct: null };
  interface Meter {
    label: string;
    pct: number;
    resetMs: number;
    priority: number;
    summary: string;
  }
  const meters: Meter[] = [];

  if (Array.isArray(balance.included)) {
    for (const item of balance.included) {
      const granted = Number(item.granted ?? 0);
      const used = Number(item.used ?? 0);
      if (!Number.isFinite(granted) || granted <= 0) continue;
      const pct = Math.max(0, Math.min(100, Math.round((used / granted) * 100)));
      const label = capyFeatureLabel(String(item.feature || ""));
      const resetMs = parseStampMs(item.resetsAt || balance.resetsAt);
      const priority = item.feature === "machine_minutes" ? 2 : item.feature === "review_credits" ? 1 : 0;
      meters.push({ label, pct, resetMs, priority, summary: `${label} ${pct}%` });
    }
  }

  const grantedDollars = Number(balance.grantedDollars ?? 0);
  const usedDollars = Number(balance.usedDollars ?? 0);
  if (!balance.unlimited && Number.isFinite(grantedDollars) && grantedDollars > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((usedDollars / grantedDollars) * 100)));
    const resetMs = parseStampMs(balance.resetsAt);
    meters.push({
      label: "Credits",
      pct,
      resetMs,
      priority: 0,
      summary: `Credits $${usedDollars.toFixed(2)}/$${grantedDollars.toFixed(0)}`,
    });
  }

  if (meters.length === 0) return { quotaUsedPct: null };
  const sorted = [...meters].sort((a, b) => b.pct - a.pct || b.priority - a.priority);
  const top = sorted[0]!;
  return {
    quotaUsedPct: top.pct,
    quotaLabel: top.label,
    resetLabel: formatCapyResetCountdown(top.resetMs, nowMs),
    note: meters.map((m) => m.summary).join(" · "),
  };
}

export function buildCapyUsageSnapshot(input: {
  seriesItems: CapyUsageSeriesItem[];
  balance: CapyUsageBalanceResponse | null;
  models7d?: CapyUsageModelItem[];
  nowMs: number;
  scopeLabel?: string;
  timeZone?: string;
}): UsageSnapshot | null {
  const { seriesItems, balance, models7d = [], nowMs, scopeLabel = "Capy", timeZone } = input;
  const quota = selectCapyPlanQuota(balance, nowMs);
  if (seriesItems.length === 0 && quota.quotaUsedPct === null) return null;

  interface DayAcc {
    tokens: number;
    uncachedInput: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    estCost: number;
    repCost: number;
  }

  const byDay = new Map<string, DayAcc>();
  for (const item of seriesItems) {
    const startMs = parseStampMs(item.start);
    if (!startMs) continue;
    const endMs = parseStampMs(item.end);
    // Map each UTC bucket by its midpoint so partial/full UTC days align cleanly with local day keys.
    const anchorMs = endMs > startMs ? Math.floor((startMs + endMs) / 2) : startMs;
    const day = formatCapyLocalDay(anchorMs, timeZone);

    const tok = normalizeCapyTokens(item.tokens);
    const repCost = Math.max(
      0,
      Number(
        item.billedDollars ??
          (Number(item.llmDollars ?? 0) +
            Number(item.imageDollars ?? 0) +
            Number(item.vmDollars ?? 0) +
            Number(item.standaloneTokenFeeDollars ?? 0)),
      ) || 0,
    );
    const estCost = Math.max(
      0,
      (Number(item.referenceDollars?.connectedSubscription ?? 0) || 0) +
        (Number(item.referenceDollars?.byok ?? 0) || 0),
    );

    let acc = byDay.get(day);
    if (!acc) {
      acc = { tokens: 0, uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, estCost: 0, repCost: 0 };
      byDay.set(day, acc);
    }
    acc.tokens += tok.total;
    acc.uncachedInput += tok.uncachedInput;
    acc.output += tok.output;
    acc.cacheRead += tok.cacheRead;
    acc.cacheWrite += tok.cacheWrite;
    acc.estCost += estCost;
    acc.repCost += repCost;
  }

  const normalizedModels7d = models7d
    .map((m) => {
      const tok = normalizeCapyTokens(m.tokens);
      const cost = Number(m.dollars ?? 0);
      return {
        model: String(m.model || m.label || "unknown"),
        tokens: tok.total,
        costUsd: Number.isFinite(cost) && cost > 0 ? cost : null,
      };
    })
    .filter((m) => m.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 4);

  const windows = {} as Record<UsageWindowKey, UsageWindowSummary>;
  for (const key of ["24h", "7d", "30d", "90d"] as const) {
    const days = CAPY_USAGE_WINDOW_DAYS[key];
    const dayKeys: string[] = [];
    const seen = new Set<string>();
    for (let i = days - 1; i >= 0; i--) {
      const dk = formatCapyLocalDay(nowMs - i * 86400_000, timeZone);
      if (!seen.has(dk)) {
        seen.add(dk);
        dayKeys.push(dk);
      }
    }

    let tokens = 0;
    let uncachedInput = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let estCost = 0;
    let repCost = 0;
    const dailyTokens: number[] = [];

    for (const dk of dayKeys) {
      const acc = byDay.get(dk);
      if (acc) {
        tokens += acc.tokens;
        uncachedInput += acc.uncachedInput;
        output += acc.output;
        cacheRead += acc.cacheRead;
        cacheWrite += acc.cacheWrite;
        estCost += acc.estCost;
        repCost += acc.repCost;
        dailyTokens.push(acc.tokens);
      } else {
        dailyTokens.push(0);
      }
    }

    const providers: ProviderUsageRow[] = [];
    if (tokens > 0 || repCost > 0 || estCost > 0 || quota.quotaUsedPct !== null) {
      providers.push({
        id: "capy",
        label: "Capy",
        tokens,
        inputTokens: uncachedInput,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        sessions: 0,
        estimatedCostUsd: estCost > 0 ? estCost : null,
        reportedCostUsd: repCost > 0 ? repCost : null,
        quotaUsedPct: quota.quotaUsedPct,
        quotaLabel: quota.quotaLabel,
        resetLabel: quota.resetLabel,
        note: quota.note,
        sourceScope: "account",
        models: key === "7d" && normalizedModels7d.length > 0 ? normalizedModels7d : undefined,
      });
    }

    windows[key] = {
      key,
      totalTokens: tokens,
      sessions: 0,
      estimatedCostUsd: estCost,
      reportedCostUsd: repCost,
      dailyTokens,
      dailyLabels: dayKeys,
      providers,
    };
  }

  return {
    generatedAt: nowMs,
    scopeLabel,
    windows,
    sources: [
      {
        id: "capy-usage",
        label: "Capy API",
        status: "ok",
        detail: quota.note || "Cloud token & plan usage",
        updatedAt: nowMs,
      },
    ],
  };
}

async function fetchCapyUsageSnapshot(
  config: Record<string, unknown>,
  nowMs: number,
): Promise<UsageSnapshot | null> {
  if (usageCache && nowMs - usageCache.at < USAGE_CACHE_TTL_MS) {
    return usageCache.snapshot;
  }

  const toIso = new Date(nowMs).toISOString();
  const from90d = new Date(nowMs - 91 * 86400_000).toISOString();
  const from7d = new Date(nowMs - 7 * 86400_000).toISOString();

  const [balanceRes, summary7dRes] = await Promise.all([
    capyFetch<CapyUsageBalanceResponse>(config, "/api/v1/usage/balance", { timeoutMs: 8000 }),
    capyFetch<{ models?: CapyUsageModelItem[] }>(
      config,
      `/api/v1/usage?${new URLSearchParams({ from: from7d, to: toIso }).toString()}`,
      { timeoutMs: 8000 },
    ),
  ]);

  const seriesItems: CapyUsageSeriesItem[] = [];
  let cursor: string | null = null;
  let seriesOk = false;
  for (let page = 0; page < 4; page++) {
    const qs = new URLSearchParams({ from: from90d, to: toIso, granularity: "day" });
    if (cursor) qs.set("cursor", cursor);
    const res = await capyFetch<{ items?: CapyUsageSeriesItem[]; cursor?: string | null }>(
      config,
      `/api/v1/usage/series?${qs.toString()}`,
      { timeoutMs: 8000 },
    );
    if (!res.ok) break;
    seriesOk = true;
    const items = Array.isArray(res.data?.items) ? res.data!.items : [];
    seriesItems.push(...items);
    const nextCursor = typeof res.data?.cursor === "string" && res.data.cursor ? res.data.cursor : null;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  if (!seriesOk && !balanceRes.ok) {
    // Keep any previous snapshot if the API briefly blipped
    return usageCache?.snapshot ?? null;
  }

  const snapshot = buildCapyUsageSnapshot({
    seriesItems,
    balance: balanceRes.ok ? (balanceRes.data ?? null) : null,
    models7d: summary7dRes.ok && Array.isArray(summary7dRes.data?.models) ? summary7dRes.data!.models : [],
    nowMs,
  });
  usageCache = { at: nowMs, snapshot };
  return snapshot;
}

export const capyPlugin = definePlugin({
  id: "agents-capy",
  name: "Capy",
  version: "0.1.0",
  description:
    "Live and recent Capy threads, Captains, nested subagent trees, PR reviews, usage, and direct steering/spawning",
  kind: "agent-source",
  scope: "account",
  pollIntervalMs: 30_000,

  detect(ctx) {
    return Boolean(resolveCapyApiKey(ctx.config));
  },

  async collect(ctx) {
    const now = ctx.nowMs();
    if (pollCache && now - pollCache.at < CACHE_TTL_MS) {
      return {
        agents: pollCache.live,
        recentAgents: pollCache.recent,
        ...(usageCache?.snapshot ? { usage: usageCache.snapshot } : {}),
      };
    }
    if (!resolveCapyApiKey(ctx.config)) return {};

    const [projectsById, threadsRes, captainsRes, usageSnap] = await Promise.all([
      fetchProjects(ctx.config, now),
      capyFetch<{ items?: CapyThreadRecord[] }>(ctx.config, "/api/v1/threads?limit=35"),
      capyFetch<{ items?: CapyThreadRecord[] }>(ctx.config, "/api/v1/captains?limit=15"),
      fetchCapyUsageSnapshot(ctx.config, now),
    ]);

    const threads = threadsRes.ok && Array.isArray(threadsRes.data?.items) ? threadsRes.data!.items : [];
    const captains = captainsRes.ok && Array.isArray(captainsRes.data?.items) ? captainsRes.data!.items : [];
    const captainIds = new Set(captains.map((c) => c.id));

    const live: AgentItem[] = [];
    const recent: AgentItem[] = [];

    // Hydrate subagents + tail messages for the top 10 most recent non-archived threads
    const sortedThreads = [...threads]
      .filter((t) => t?.id && !captainIds.has(t.id))
      .sort((a, b) => parseStampMs(b.updatedAt || b.createdAt) - parseStampMs(a.updatedAt || a.createdAt));

    const hydrateIds = new Set(
      sortedThreads
        .filter((t) => !t.archived && String(t.status || "").toLowerCase() !== "archived")
        .slice(0, 10)
        .map((t) => t.id),
    );

    const subagentByThread = new Map<string, CapySubagentRecord[]>();
    const tailByThread = new Map<string, CachedThreadTail | null>();

    await Promise.all(
      [...hydrateIds].map(async (tid) => {
        const [subRes, tail] = await Promise.all([
          capyFetch<{ items?: CapySubagentRecord[] }>(
            ctx.config,
            `/api/v1/threads/${encodeURIComponent(tid)}/subagents?limit=25`,
            { timeoutMs: 5000 },
          ),
          fetchThreadTail(ctx.config, tid, now),
        ]);
        if (subRes.ok && Array.isArray(subRes.data?.items)) {
          subagentByThread.set(tid, subRes.data!.items);
        }
        tailByThread.set(tid, tail);
      }),
    );

    // Fetch Captain crews first so crew threads link back to their owning Captain in Flows
    const crewByCaptain = new Map<string, CapyThreadRecord[]>();
    const parentByThreadId = new Map<string, { captainId: string; captainTitle: string }>();
    await Promise.all(
      captains.slice(0, 10).map(async (captain) => {
        const crewRes = await capyFetch<{ items?: CapyThreadRecord[] }>(
          ctx.config,
          `/api/v1/captains/${encodeURIComponent(captain.id)}/crew`,
          { timeoutMs: 5000 },
        );
        const crew = crewRes.ok && Array.isArray(crewRes.data?.items) ? crewRes.data!.items : [];
        crewByCaptain.set(captain.id, crew);
        const captainTitle = String(captain.title || "Capy Captain").trim().slice(0, 80);
        for (const member of crew) {
          if (member?.id) parentByThreadId.set(member.id, { captainId: captain.id, captainTitle });
        }
      }),
    );

    for (const thread of sortedThreads.slice(0, 35)) {
      const workspace = (thread.projectId && projectsById.get(thread.projectId)) || "Capy";
      const { item, isLive } = mapCapyThreadToAgent({
        thread,
        workspace,
        now,
        config: ctx.config,
        subagents: subagentByThread.get(thread.id) ?? [],
        tail: tailByThread.get(thread.id) ?? null,
      });
      const parent = parentByThreadId.get(thread.id);
      if (parent) {
        item.parentId = `capy:captain:${parent.captainId}`;
        item.parentName = parent.captainTitle;
      }
      if (isLive) live.push(item);
      else if (now - item.sinceMs <= RECENT_MS) recent.push(item);
    }

    for (const captain of captains.slice(0, 10)) {
      const workspace = (captain.projectId && projectsById.get(captain.projectId)) || "Capy";
      const crew = crewByCaptain.get(captain.id) ?? [];
      const { item, isLive } = mapCapyThreadToAgent({
        thread: captain,
        workspace,
        now,
        config: ctx.config,
        isCaptain: true,
        crew,
      });
      if (isLive) live.push(item);
      else if (now - item.sinceMs <= RECENT_MS) recent.push(item);
    }

    live.sort((a, b) => b.sinceMs - a.sinceMs);
    recent.sort((a, b) => b.sinceMs - a.sinceMs);
    pollCache = { at: now, live: live.slice(0, 25), recent: recent.slice(0, 25) };
    return {
      agents: pollCache.live,
      recentAgents: pollCache.recent,
      ...(usageSnap ? { usage: usageSnap } : {}),
    };
  },

  actions: {
    open: {
      id: "open",
      description: "Open a Capy thread or Captain in Capy Desktop (when installed) or the browser",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || DEFAULT_WEB_BASE));
      },
    },
    open_web: {
      id: "open_web",
      description: "Open a Capy thread or Captain in the web browser (capy.ai)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || DEFAULT_WEB_BASE));
      },
    },
    read_output: {
      id: "read_output",
      description: "Read recent formatted transcript messages from a Capy thread or Captain",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          threadId: { type: "string" },
          lines: { type: "number" },
        },
      },
      async run(ctx, args) {
        const threadId = String(args["threadId"] || args["sessionId"] || args["target"] || "").trim();
        if (!threadId) return { ok: false, message: "Missing Capy threadId" };
        const maxMsgs = Math.min(40, Math.max(5, Number(args["lines"] || 20)));
        const allItems: CapyMessageRecord[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 4; page++) {
          const qs = new URLSearchParams({ limit: "50" });
          if (cursor) qs.set("after", cursor);
          const res = await capyFetch<{ items?: CapyMessageRecord[]; cursor?: string | null }>(
            ctx.config,
            `/api/v1/threads/${encodeURIComponent(threadId)}/messages?${qs.toString()}`,
            { timeoutMs: 6000 },
          );
          if (!res.ok) return { ok: false, message: res.error || "Failed to load Capy transcript" };
          const items = Array.isArray(res.data?.items) ? res.data!.items : [];
          allItems.push(...items);
          const nextCursor = typeof res.data?.cursor === "string" && res.data.cursor ? res.data.cursor : null;
          if (!nextCursor || nextCursor === cursor) break;
          cursor = nextCursor;
        }
        const tail = allItems.slice(-maxMsgs);
        const formatted = tail
          .map((m) => {
            const role = m.source === "assistant" ? "Capy" : m.source === "tool" ? `Tool(${m.tool || "call"})` : m.authorName || "User";
            const text = String(m.text || "").trim();
            return text ? `[${role}] ${text}` : `[${role}]`;
          })
          .join("\n\n");
        return {
          ok: true,
          message: `Loaded ${tail.length} Capy messages`,
          data: { threadId, count: tail.length, output: formatted || "(No transcript messages yet)" },
        };
      },
    },
    send: {
      id: "send",
      description: "Send a message to an existing Capy thread (delivery: steer, queue, or interrupt)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string" },
          sessionId: { type: "string" },
          text: { type: "string" },
          delivery: { type: "string", enum: ["steer", "queue", "interrupt"] },
        },
        required: ["text"],
      },
      async run(ctx, args) {
        const threadId = String(args["threadId"] || args["sessionId"] || "").trim();
        const text = String(args["text"] || "").trim();
        const deliveryRaw = String(args["delivery"] || "steer").trim().toLowerCase();
        const delivery =
          deliveryRaw === "queue" || deliveryRaw === "interrupt" || deliveryRaw === "steer"
            ? deliveryRaw
            : "steer";
        if (!threadId || !text) return { ok: false, message: "Missing threadId or text" };
        const res = await capyFetch<Record<string, unknown>>(
          ctx.config,
          `/api/v1/threads/${encodeURIComponent(threadId)}/message`,
          { method: "POST", body: { text, delivery } },
        );
        pollCache = null;
        if (!res.ok) return { ok: false, message: res.error || "Failed to send message to Capy" };
        return {
          ok: true,
          message: `Sent ${delivery} message to Capy thread ${threadId}`,
          data: { threadId, delivery, receipt: res.data },
        };
      },
    },
    start: {
      id: "start",
      description: "Create a new Capy thread (or Captain when captain=true) with idempotent requestId",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project ID or name" },
          projectId: { type: "string" },
          title: { type: "string" },
          message: { type: "string" },
          requestId: { type: "string" },
          captain: { type: "boolean" },
          machineSize: { type: "string", enum: ["small", "medium", "large", "ultra", "hyper", "bigguy"] },
        },
        required: ["message"],
      },
      async run(ctx, args) {
        const message = String(args["message"] || "").trim();
        if (!message) return { ok: false, message: "Missing message" };
        const projectId = await resolveProjectId(
          ctx.config,
          String(args["projectId"] || args["project"] || ""),
        );
        const requestId = String(args["requestId"] || `tb-${randomUUID()}`).slice(0, 191);
        const title = typeof args["title"] === "string" && args["title"].trim() ? args["title"].trim() : undefined;
        const isCaptain = Boolean(args["captain"]);

        if (isCaptain) {
          const res = await capyFetch<CapyThreadRecord>(ctx.config, "/api/v1/captains", {
            method: "POST",
            body: {
              requestId,
              name: (title || message.split("\n")[0] || "Capy Captain").slice(0, 100),
              brief: message,
              ...(projectId ? { projectId } : {}),
            },
          });
          pollCache = null;
          if (!res.ok || !res.data) return { ok: false, message: res.error || "Failed to create Capy Captain" };
          const urls = buildCapyThreadUrls(res.data.id, ctx.config, "captain");
          return {
            ok: true,
            message: `Started Capy Captain ${res.data.id}`,
            data: { threadId: res.data.id, captainId: res.data.id, url: urls.webUrl, thread: res.data },
          };
        }

        const machineSize =
          typeof args["machineSize"] === "string" && args["machineSize"].trim()
            ? args["machineSize"].trim()
            : undefined;
        const res = await capyFetch<CapyThreadRecord>(ctx.config, "/api/v1/threads", {
          method: "POST",
          body: {
            requestId,
            message,
            ...(projectId ? { projectId } : {}),
            ...(title ? { title } : {}),
            ...(machineSize ? { machineSize } : {}),
          },
        });
        pollCache = null;
        if (!res.ok || !res.data) return { ok: false, message: res.error || "Failed to create Capy thread" };
        const urls = buildCapyThreadUrls(res.data.id, ctx.config, "thread");
        return {
          ok: true,
          message: `Started Capy thread ${res.data.id}`,
          data: { threadId: res.data.id, url: urls.webUrl, thread: res.data },
        };
      },
    },
    interrupt: {
      id: "interrupt",
      description: "Interrupt a currently running Capy thread",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { threadId: { type: "string" } },
        required: ["threadId"],
      },
      async run(ctx, args) {
        const threadId = String(args["threadId"] || "").trim();
        if (!threadId) return { ok: false, message: "Missing threadId" };
        const res = await capyFetch<Record<string, unknown>>(
          ctx.config,
          `/api/v1/threads/${encodeURIComponent(threadId)}/interrupt`,
          { method: "POST" },
        );
        pollCache = null;
        if (!res.ok) return { ok: false, message: res.error || "Failed to interrupt Capy thread" };
        return { ok: true, message: `Interrupted Capy thread ${threadId}`, data: res.data };
      },
    },
    review: {
      id: "review",
      description: "Start a Capy code review on a GitHub pull request or read an existing review round",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: "GitHub owner/repo (e.g. 'org/app')" },
          prNumber: { type: "number" },
          roundRequestId: { type: "string", description: "Read status & findings of an existing review round" },
          idempotencyKey: { type: "string" },
          sourceThreadId: { type: "string" },
        },
      },
      async run(ctx, args) {
        const roundId = String(args["roundRequestId"] || "").trim();
        if (roundId) {
          const res = await capyFetch<Record<string, unknown>>(
            ctx.config,
            `/api/v1/reviews/rounds/${encodeURIComponent(roundId)}`,
          );
          if (!res.ok) return { ok: false, message: res.error || "Failed to fetch review round" };
          return { ok: true, message: `Loaded Capy review round ${roundId}`, data: res.data };
        }
        const repo = String(args["repo"] || "").trim();
        const prNumber = Number(args["prNumber"]);
        if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
          return { ok: false, message: "Provide repo + prNumber (or roundRequestId to inspect)" };
        }
        const body: Record<string, unknown> = { repo, prNumber };
        if (typeof args["idempotencyKey"] === "string" && args["idempotencyKey"].trim()) {
          body["idempotencyKey"] = args["idempotencyKey"].trim();
        }
        if (typeof args["sourceThreadId"] === "string" && args["sourceThreadId"].trim()) {
          body["sourceThreadId"] = args["sourceThreadId"].trim();
        }
        const res = await capyFetch<Record<string, unknown>>(ctx.config, "/api/v1/reviews", {
          method: "POST",
          body,
        });
        if (!res.ok) return { ok: false, message: res.error || "Failed to start Capy PR review" };
        return { ok: true, message: `Started Capy review on ${repo}#${prNumber}`, data: res.data };
      },
    },
  },

  mcpTools: [
    {
      name: "threads",
      description: "List Capy threads, Captains, projects, and docks with status, model, and credit usage",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Optional project ID or name filter" },
          limit: { type: "number", description: "Max threads (default 25, max 50)" },
        },
      },
      async run(ctx, args) {
        const limit = Math.max(1, Math.min(50, Number(args["limit"] || 25)));
        const projectId = await resolveProjectId(ctx.config, String(args["project"] || ""));
        const qs = new URLSearchParams({ limit: String(limit) });
        if (projectId) qs.set("projectId", projectId);
        const [threadsRes, captainsRes, projectsRes, docksRes] = await Promise.all([
          capyFetch<{ items?: CapyThreadRecord[]; cursor?: string | null }>(ctx.config, `/api/v1/threads?${qs.toString()}`),
          capyFetch<{ items?: CapyThreadRecord[] }>(ctx.config, "/api/v1/captains?limit=20"),
          capyFetch<{ items?: CapyProjectRecord[] }>(ctx.config, "/api/v1/projects"),
          capyFetch<{ items?: Record<string, unknown>[] }>(ctx.config, "/api/v1/docks"),
        ]);
        if (!threadsRes.ok) return { ok: false, error: threadsRes.error };
        return {
          ok: true,
          threads: threadsRes.data?.items ?? [],
          captains: captainsRes.ok ? captainsRes.data?.items ?? [] : [],
          projects: projectsRes.ok ? projectsRes.data?.items ?? [] : [],
          docks: docksRes.ok ? docksRes.data?.items ?? [] : [],
        };
      },
    },
    {
      name: "transcript",
      description: "Read message transcript from a Capy thread or subagent (supports after/before cursors)",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "Capy thread ID (e.g. jam_01...)" },
          subagentId: { type: "string", description: "Optional Capy subagent ID to read instead" },
          after: { type: "string", description: "Forward cursor" },
          before: { type: "string", description: "Backward cursor" },
          limit: { type: "number", description: "Max messages (default 30)" },
        },
      },
      async run(ctx, args) {
        const subagentId = String(args["subagentId"] || "").trim();
        const threadId = String(args["threadId"] || "").trim();
        if (!subagentId && !threadId) return { ok: false, error: "Provide threadId or subagentId" };
        const qs = new URLSearchParams({ limit: String(Math.max(1, Math.min(100, Number(args["limit"] || 30)))) });
        if (typeof args["after"] === "string" && args["after"].trim()) qs.set("after", args["after"].trim());
        if (typeof args["before"] === "string" && args["before"].trim()) qs.set("before", args["before"].trim());
        const path = subagentId
          ? `/api/v1/subagents/${encodeURIComponent(subagentId)}/messages?${qs.toString()}`
          : `/api/v1/threads/${encodeURIComponent(threadId)}/messages?${qs.toString()}`;
        const res = await capyFetch<Record<string, unknown>>(ctx.config, path);
        if (!res.ok) return { ok: false, error: res.error };
        return { ok: true, ...res.data };
      },
    },
    {
      name: "usage",
      description: "Read Capy organization credit balance and spend/token report",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          from: { type: "string", description: "ISO-8601 start timestamp (default: 7 days ago)" },
          to: { type: "string", description: "ISO-8601 end timestamp (default: now)" },
        },
      },
      async run(ctx, args) {
        const now = Date.now();
        const from =
          typeof args["from"] === "string" && args["from"].trim()
            ? args["from"].trim()
            : new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
        const to =
          typeof args["to"] === "string" && args["to"].trim()
            ? args["to"].trim()
            : new Date(now).toISOString();
        const [balanceRes, reportRes] = await Promise.all([
          capyFetch<Record<string, unknown>>(ctx.config, "/api/v1/usage/balance"),
          capyFetch<Record<string, unknown>>(
            ctx.config,
            `/api/v1/usage?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
          ),
        ]);
        if (!balanceRes.ok && !reportRes.ok) {
          return { ok: false, error: balanceRes.error || reportRes.error };
        }
        return {
          ok: true,
          balance: balanceRes.ok ? balanceRes.data : null,
          report: reportRes.ok ? reportRes.data : null,
        };
      },
    },
    {
      name: "spawn",
      description: "Start a new Capy coding thread (or Captain) in a project with idempotent requestId",
      readOnly: false,
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Capy project ID or name" },
          title: { type: "string" },
          message: { type: "string", description: "Initial prompt or Captain brief" },
          requestId: { type: "string", description: "Optional idempotency key" },
          captain: { type: "boolean", description: "Create a long-lived Captain instead of a thread" },
          machineSize: { type: "string", enum: ["small", "medium", "large", "ultra", "hyper", "bigguy"] },
        },
        required: ["message"],
      },
      async run(ctx, args) {
        return capyPlugin.actions!["start"]!.run(ctx, args);
      },
    },
    {
      name: "send",
      description: "Send a follow-up message to an existing Capy thread (delivery: steer, queue, or interrupt)",
      readOnly: false,
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string" },
          text: { type: "string" },
          delivery: { type: "string", enum: ["steer", "queue", "interrupt"] },
        },
        required: ["threadId", "text"],
      },
      async run(ctx, args) {
        return capyPlugin.actions!["send"]!.run(ctx, args);
      },
    },
    {
      name: "interrupt",
      description: "Interrupt a currently running Capy thread",
      readOnly: false,
      inputSchema: {
        type: "object",
        properties: { threadId: { type: "string" } },
        required: ["threadId"],
      },
      async run(ctx, args) {
        return capyPlugin.actions!["interrupt"]!.run(ctx, args);
      },
    },
    {
      name: "review_pr",
      description: "Start a Capy pull request code review (repo + prNumber) or inspect a review round (roundRequestId)",
      readOnly: false,
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", description: "GitHub owner/repo" },
          prNumber: { type: "number" },
          roundRequestId: { type: "string", description: "Read an existing review round's status and findings" },
          idempotencyKey: { type: "string" },
          sourceThreadId: { type: "string" },
        },
      },
      async run(ctx, args) {
        return capyPlugin.actions!["review"]!.run(ctx, args);
      },
    },
  ],
});
