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
  records?: number;
  recordCount?: number;
  sessions?: number;
  sessionCount?: number;
}

interface ScanFileEntry {
  p?: string;
  r?: Array<unknown[]>;
}

interface ModelRateEntry {
  input_cost_per_token?: number;
  cache_read_input_token_cost?: number;
  cache_creation_input_token_cost?: number;
  output_cost_per_token?: number;
}

interface ScanBackfillCache {
  fingerprint: string;
  buckets: T3Bucket[];
  latestMtimeMs: number;
}

let cachedScanBackfill: ScanBackfillCache | null = null;

/** Format a Unix ms timestamp as YYYY-MM-DD in the given IANA timezone (defaulting to local machine timezone). */
export function formatLocalDay(ms: number, timeZone?: string): string {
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

function lookupModelRate(rates: Record<string, ModelRateEntry>, provider: string, model: string): ModelRateEntry | null {
  if (!model) return null;
  if (rates[model]) return rates[model]!;
  const p = provider.toLowerCase();
  const prefixes =
    p.includes("claude")
      ? ["anthropic/"]
      : p.includes("codex") || p.includes("openai")
        ? ["openai/"]
        : p.includes("gemini") || p.includes("antigravity")
          ? ["gemini/", "vertex_ai/"]
          : p.includes("grok")
            ? ["xai/"]
            : [];
  for (const pref of prefixes) {
    if (rates[`${pref}${model}`]) return rates[`${pref}${model}`]!;
  }
  return null;
}

export function priceBucketTokens(
  rates: Record<string, ModelRateEntry>,
  provider: string,
  model: string,
  input: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
): number {
  const rate = lookupModelRate(rates, provider, model);
  if (!rate) return 0;
  const inCost = input * (rate.input_cost_per_token ?? 0);
  const crCost = cacheRead * (rate.cache_read_input_token_cost ?? (rate.input_cost_per_token ?? 0) * 0.1);
  const cwCost = cacheWrite * (rate.cache_creation_input_token_cost ?? (rate.input_cost_per_token ?? 0) * 1.25);
  const outCost = output * (rate.output_cost_per_token ?? 0);
  const total = inCost + crCost + cwCost + outCost;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

function readT3ScanBackfillBuckets(
  userdataDir: string,
  timeZone: string,
  nowMs: number,
): { buckets: T3Bucket[]; latestMtimeMs: number } {
  const scanFile = join(userdataDir, "usage-scan-cache-v21.json");
  if (!existsSync(scanFile)) return { buckets: [], latestMtimeMs: 0 };
  const changesFile = `${scanFile}.changes`;
  const ratesFile = join(userdataDir, "usage-model-rates.json");

  try {
    const scanSt = statSync(scanFile);
    const changesSt = existsSync(changesFile) ? statSync(changesFile) : null;
    const ratesSt = existsSync(ratesFile) ? statSync(ratesFile) : null;
    const latestMtimeMs = Math.max(scanSt.mtimeMs, changesSt?.mtimeMs ?? 0);
    const todayKey = formatLocalDay(nowMs, timeZone);
    const fp = `${scanSt.size}:${scanSt.mtimeMs}|${changesSt?.size ?? 0}:${changesSt?.mtimeMs ?? 0}|${ratesSt?.size ?? 0}:${ratesSt?.mtimeMs ?? 0}|${timeZone}|${todayKey}`;
    if (cachedScanBackfill && cachedScanBackfill.fingerprint === fp) {
      return { buckets: cachedScanBackfill.buckets, latestMtimeMs: cachedScanBackfill.latestMtimeMs };
    }

    const scan = JSON.parse(readFileSync(scanFile, "utf8")) as {
      files?: Record<string, ScanFileEntry | null>;
      models?: Record<string, string>;
    };
    const files: Record<string, ScanFileEntry | null> = { ...(scan.files ?? {}) };
    const models: Record<string, string> = { ...(scan.models ?? {}) };

    if (changesSt) {
      const lines = readFileSync(changesFile, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const delta = JSON.parse(trimmed) as {
            files?: Record<string, ScanFileEntry | null>;
            models?: Record<string, string>;
          };
          if (delta.models) Object.assign(models, delta.models);
          if (delta.files) {
            for (const [k, v] of Object.entries(delta.files)) {
              if (v === null) delete files[k];
              else files[k] = v;
            }
          }
        } catch {
          // ignore partial trailing line
        }
      }
    }

    let rates: Record<string, ModelRateEntry> = {};
    if (ratesSt) {
      try {
        const parsedRates = JSON.parse(readFileSync(ratesFile, "utf8")) as {
          document?: Record<string, ModelRateEntry>;
        };
        if (parsedRates.document && typeof parsedRates.document === "object") {
          rates = parsedRates.document;
        }
      } catch {
        // ignore rates parse error
      }
    }

    // Only aggregate the last 92 days so startup scan stays fast
    const cutoffMs = nowMs - 92 * 86400_000;
    const seenKeys = new Set<string>();
    const agg = new Map<
      string,
      {
        day: string;
        provider: string;
        model: string;
        uncached: number;
        cached: number;
        cacheWrite: number;
        output: number;
        records: number;
        sessions: Set<string>;
      }
    >();

    for (const [filePath, entry] of Object.entries(files)) {
      if (!entry || !Array.isArray(entry.r) || !entry.p) continue;
      const provider = String(entry.p);
      for (const r of entry.r) {
        if (!Array.isArray(r) || r.length < 7) continue;
        const ts = Number(r[0] ?? 0);
        if (!Number.isFinite(ts) || ts < cutoffMs) continue;
        const dedupeRaw = r[8];
        if (typeof dedupeRaw === "string" && dedupeRaw) {
          const dedupeKey = `${provider}:${dedupeRaw}`;
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
        }
        const model = models[String(r[1] ?? "")] || "unknown";
        const day = formatLocalDay(ts, timeZone);
        const key = `${day}|${provider}|${model}`;
        let acc = agg.get(key);
        if (!acc) {
          acc = {
            day,
            provider,
            model,
            uncached: 0,
            cached: 0,
            cacheWrite: 0,
            output: 0,
            records: 0,
            sessions: new Set<string>(),
          };
          agg.set(key, acc);
        }
        acc.uncached += Number(r[3] ?? 0);
        acc.cached += Number(r[4] ?? 0);
        acc.cacheWrite += Number(r[5] ?? 0);
        acc.output += Number(r[6] ?? 0);
        acc.records += 1;
        acc.sessions.add(r[2] !== undefined && r[2] !== null ? String(r[2]) : filePath);
      }
    }

    const buckets: T3Bucket[] = [];
    for (const acc of agg.values()) {
      const costUsd = priceBucketTokens(
        rates,
        acc.provider,
        acc.model,
        acc.uncached,
        acc.cached,
        acc.cacheWrite,
        acc.output,
      );
      buckets.push({
        day: acc.day,
        provider: acc.provider,
        model: acc.model,
        totals: {
          uncachedInputTokens: acc.uncached,
          cachedInputTokens: acc.cached,
          cacheCreationTokens: acc.cacheWrite,
          outputTokens: acc.output,
        },
        costUsd,
        costSource: costUsd > 0 ? "modelPriced" : "unpriced",
        records: acc.records,
        sessions: acc.sessions.size || 1,
      });
    }

    cachedScanBackfill = { fingerprint: fp, buckets, latestMtimeMs };
    return { buckets, latestMtimeMs };
  } catch {
    return { buckets: [], latestMtimeMs: 0 };
  }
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

function readT3SummaryBuckets(nowMs: number): {
  buckets: T3Bucket[];
  timeZone: string;
  source: UsageSourceStatus;
} {
  const home = process.env["T3CODE_HOME"] || join(homedir(), ".t3");
  const userdataDir = join(home, "userdata");
  const file = join(userdataDir, "usage-summary-cache-v1.json");
  let timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const byKey = new Map<string, { readAtMs: number; bucket: T3Bucket }>();
  const summaryCoveredDays = new Set<string>();
  let latestReadAtMs = 0;
  let hasSummaryFile = existsSync(file);

  if (hasSummaryFile) {
    try {
      const st = statSync(file);
      latestReadAtMs = st.mtimeMs;
      const data = JSON.parse(readFileSync(file, "utf8")) as {
        entries?: Array<{
          summary?: {
            readAt?: string;
            timeZone?: string;
            sinceDay?: string;
            untilDay?: string;
            buckets?: T3Bucket[];
          };
        }>;
      };
      const entries = Array.isArray(data.entries) ? data.entries : [];
      for (const entry of entries) {
        const s = entry.summary;
        if (!s) continue;
        if (s.timeZone) timeZone = s.timeZone;
        const parsedAt = s.readAt ? Date.parse(s.readAt) : st.mtimeMs;
        const readAtMs = Number.isFinite(parsedAt) ? parsedAt : st.mtimeMs;
        if (readAtMs > latestReadAtMs) latestReadAtMs = readAtMs;

        // Track every calendar day covered by this T3 summary range so backfill only fills uncovered older days
        if (s.sinceDay && s.untilDay) {
          const start = Date.parse(`${s.sinceDay}T12:00:00Z`);
          const end = Date.parse(`${s.untilDay}T12:00:00Z`);
          if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 120 * 86400_000) {
            for (let t = start; t <= end; t += 86400_000) {
              summaryCoveredDays.add(new Date(t).toISOString().slice(0, 10));
            }
          }
        }

        if (!Array.isArray(s.buckets)) continue;
        for (const b of s.buckets) {
          if (!b.day) continue;
          summaryCoveredDays.add(b.day);
          const k = `${b.day}|${(b.provider || "").toLowerCase()}|${b.model || ""}`;
          const prev = byKey.get(k);
          if (!prev || readAtMs >= prev.readAtMs) {
            byKey.set(k, { readAtMs, bucket: b });
          }
        }
      }
    } catch (err) {
      return {
        buckets: [],
        timeZone,
        source: {
          id: "t3-summary",
          label: "T3 transcripts",
          status: "error",
          detail: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  // Backfill older days (for 30d/90d) and refresh today if scan-cache .changes is newer than summary-cache
  const scan = readT3ScanBackfillBuckets(userdataDir, timeZone, nowMs);
  const todayLocal = formatLocalDay(nowMs, timeZone);
  const scanFresherThanSummary = scan.latestMtimeMs > latestReadAtMs + 5_000;
  let backfilledCount = 0;

  for (const sb of scan.buckets) {
    if (!sb.day) continue;
    const isCovered = summaryCoveredDays.has(sb.day);
    const shouldRefreshToday = sb.day === todayLocal && scanFresherThanSummary;
    if (isCovered && !shouldRefreshToday) continue;
    const k = `${sb.day}|${(sb.provider || "").toLowerCase()}|${sb.model || ""}`;
    if (!byKey.has(k) || shouldRefreshToday) {
      byKey.set(k, { readAtMs: scan.latestMtimeMs, bucket: sb });
      backfilledCount += 1;
    }
  }

  const merged = [...byKey.values()].map((v) => v.bucket);
  if (!hasSummaryFile && merged.length === 0) {
    return {
      buckets: [],
      timeZone,
      source: { id: "t3-summary", label: "T3 transcripts", status: "missing", detail: "No T3 usage cache found" },
    };
  }

  return {
    buckets: merged,
    timeZone,
    source: {
      id: "t3-summary",
      label: "T3 transcripts",
      status: "ok",
      updatedAt: Math.max(latestReadAtMs, scan.latestMtimeMs) || nowMs,
      detail:
        backfilledCount > 0
          ? `${merged.length} daily buckets (+${backfilledCount} scan-cache)`
          : `${merged.length} daily buckets`,
    },
  };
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

export function buildWindow(
  key: UsageWindowKey,
  buckets: T3Bucket[],
  quotas: Map<string, PlanQuota>,
  nowMs: number,
  timeZone?: string,
): UsageWindowSummary {
  const days = WINDOW_DAYS[key];
  const dayKeys: string[] = [];
  const seenDays = new Set<string>();
  for (let i = days - 1; i >= 0; i--) {
    const dk = formatLocalDay(nowMs - i * 86400_000, timeZone);
    if (!seenDays.has(dk)) {
      seenDays.add(dk);
      dayKeys.push(dk);
    }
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
    const sess = Number(b.sessions ?? b.sessionCount ?? b.records ?? b.recordCount ?? 1);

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
    const t3 = readT3SummaryBuckets(now);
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
      "24h": buildWindow("24h", t3.buckets, quotas, now, t3.timeZone),
      "7d": buildWindow("7d", t3.buckets, quotas, now, t3.timeZone),
      "30d": buildWindow("30d", t3.buckets, quotas, now, t3.timeZone),
      "90d": buildWindow("90d", t3.buckets, quotas, now, t3.timeZone),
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
