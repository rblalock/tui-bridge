import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  definePlugin,
  type ProviderUsageRow,
  type UsageSnapshot,
  type UsageSourceStatus,
  type UsageWindowKey,
  type UsageWindowSummary,
} from "@tui-bridge/sdk";

interface T3Bucket {
  day?: string;
  provider?: string;
  model?: string;
  totals?: {
    uncachedInputTokens?: number;
    cachedInputTokens?: number;
    cacheCreationTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
  };
  costUsd?: number;
  costSource?: string;
  recordCount?: number;
  sessionCount?: number;
}

interface PlanQuota {
  provider: string;
  label: string;
  usedPct: number;
  resetMs?: number;
  note?: string;
  updatedAt?: number;
}

const WINDOW_DAYS: Record<UsageWindowKey, number> = {
  "24h": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

function providerDisplay(raw: string): { id: string; label: string } {
  const k = raw.toLowerCase();
  if (k.includes("claude")) return { id: "claude", label: "Claude" };
  if (k.includes("codex") || k.includes("openai")) return { id: "codex", label: "Codex" };
  if (k.includes("grok")) return { id: "grok", label: "Grok CLI" };
  if (k.includes("devin")) return { id: "devin", label: "Devin CLI" };
  if (k.includes("cursor")) return { id: "cursor", label: "Cursor" };
  if (k.includes("antigravity") || k.includes("gemini")) return { id: "gemini", label: "Gemini / AGY" };
  if (k.includes("hermes")) return { id: "hermes", label: "Hermes" };
  if (k.includes("pi")) return { id: "pi", label: "Pi" };
  return { id: k || "other", label: raw || "Other" };
}

function formatResetCountdown(resetMs: number | undefined, nowMs: number): string | undefined {
  if (!resetMs || resetMs <= 0) return undefined;
  const diffSec = Math.floor((resetMs - nowMs) / 1000);
  if (diffSec <= 0) return "reset passed";
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  if (d > 0) return `resets ${d}d ${h}h`;
  if (h > 0) return `resets ${h}h ${m}m`;
  return `resets ${m}m`;
}

function readT3SummaryBuckets(): { buckets: T3Bucket[]; source: UsageSourceStatus } {
  const home = process.env["T3CODE_HOME"] || join(homedir(), ".t3");
  const file = join(home, "userdata", "usage-summary-cache-v1.json");
  if (!existsSync(file)) {
    return {
      buckets: [],
      source: { id: "t3-summary", label: "T3 transcripts", status: "missing", detail: "No T3 usage cache found" },
    };
  }
  try {
    const st = statSync(file);
    const data = JSON.parse(readFileSync(file, "utf8")) as {
      entries?: Array<{ summary?: { readAt?: string; buckets?: T3Bucket[] } }>;
    };
    const entries = Array.isArray(data.entries) ? data.entries : [];
    // Pick the entry with the most buckets (typically the 90-day daily view)
    let best: T3Bucket[] = [];
    let readAtMs = st.mtimeMs;
    for (const entry of entries) {
      const b = entry.summary?.buckets;
      if (Array.isArray(b) && b.length >= best.length) {
        best = b;
        if (entry.summary?.readAt) {
          const parsed = Date.parse(entry.summary.readAt);
          if (Number.isFinite(parsed)) readAtMs = parsed;
        }
      }
    }
    return {
      buckets: best,
      source: {
        id: "t3-summary",
        label: "T3 transcripts",
        status: "ok",
        updatedAt: readAtMs,
        detail: `${best.length} daily buckets`,
      },
    };
  } catch (err) {
    return {
      buckets: [],
      source: {
        id: "t3-summary",
        label: "T3 transcripts",
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

async function readClaudeQuota(cacheDir: string, nowMs: number): Promise<{ quota: PlanQuota | null; source: UsageSourceStatus }> {
  const credPath = join(homedir(), ".claude", ".credentials.json");
  if (!existsSync(credPath)) {
    return {
      quota: null,
      source: { id: "claude-limits", label: "Claude limits", status: "missing", detail: "No local Claude login" },
    };
  }

  const cacheFile = join(cacheDir, "claude-quota.json");
  try {
    if (existsSync(cacheFile)) {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as {
        retryAt?: number;
        updatedAt?: number;
        quota?: PlanQuota;
      };
      if (cached.retryAt && nowMs < cached.retryAt && cached.quota) {
        return {
          quota: cached.quota,
          source: { id: "claude-limits", label: "Claude limits", status: "ok", updatedAt: cached.updatedAt },
        };
      }
    }
  } catch {
    // ignore corrupt cache
  }

  try {
    const raw = JSON.parse(readFileSync(credPath, "utf8")) as {
      claudeAiOauth?: { accessToken?: string; expiresAt?: number };
    };
    const oauth = raw.claudeAiOauth;
    if (!oauth?.accessToken) {
      return {
        quota: null,
        source: { id: "claude-limits", label: "Claude limits", status: "missing", detail: "No OAuth token" },
      };
    }
    if (oauth.expiresAt && oauth.expiresAt <= nowMs) {
      return {
        quota: null,
        source: { id: "claude-limits", label: "Claude limits", status: "stale", detail: "Claude login expired" },
      };
    }

    const resp = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${oauth.accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "tui-bridge/0.1",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = (await resp.json()) as {
      seven_day?: { utilization?: number; resets_at?: string };
      five_hour?: { utilization?: number; resets_at?: string };
    };
    const weekly = data.seven_day;
    const primary = weekly ?? data.five_hour;
    if (!primary || typeof primary.utilization !== "number") {
      return {
        quota: null,
        source: { id: "claude-limits", label: "Claude limits", status: "ok", updatedAt: nowMs },
      };
    }
    const quota: PlanQuota = {
      provider: "claude",
      label: weekly ? "Weekly" : "5h window",
      usedPct: Math.round(primary.utilization),
      resetMs: primary.resets_at ? Date.parse(primary.resets_at) : undefined,
      updatedAt: nowMs,
    };
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        cacheFile,
        JSON.stringify({ retryAt: nowMs + 5 * 60_000, updatedAt: nowMs, quota }),
        { mode: 0o600 },
      );
    } catch {
      // ignore
    }
    return {
      quota,
      source: { id: "claude-limits", label: "Claude limits", status: "ok", updatedAt: nowMs },
    };
  } catch (err) {
    // Fallback to cached reading if < 24h old
    try {
      if (existsSync(cacheFile)) {
        const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as {
          updatedAt?: number;
          quota?: PlanQuota;
        };
        if (cached.quota && cached.updatedAt && nowMs - cached.updatedAt < 24 * 3600_000) {
          return {
            quota: cached.quota,
            source: {
              id: "claude-limits",
              label: "Claude limits",
              status: "stale",
              updatedAt: cached.updatedAt,
              detail: err instanceof Error ? err.message : "Cached",
            },
          };
        }
      }
    } catch {
      // ignore
    }
    return {
      quota: null,
      source: {
        id: "claude-limits",
        label: "Claude limits",
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function readCodexQuota(nowMs: number): { quota: PlanQuota | null; source: UsageSourceStatus } {
  const root = join(process.env["CODEX_HOME"] || join(homedir(), ".codex"), "sessions");
  if (!existsSync(root)) {
    return {
      quota: null,
      source: { id: "codex-limits", label: "Codex limits", status: "missing" },
    };
  }
  const files: Array<{ path: string; mtimeMs: number }> = [];
  for (let offset = 0; offset < 4; offset++) {
    const d = new Date(nowMs - offset * 86400_000);
    const dir = join(
      root,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    );
    if (!existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        const full = join(dir, f);
        files.push({ path: full, mtimeMs: statSync(full).mtimeMs });
      }
    } catch {
      // ignore
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of files.slice(0, 8)) {
    try {
      const buf = readFileSync(file.path);
      const tail = buf.length > 400_000 ? buf.subarray(buf.length - 400_000) : buf;
      const lines = tail.toString("utf8").split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (!line.includes('"rate_limits"')) continue;
        const obj = JSON.parse(line) as {
          timestamp?: string;
          payload?: {
            rate_limits?: {
              secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
              primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
            };
          };
        };
        const limits = obj.payload?.rate_limits;
        const pick = limits?.secondary ?? limits?.primary;
        if (pick && typeof pick.used_percent === "number") {
          const at = obj.timestamp ? Date.parse(obj.timestamp) : file.mtimeMs;
          const mins = pick.window_minutes ?? 0;
          const label = mins >= 1440 ? "Weekly" : mins ? `${Math.round(mins / 60)}h limit` : "Limit";
          return {
            quota: {
              provider: "codex",
              label,
              usedPct: Math.round(pick.used_percent),
              resetMs: pick.resets_at ? pick.resets_at * 1000 : undefined,
              updatedAt: at,
            },
            source: { id: "codex-limits", label: "Codex limits", status: "ok", updatedAt: at },
          };
        }
      }
    } catch {
      // ignore
    }
  }
  return {
    quota: null,
    source: { id: "codex-limits", label: "Codex limits", status: "missing", detail: "No recent limit snapshot" },
  };
}

function readDevinPlanQuota(): { quota: PlanQuota | null; source: UsageSourceStatus } {
  const xdg = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  const dbFile =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Devin", "User", "globalStorage", "state.vscdb")
      : join(xdg, "Devin", "User", "globalStorage", "state.vscdb");
  if (!existsSync(dbFile)) {
    return {
      quota: null,
      source: { id: "devin-plan", label: "Devin plan", status: "missing" },
    };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const rows = db
      .prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%plan%' OR key LIKE '%quota%' LIMIT 20")
      .all() as Array<{ key?: string; value?: string }>;
    for (const row of rows) {
      if (!row.value) continue;
      try {
        const parsed = JSON.parse(row.value) as Record<string, unknown>;
        const q = (parsed["quota"] as Record<string, unknown> | undefined) ?? parsed;
        const rem =
          typeof q["weeklyRemainingPct"] === "number"
            ? q["weeklyRemainingPct"]
            : typeof q["remainingPercent"] === "number"
              ? q["remainingPercent"]
              : null;
        if (rem !== null) {
          return {
            quota: {
              provider: "devin",
              label: "Max · weekly",
              usedPct: Math.max(0, Math.min(100, Math.round(100 - rem))),
              note: "Desktop cache",
            },
            source: { id: "devin-plan", label: "Devin plan", status: "ok", detail: "Desktop cache" },
          };
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  } finally {
    db?.close();
  }
  return {
    quota: null,
    source: { id: "devin-plan", label: "Devin plan", status: "missing" },
  };
}

function buildWindow(
  key: UsageWindowKey,
  buckets: T3Bucket[],
  quotas: Map<string, PlanQuota>,
  nowMs: number,
): UsageWindowSummary {
  const days = WINDOW_DAYS[key];
  const dayKeys: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(nowMs - i * 86400_000);
    dayKeys.push(d.toISOString().slice(0, 10));
  }
  const daySet = new Set(dayKeys);
  const dailyMap = new Map<string, number>();
  for (const dk of dayKeys) dailyMap.set(dk, 0);

  const byProvider = new Map<
    string,
    {
      label: string;
      tokens: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      sessions: number;
      estCost: number;
      reportedCost: number;
      models: Map<string, { tokens: number; cost: number }>;
    }
  >();

  let totalTokens = 0;
  let totalSessions = 0;
  let estCostTotal = 0;
  let reportedCostTotal = 0;

  for (const b of buckets) {
    if (!b.day || !daySet.has(b.day)) continue;
    const t = b.totals ?? {};
    const input = Number(t.uncachedInputTokens ?? 0);
    const cacheRead = Number(t.cachedInputTokens ?? 0);
    const cacheWrite = Number(t.cacheCreationTokens ?? 0);
    const output = Number(t.outputTokens ?? 0);
    const tokens = input + cacheRead + cacheWrite + output;
    if (tokens <= 0) continue;

    const pInfo = providerDisplay(String(b.provider || "other"));
    const cost = typeof b.costUsd === "number" && Number.isFinite(b.costUsd) ? b.costUsd : 0;
    const isReported = b.costSource === "reported" || b.costSource === "providerReported";
    const sess = Number(b.sessionCount ?? b.recordCount ?? 1);

    totalTokens += tokens;
    totalSessions += sess;
    if (isReported) reportedCostTotal += cost;
    else estCostTotal += cost;

    dailyMap.set(b.day, (dailyMap.get(b.day) ?? 0) + tokens);

    let entry = byProvider.get(pInfo.id);
    if (!entry) {
      entry = {
        label: pInfo.label,
        tokens: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        sessions: 0,
        estCost: 0,
        reportedCost: 0,
        models: new Map(),
      };
      byProvider.set(pInfo.id, entry);
    }
    entry.tokens += tokens;
    entry.input += input;
    entry.output += output;
    entry.cacheRead += cacheRead;
    entry.cacheWrite += cacheWrite;
    entry.sessions += sess;
    if (isReported) entry.reportedCost += cost;
    else entry.estCost += cost;

    if (b.model) {
      const m = entry.models.get(b.model) ?? { tokens: 0, cost: 0 };
      m.tokens += tokens;
      m.cost += cost;
      entry.models.set(b.model, m);
    }
  }

  // Include providers that have a plan quota even with zero local transcript history in this window
  for (const [pid, quota] of quotas) {
    if (!byProvider.has(pid)) {
      const pInfo = providerDisplay(pid);
      byProvider.set(pid, {
        label: pInfo.label,
        tokens: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        sessions: 0,
        estCost: 0,
        reportedCost: 0,
        models: new Map(),
      });
    }
  }

  const providers: ProviderUsageRow[] = [];
  for (const [pid, e] of byProvider) {
    const q = quotas.get(pid);
    providers.push({
      id: pid,
      label: e.label,
      tokens: e.tokens,
      inputTokens: e.input,
      outputTokens: e.output,
      cacheReadTokens: e.cacheRead,
      cacheWriteTokens: e.cacheWrite,
      sessions: e.sessions,
      estimatedCostUsd: e.estCost > 0 ? e.estCost : null,
      reportedCostUsd: e.reportedCost > 0 ? e.reportedCost : null,
      quotaUsedPct: q ? q.usedPct : null,
      quotaLabel: q ? q.label : undefined,
      resetLabel: q ? formatResetCountdown(q.resetMs, nowMs) : undefined,
      note: e.tokens === 0 && q ? "Account limits · no local history" : q?.note,
      sourceScope: e.tokens > 0 ? "local" : "account",
      models: [...e.models.entries()]
        .sort((a, b) => b[1].tokens - a[1].tokens)
        .slice(0, 4)
        .map(([model, v]) => ({ model, tokens: v.tokens, costUsd: v.cost > 0 ? v.cost : null })),
    });
  }

  providers.sort((a, b) => b.tokens - a.tokens || (b.quotaUsedPct ?? -1) - (a.quotaUsedPct ?? -1));

  return {
    key,
    totalTokens,
    sessions: totalSessions,
    estimatedCostUsd: estCostTotal,
    reportedCostUsd: reportedCostTotal,
    dailyTokens: dayKeys.map((dk) => dailyMap.get(dk) ?? 0),
    dailyLabels: dayKeys,
    providers,
  };
}

export const usageAggregatorPlugin = definePlugin({
  id: "usage-aggregator",
  name: "AI Usage & Quotas",
  version: "0.1.0",
  description: "Multi-provider token, cost, and subscription quota tracking across Claude, Codex, Gemini, Devin, and T3",
  kind: "usage-source",
  scope: "machine",
  pollIntervalMs: 60_000,

  async collect(ctx) {
    const now = ctx.nowMs();
    const t3 = readT3SummaryBuckets();
    const [claude, codex, devin] = await Promise.all([
      readClaudeQuota(ctx.cacheDir, now),
      Promise.resolve(readCodexQuota(now)),
      Promise.resolve(readDevinPlanQuota()),
    ]);

    const quotas = new Map<string, PlanQuota>();
    for (const q of [claude.quota, codex.quota, devin.quota]) {
      if (q) quotas.set(q.provider, q);
    }

    const windows: Record<UsageWindowKey, UsageWindowSummary> = {
      "24h": buildWindow("24h", t3.buckets, quotas, now),
      "7d": buildWindow("7d", t3.buckets, quotas, now),
      "30d": buildWindow("30d", t3.buckets, quotas, now),
      "90d": buildWindow("90d", t3.buckets, quotas, now),
    };

    const usage: UsageSnapshot = {
      generatedAt: now,
      scopeLabel: ctx.host,
      windows,
      sources: [t3.source, claude.source, codex.source, devin.source],
    };

    return { usage };
  },
});
