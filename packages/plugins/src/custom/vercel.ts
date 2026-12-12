import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  definePlugin,
  formatAge,
  formatCompactNumber,
  openExternalUrl,
  safeExec,
  type AttentionItem,
  type CustomWidget,
  type HostRow,
  type PluginCollectResult,
  type PluginContext,
  type WorldMapPoint,
} from "@tui-bridge/sdk";

interface VercelProject {
  id: string;
  name: string;
  framework?: string | null;
  updatedAt?: number;
  serverlessFunctionRegion?: string;
  webAnalytics?: { enabled?: boolean; id?: string };
  speedInsights?: { enabled?: boolean };
  link?: { type?: string; org?: string; repo?: string; productionBranch?: string };
  targets?: {
    production?: {
      id?: string;
      url?: string;
      readyState?: string;
      createdAt?: number;
      alias?: string[];
    };
  };
}

interface VercelDeployment {
  uid: string;
  name: string;
  projectId?: string;
  url?: string;
  inspectorUrl?: string;
  state?: string;
  readyState?: string;
  target?: string | null;
  created?: number;
  createdAt?: number;
  buildingAt?: number;
  ready?: number;
  regions?: string[];
  meta?: Record<string, string>;
}

interface VercelDomain {
  name: string;
  verified?: boolean;
  expiresAt?: number | null;
  renew?: boolean;
}

interface VercelUsageBreakdownItem {
  name?: string;
  title?: string;
  id?: string;
  percent?: number;
}

interface VercelUsageRequestDay {
  date?: string;
  request_hit_count?: number;
  request_miss_count?: number;
  bandwidth_outgoing_bytes?: number;
  bandwidth_incoming_bytes?: number;
  function_invocation_successful_count?: number;
  function_invocation_error_count?: number;
  function_invocation_timeout_count?: number;
  function_invocation_throttle_count?: number;
  function_execution_successful_gb_hours?: number;
  breakdown?: {
    requests?: VercelUsageBreakdownItem[];
    bandwidth?: VercelUsageBreakdownItem[];
    function_invocations?: VercelUsageBreakdownItem[];
  };
}

interface VercelUsageBuildDay {
  date?: string;
  build_completed_count?: number;
  build_failed_count?: number;
  build_build_seconds?: number;
}

export interface VercelUsageSummary {
  totalRequests: number;
  cacheHitPct: number;
  bandwidthBytes: number;
  functionCalls: number;
  functionErrors: number;
  buildsCompleted: number;
  buildsFailed: number;
  buildSeconds: number;
  dailyRequests: number[];
  axisLabels: string[];
  topProjects: Array<{
    name: string;
    requests: number;
    bandwidthBytes: number;
    functionCalls: number;
  }>;
}

export interface VercelActivityEvent {
  id?: string;
  type: string;
  created: number;
  text: string;
}

interface VercelAnalyticsSummary {
  projectName: string;
  pageviews: number;
  visitors: number;
  dailyCounts: number[];
  topCountries: Array<{ code: string; visits: number }>;
  topRoutes: Array<{ path: string; visits: number }>;
}

// Vercel PoP / build region coordinates for the Pixel World Map
const VERCEL_REGION_COORDS: Record<string, { lat: number; lon: number; label: string }> = {
  iad1: { lat: 38.9, lon: -77.4, label: "Washington, D.C." },
  sfo1: { lat: 37.6, lon: -122.4, label: "San Francisco" },
  pdx1: { lat: 45.5, lon: -122.7, label: "Portland" },
  cle1: { lat: 41.5, lon: -81.7, label: "Cleveland" },
  dfw1: { lat: 32.9, lon: -97.0, label: "Dallas" },
  yul1: { lat: 45.5, lon: -73.6, label: "Montreal" },
  gru1: { lat: -23.4, lon: -46.5, label: "São Paulo" },
  lhr1: { lat: 51.5, lon: -0.45, label: "London" },
  dub1: { lat: 53.4, lon: -6.25, label: "Dublin" },
  cdg1: { lat: 49.0, lon: 2.55, label: "Paris" },
  fra1: { lat: 50.0, lon: 8.57, label: "Frankfurt" },
  arn1: { lat: 59.6, lon: 17.9, label: "Stockholm" },
  cpt1: { lat: -33.9, lon: 18.6, label: "Cape Town" },
  dxb1: { lat: 25.2, lon: 55.3, label: "Dubai" },
  bom1: { lat: 19.1, lon: 72.9, label: "Mumbai" },
  sin1: { lat: 1.35, lon: 103.9, label: "Singapore" },
  hkg1: { lat: 22.3, lon: 114.2, label: "Hong Kong" },
  icn1: { lat: 37.5, lon: 126.9, label: "Seoul" },
  hnd1: { lat: 35.5, lon: 139.8, label: "Tokyo" },
  kix1: { lat: 34.4, lon: 135.2, label: "Osaka" },
  syd1: { lat: -33.9, lon: 151.2, label: "Sydney" },
};

const COUNTRY_COORDS: Record<string, { lat: number; lon: number }> = {
  US: { lat: 39.0, lon: -98.0 },
  CA: { lat: 56.0, lon: -106.0 },
  GB: { lat: 54.0, lon: -2.0 },
  DE: { lat: 51.0, lon: 10.0 },
  FR: { lat: 46.5, lon: 2.5 },
  NL: { lat: 52.3, lon: 5.3 },
  ES: { lat: 40.4, lon: -3.7 },
  IT: { lat: 42.8, lon: 12.6 },
  SE: { lat: 60.1, lon: 18.6 },
  BR: { lat: -14.2, lon: -51.9 },
  MX: { lat: 23.6, lon: -102.5 },
  IN: { lat: 20.6, lon: 78.9 },
  JP: { lat: 36.2, lon: 138.2 },
  KR: { lat: 36.5, lon: 127.8 },
  SG: { lat: 1.35, lon: 103.8 },
  AU: { lat: -25.3, lon: 133.8 },
  ZA: { lat: -30.5, lon: 22.9 },
};

let lastVercelCache: {
  updatedAt: number;
  teamId?: string;
  teamSlug?: string;
  projects: VercelProject[];
  deployments: VercelDeployment[];
  domains: VercelDomain[];
  analytics: VercelAnalyticsSummary | null;
  usage: VercelUsageSummary | null;
  events: VercelActivityEvent[];
} | null = null;

function cliAuthPaths(): string[] {
  const home = homedir();
  return [
    join(home, ".local", "share", "com.vercel.cli", "auth.json"),
    join(home, ".config", "com.vercel.cli", "auth.json"),
    join(home, "Library", "Application Support", "com.vercel.cli", "auth.json"),
  ];
}

function cliConfigPaths(): string[] {
  const home = homedir();
  return [
    join(home, ".local", "share", "com.vercel.cli", "config.json"),
    join(home, ".config", "com.vercel.cli", "config.json"),
    join(home, "Library", "Application Support", "com.vercel.cli", "config.json"),
  ];
}

function readVercelCliAuth(): { token: string; expiresAt?: number; fromCli: boolean } | null {
  for (const p of cliAuthPaths()) {
    if (!existsSync(p)) continue;
    try {
      const obj = JSON.parse(readFileSync(p, "utf8")) as { token?: string; expiresAt?: number };
      if (typeof obj.token === "string" && obj.token.trim()) {
        return { token: obj.token.trim(), expiresAt: obj.expiresAt, fromCli: true };
      }
    } catch {
      // ignore malformed auth file
    }
  }
  return null;
}

function readVercelCliCurrentTeam(): string {
  for (const p of cliConfigPaths()) {
    if (!existsSync(p)) continue;
    try {
      const obj = JSON.parse(readFileSync(p, "utf8")) as { currentTeam?: string };
      if (typeof obj.currentTeam === "string" && obj.currentTeam.trim()) {
        return obj.currentTeam.trim();
      }
    } catch {
      // ignore
    }
  }
  return "";
}

function resolveVercelToken(cfg: Record<string, unknown>): { token: string; fromCli: boolean; expiresAt?: number } | null {
  const explicit =
    (typeof cfg["token"] === "string" && cfg["token"].trim()) ||
    (typeof cfg["api_key"] === "string" && cfg["api_key"].trim()) ||
    process.env["VERCEL_TOKEN"]?.trim() ||
    "";
  if (explicit) return { token: explicit, fromCli: false };
  return readVercelCliAuth();
}

/** Returns true when a Vercel CLI OAuth `expiresAt` (Unix seconds or ms) is expired or within `bufferMs`. */
export function isVercelTokenExpiringSoon(
  expiresAt?: number,
  nowMs = Date.now(),
  bufferMs = 5 * 60_000,
): boolean {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  const expMs = expiresAt > 1e12 ? expiresAt : expiresAt * 1000;
  return nowMs + bufferMs >= expMs;
}

/** Finds the `vercel` CLI binary even under minimal systemd/launchd PATH environments. */
export function resolveVercelCliBinary(home = homedir()): string {
  const candidates = [
    join(home, ".local", "share", "pnpm", "vercel"),
    join(home, ".local", "bin", "vercel"),
    join(home, ".local", "share", "mise", "shims", "vercel"),
    "/opt/homebrew/bin/vercel",
    "/usr/local/bin/vercel",
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return "vercel";
}

let refreshInFlight: Promise<string | null> | null = null;

async function refreshVercelCliToken(): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const home = homedir();
    const bin = resolveVercelCliBinary(home);
    const extraPath = [
      dirname(process.execPath),
      join(home, ".local", "share", "pnpm"),
      join(home, ".local", "bin"),
      join(home, ".local", "share", "mise", "shims"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      process.env["PATH"] || "",
    ]
      .filter(Boolean)
      .join(":");
    // Vercel CLI silently refreshes OAuth tokens in auth.json on `vercel whoami`
    await safeExec(bin, ["whoami"], {
      timeoutMs: 8000,
      env: { ...process.env, PATH: extraPath, CI: "1", NO_UPDATE_NOTIFIER: "1" },
    });
    return readVercelCliAuth()?.token ?? null;
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function vercelGet<T>(
  path: string,
  auth: { token: string; fromCli: boolean },
  teamId?: string,
  timeoutMs = 7000,
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  const sep = path.includes("?") ? "&" : "?";
  const url = `https://api.vercel.com${path}${teamId ? `${sep}teamId=${encodeURIComponent(teamId)}` : ""}`;

  const attempt = async (tok: string) => {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${tok}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // ignore non-JSON
    }
    return { resp, json, text };
  };

  let res = await attempt(auth.token);
  if ((res.resp.status === 401 || res.resp.status === 403) && auth.fromCli) {
    const refreshed = await refreshVercelCliToken();
    if (refreshed && refreshed !== auth.token) {
      auth.token = refreshed;
      res = await attempt(refreshed);
    }
  }

  if (!res.resp.ok) {
    const errMsg =
      (res.json && typeof res.json === "object" && "error" in res.json
        ? String(((res.json as Record<string, unknown>)["error"] as Record<string, unknown> | undefined)?.["message"] ?? "")
        : "") || `Vercel HTTP ${res.resp.status}`;
    return { ok: false, status: res.resp.status, data: null, error: errMsg };
  }
  return { ok: true, status: res.resp.status, data: res.json as T };
}

function formatDurationSec(ms: number | null): string {
  if (ms === null || ms < 0 || !Number.isFinite(ms)) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s > 0 ? `${s}s` : ""}`;
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 10e9 ? 1 : 2)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} KB`;
  return `${Math.round(bytes)} B`;
}

function formatBuildTotal(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0m";
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h${m > 0 ? `${m}m` : ""}`;
}

export function summarizeVercelUsage(
  reqDays: readonly VercelUsageRequestDay[],
  buildDays: readonly VercelUsageBuildDay[],
): VercelUsageSummary | null {
  if (reqDays.length === 0 && buildDays.length === 0) return null;

  let totalHits = 0;
  let totalMisses = 0;
  let bandwidthBytes = 0;
  let functionCalls = 0;
  let functionErrors = 0;
  const dailyRequests: number[] = [];
  const dayLabels: string[] = [];

  const byProject = new Map<string, { requests: number; bandwidthBytes: number; functionCalls: number }>();
  const addProj = (name: string) => {
    let cur = byProject.get(name);
    if (!cur) {
      cur = { requests: 0, bandwidthBytes: 0, functionCalls: 0 };
      byProject.set(name, cur);
    }
    return cur;
  };

  for (const d of reqDays) {
    const hits = Number(d.request_hit_count ?? 0) || 0;
    const misses = Number(d.request_miss_count ?? 0) || 0;
    const dayReqs = hits + misses;
    const dayBw = Number(d.bandwidth_outgoing_bytes ?? 0) || 0;
    const dayFnOk = Number(d.function_invocation_successful_count ?? 0) || 0;
    const dayFnErr =
      (Number(d.function_invocation_error_count ?? 0) || 0) +
      (Number(d.function_invocation_timeout_count ?? 0) || 0) +
      (Number(d.function_invocation_throttle_count ?? 0) || 0);
    const dayFn = dayFnOk + dayFnErr;

    totalHits += hits;
    totalMisses += misses;
    bandwidthBytes += dayBw;
    functionCalls += dayFn;
    functionErrors += dayFnErr;
    dailyRequests.push(dayReqs);
    dayLabels.push(typeof d.date === "string" && d.date.length >= 10 ? d.date.slice(5, 10) : "");

    for (const b of d.breakdown?.requests ?? []) {
      const name = b.name || b.title;
      const pct = Number(b.percent ?? 0);
      if (name && pct > 0) addProj(name).requests += (dayReqs * pct) / 100;
    }
    for (const b of d.breakdown?.bandwidth ?? []) {
      const name = b.name || b.title;
      const pct = Number(b.percent ?? 0);
      if (name && pct > 0) addProj(name).bandwidthBytes += (dayBw * pct) / 100;
    }
    for (const b of d.breakdown?.function_invocations ?? []) {
      const name = b.name || b.title;
      const pct = Number(b.percent ?? 0);
      if (name && pct > 0) addProj(name).functionCalls += (dayFn * pct) / 100;
    }
  }

  let buildsCompleted = 0;
  let buildsFailed = 0;
  let buildSeconds = 0;
  for (const b of buildDays) {
    buildsCompleted += Number(b.build_completed_count ?? 0) || 0;
    buildsFailed += Number(b.build_failed_count ?? 0) || 0;
    buildSeconds += Number(b.build_build_seconds ?? 0) || 0;
  }

  const totalRequests = totalHits + totalMisses;
  const cacheHitPct = totalRequests > 0 ? Math.round((totalHits / totalRequests) * 100) : 0;

  const topProjects = [...byProject.entries()]
    .map(([name, s]) => ({
      name,
      requests: Math.round(s.requests),
      bandwidthBytes: Math.round(s.bandwidthBytes),
      functionCalls: Math.round(s.functionCalls),
    }))
    .sort((a, b) => b.requests - a.requests || b.bandwidthBytes - a.bandwidthBytes);

  const axisLabels =
    dayLabels.length >= 4
      ? [dayLabels[0] || "7d", "", dayLabels[Math.floor(dayLabels.length / 2)] || "3d", "today"]
      : ["7d", "", "", "today"];

  return {
    totalRequests,
    cacheHitPct,
    bandwidthBytes,
    functionCalls,
    functionErrors,
    buildsCompleted,
    buildsFailed,
    buildSeconds,
    dailyRequests,
    axisLabels,
    topProjects,
  };
}

export function buildVercelDashboard(
  projects: readonly VercelProject[],
  deployments: readonly VercelDeployment[],
  domains: readonly VercelDomain[],
  analytics: VercelAnalyticsSummary | null,
  host: string,
  teamLabel: string,
  defaultTab = "vercel",
  usage: VercelUsageSummary | null = null,
  events: readonly VercelActivityEvent[] = [],
  teamSlug = "",
): { widgets: CustomWidget[]; attention: AttentionItem[] } {
  const attention: AttentionItem[] = [];

  // ── CARD 1: RECENT DEPLOYMENTS & BUILDS ────────────────────────────────────
  const durationsSec: number[] = [];
  let readyCount = 0;
  let buildingCount = 0;
  let errorCount = 0;

  const deployRows: HostRow[] = [];
  for (const d of deployments.slice(0, 14)) {
    const st = (d.state || d.readyState || "UNKNOWN").toUpperCase();
    if (st === "READY") readyCount++;
    else if (st === "BUILDING" || st === "QUEUED" || st === "INITIALIZING") buildingCount++;
    else if (st === "ERROR") errorCount++;

    const createdMs = d.created ?? d.createdAt ?? Date.now();
    const durMs =
      typeof d.buildingAt === "number" && typeof d.ready === "number" && d.ready >= d.buildingAt
        ? d.ready - d.buildingAt
        : null;
    if (durMs !== null && durMs > 0 && durMs < 3600_000) {
      durationsSec.push(Math.round(durMs / 1000));
    }

    const isProd = d.target === "production";
    const branch = d.meta?.["githubCommitRef"] || d.meta?.["gitlabCommitRef"] || "";
    const commitMsg = (d.meta?.["githubCommitMessage"] || d.meta?.["gitlabCommitMessage"] || "")
      .split("\n")[0]!
      .trim();
    const sha = (d.meta?.["githubCommitSha"] || "").slice(0, 7);
    const liveUrl = d.url ? (d.url.startsWith("http") ? d.url : `https://${d.url}`) : "";
    const openUrl = d.inspectorUrl || liveUrl;

    const tone: HostRow["tone"] =
      st === "ERROR"
        ? "danger"
        : st === "BUILDING" || st === "QUEUED" || st === "INITIALIZING"
          ? "warn"
          : st === "READY"
            ? "success"
            : "muted";

    deployRows.push({
      id: `vdep:${d.uid}`,
      primary: `${d.name}${isProd ? " [prod]" : ""}`,
      secondary: commitMsg || branch || st.toLowerCase(),
      right: [formatDurationSec(durMs), formatAge(createdMs)].filter(Boolean).join(" · "),
      tone,
      detail: {
        title: `${d.name} · ${st}`,
        subtitle: [isProd ? "Production" : "Preview", branch, sha].filter(Boolean).join(" · "),
        meta: [
          { label: "Deploy", value: d.uid },
          ...(durMs !== null ? [{ label: "Build", value: formatDurationSec(durMs) }] : []),
          { label: "Created", value: `${formatAge(createdMs)} ago` },
          ...(d.regions?.length ? [{ label: "Regions", value: d.regions.join(", ") }] : []),
        ],
        body: "Loading build logs from Vercel…",
        url: openUrl || undefined,
        loadAction: {
          id: "build_logs",
          pluginId: "vercel",
          label: "Load Build Logs",
          args: { deploymentId: d.uid, projectName: d.name },
        },
      },
    });

    if (st === "ERROR" && isProd) {
      attention.push({
        id: `vercel-deploy-err:${d.uid}`,
        severity: "high",
        category: "custom",
        title: `Vercel prod build failed: ${d.name}`,
        subtitle: commitMsg || branch || `Deployment ${d.uid}`,
        host,
        pluginId: "vercel",
        sinceMs: createdMs,
        action: openUrl
          ? { id: "open_url", pluginId: "vercel", label: "Open Build Logs", args: { url: openUrl } }
          : undefined,
      });
    }
  }

  const orderedDurations = [...durationsSec].reverse();
  const avgSec =
    orderedDurations.length > 0
      ? Math.round(orderedDurations.reduce((a, b) => a + b, 0) / orderedDurations.length)
      : null;
  const latestSec = orderedDurations.length > 0 ? orderedDurations[orderedDurations.length - 1]! : null;

  const deploysWidget: CustomWidget = {
    id: "vercel-deploys",
    pluginId: "vercel",
    title: "DEPLOYMENTS & BUILDS",
    subtitle: teamLabel || `${deployments.length} recent`,
    defaultTab,
    priority: 10,
    meters:
      orderedDurations.length >= 3
        ? [
            {
              label: "BUILD TIME",
              valueText: `latest ${latestSec}s · avg ${avgSec}s`,
              fraction: Math.min(1, (latestSec ?? 0) / Math.max(60, Math.max(...orderedDurations))),
              tone: errorCount > 0 ? "danger" : buildingCount > 0 ? "warn" : "accent",
              hideBar: true,
              history: orderedDurations,
              historyMin: 0,
              historyMax: Math.max(20, Math.max(...orderedDurations) * 1.15),
              nowIndex: orderedDurations.length - 1,
              curveRows: 4,
              axisLabels: ["older", "", "recent", "latest"],
            },
          ]
        : undefined,
    keyValues: [
      {
        label: "Status",
        value: [
          `${readyCount} ready`,
          buildingCount > 0 ? `${buildingCount} building` : "",
          errorCount > 0 ? `${errorCount} failed` : "",
        ]
          .filter(Boolean)
          .join("  ·  "),
        tone: errorCount > 0 ? "danger" : buildingCount > 0 ? "warn" : "success",
      },
    ],
    rows: deployRows,
  };

  // ── CARD 2: PROJECTS & EDGE REGIONS (WORLD MAP) ────────────────────────────
  const regionHits = new Map<string, number>();
  for (const p of projects) {
    const r = p.serverlessFunctionRegion || "iad1";
    regionHits.set(r, (regionHits.get(r) ?? 0) + 1);
  }
  for (const d of deployments) {
    for (const r of d.regions ?? []) {
      regionHits.set(r, (regionHits.get(r) ?? 0) + 1);
    }
  }

  const maxRegionHits = Math.max(1, ...regionHits.values());
  const mapPoints: WorldMapPoint[] = [];
  for (const [code, hits] of regionHits) {
    const coord = VERCEL_REGION_COORDS[code];
    if (!coord) continue;
    mapPoints.push({
      lat: coord.lat,
      lon: coord.lon,
      intensity: 0.35 + (hits / maxRegionHits) * 0.65,
      tone: code === "iad1" || hits === maxRegionHits ? "accent" : "success",
      label: `${code} (${hits})`,
    });
  }
  // If analytics has country breakdown, light up visitor countries too!
  for (const c of analytics?.topCountries ?? []) {
    const cc = COUNTRY_COORDS[c.code.toUpperCase()];
    if (!cc) continue;
    mapPoints.push({ lat: cc.lat, lon: cc.lon, intensity: 0.7, tone: "warn", label: c.code });
  }
  const primaryCoord = mapPoints[0];
  const mapArcs =
    primaryCoord && mapPoints.length > 1
      ? mapPoints.slice(1, 5).map((pt) => ({
          fromLat: primaryCoord.lat,
          fromLon: primaryCoord.lon,
          toLat: pt.lat,
          toLon: pt.lon,
          tone: "accent" as const,
        }))
      : [];

  const sortedProjects = [...projects].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const projectRows: HostRow[] = sortedProjects.slice(0, 16).map((p) => {
    const prod = p.targets?.production;
    const prodState = (prod?.readyState || "READY").toUpperCase();
    const prodUrl = prod?.alias?.[0] || prod?.url || "";
    const fullUrl = prodUrl ? (prodUrl.startsWith("http") ? prodUrl : `https://${prodUrl}`) : `https://vercel.com`;
    const tone: HostRow["tone"] =
      prodState === "ERROR" ? "danger" : prodState === "BUILDING" ? "warn" : "success";
    return {
      id: `vproj:${p.id}`,
      primary: p.name,
      secondary: p.framework || "static",
      right: [p.serverlessFunctionRegion || "iad1", p.updatedAt ? formatAge(p.updatedAt) : ""].filter(Boolean).join(" · "),
      tone,
      detail: {
        title: `Project · ${p.name}`,
        subtitle: [p.framework || "custom", p.serverlessFunctionRegion || "iad1", prodState].join(" · "),
        meta: [
          { label: "ID", value: p.id },
          ...(prodUrl ? [{ label: "Prod", value: prodUrl }] : []),
          ...(p.link?.repo ? [{ label: "Repo", value: `${p.link.org ?? ""}/${p.link.repo}` }] : []),
        ],
        body: prod?.id
          ? "Fetching recent runtime logs for production deployment…"
          : `Project ${p.name} (${p.framework || "static"})\nProduction URL: ${fullUrl}`,
        url: fullUrl,
        loadAction: prod?.id
          ? {
              id: "runtime_logs",
              pluginId: "vercel",
              label: "Load Runtime Logs",
              args: { projectId: p.id, deploymentId: prod.id, projectName: p.name },
            }
          : undefined,
      },
    };
  });

  const activeRegionList = [...regionHits.keys()].slice(0, 4).join(", ");
  const projectsWidget: CustomWidget = {
    id: "vercel-projects",
    pluginId: "vercel",
    title: "PROJECTS & REGIONS",
    subtitle: `${projects.length} projects`,
    defaultTab,
    priority: 20,
    canvas:
      mapPoints.length > 0
        ? {
            width: 48,
            height: 20,
            caption: `Edge & Build PoPs · ${activeRegionList || "iad1"}`,
            legend: `${regionHits.size} region${regionHits.size === 1 ? "" : "s"}`,
            worldMap: { points: mapPoints, arcs: mapArcs },
          }
        : undefined,
    rows: projectRows,
  };

  // ── CARD 3: TRAFFIC, USAGE & ACTIVITY ──────────────────────────────────────
  // Keep silent domain expiry monitoring in Attention Queue (without taking up Card 3 space!)
  const nowMs = Date.now();
  for (const dom of domains) {
    const daysLeft = dom.expiresAt ? Math.round((dom.expiresAt - nowMs) / 86_400_000) : null;
    if (daysLeft !== null && daysLeft <= 30) {
      attention.push({
        id: `vercel-domain-exp:${dom.name}`,
        severity: "high",
        category: "custom",
        title: `Domain expiring in ${daysLeft}d: ${dom.name}`,
        subtitle: "Vercel Domains",
        host,
        pluginId: "vercel",
      });
    }
  }

  const usageRows: HostRow[] = [];
  const usageKvs: NonNullable<CustomWidget["keyValues"]> = [];
  const usageMeters: CustomWidget["meters"] = [];

  if (usage && usage.dailyRequests.length >= 2) {
    const maxReqs = Math.max(1, ...usage.dailyRequests);
    usageMeters.push({
      label: "EDGE REQUESTS (7D)",
      valueText: `${formatCompactNumber(usage.totalRequests)} · ${usage.cacheHitPct}% cache`,
      fraction: Math.min(1, (usage.dailyRequests[usage.dailyRequests.length - 1] ?? 0) / maxReqs),
      tone: usage.functionErrors >= 25 ? "danger" : "accent",
      hideBar: true,
      history: usage.dailyRequests,
      historyMin: 0,
      historyMax: maxReqs * 1.15,
      nowIndex: usage.dailyRequests.length - 1,
      curveRows: 4,
      axisLabels: usage.axisLabels,
    });
  } else if (analytics && analytics.dailyCounts.length >= 2) {
    const maxV = Math.max(1, ...analytics.dailyCounts);
    usageMeters.push({
      label: `WEB ANALYTICS · ${analytics.projectName}`,
      valueText: `${formatCompactNumber(analytics.visitors)} visitors · ${formatCompactNumber(analytics.pageviews)} views`,
      fraction: 0.7,
      tone: "accent",
      hideBar: true,
      history: analytics.dailyCounts,
      historyMin: 0,
      historyMax: maxV * 1.15,
      nowIndex: analytics.dailyCounts.length - 1,
      curveRows: 4,
      axisLabels: ["7d", "5d", "3d", "today"],
    });
  }

  if (usage) {
    usageKvs.push({
      label: "Bandwidth",
      value: `${formatBytesCompact(usage.bandwidthBytes)} out (7d)`,
      tone: "normal",
    });
    usageKvs.push({
      label: "Functions",
      value: `${formatCompactNumber(usage.functionCalls)} calls · ${usage.functionErrors} err`,
      tone: usage.functionErrors > 0 ? "danger" : "success",
    });
    if (usage.buildsCompleted > 0 || usage.buildsFailed > 0) {
      const bldSummary = [
        `${usage.buildsCompleted} ok`,
        usage.buildsFailed > 0 ? `${usage.buildsFailed} fail` : "",
        formatBuildTotal(usage.buildSeconds),
      ]
        .filter(Boolean)
        .join(" · ");
      usageKvs.push({
        label: "Builds (7d)",
        value: bldSummary,
        tone: usage.buildsFailed > 0 ? "warn" : "normal",
      });
    }
    if (usage.functionErrors >= 25) {
      attention.push({
        id: "vercel-fn-errors",
        severity: "high",
        category: "custom",
        title: `Vercel Functions: ${formatCompactNumber(usage.functionErrors)} errors (7d)`,
        subtitle: teamLabel || "Vercel Usage",
        host,
        pluginId: "vercel",
      });
    }
  } else if (analytics) {
    usageKvs.push({
      label: `Web Analytics`,
      value: `${formatCompactNumber(analytics.visitors)} visitors · ${formatCompactNumber(analytics.pageviews)} views`,
      tone: "accent",
    });
  }

  const teamBaseUrl = teamSlug ? `https://vercel.com/${encodeURIComponent(teamSlug)}` : "https://vercel.com/dashboard";

  if (usage && usage.topProjects.length > 0) {
    usageKvs.push({ label: "", value: "", layout: "divider" });
    usageKvs.push({ label: "TOP TRAFFIC (7D)", value: "reqs · bw", layout: "heading", tone: "muted" });
    for (const tp of usage.topProjects.slice(0, 8)) {
      const sharePct = usage.totalRequests > 0 ? Math.round((tp.requests / usage.totalRequests) * 100) : 0;
      const projUrl = teamSlug
        ? `https://vercel.com/${encodeURIComponent(teamSlug)}/${encodeURIComponent(tp.name)}/observability`
        : teamBaseUrl;
      usageRows.push({
        id: `vtraffic:${tp.name}`,
        primary: tp.name,
        secondary: tp.functionCalls > 0 ? `${formatCompactNumber(tp.functionCalls)} fn` : undefined,
        right:
          tp.requests > 0 && tp.bandwidthBytes > 0
            ? `${formatCompactNumber(tp.requests)} · ${formatBytesCompact(tp.bandwidthBytes)}`
            : tp.requests > 0
              ? `${formatCompactNumber(tp.requests)} reqs`
              : formatBytesCompact(tp.bandwidthBytes),
        tone: sharePct >= 25 ? "accent" : "success",
        detail: {
          title: `Traffic · ${tp.name}`,
          subtitle: `7-day Vercel Edge & Function usage (${sharePct}% of team traffic)`,
          meta: [
            { label: "Requests", value: tp.requests.toLocaleString("en-US") },
            { label: "Bandwidth", value: formatBytesCompact(tp.bandwidthBytes) },
            { label: "Functions", value: tp.functionCalls.toLocaleString("en-US") },
          ],
          body: [
            `Project: ${tp.name}`,
            `Edge Requests (7d): ~${tp.requests.toLocaleString("en-US")} (${sharePct}% share)`,
            `Fast Data Transfer (7d): ~${formatBytesCompact(tp.bandwidthBytes)}`,
            `Serverless Invocations (7d): ~${tp.functionCalls.toLocaleString("en-US")}`,
            ``,
            `Press [o] to open Vercel Observability for this project.`,
          ].join("\n"),
          url: projUrl,
        },
      });
    }
  } else if (analytics && analytics.topRoutes.length > 0) {
    usageKvs.push({ label: "", value: "", layout: "divider" });
    usageKvs.push({ label: "TOP ROUTES (7D)", value: "visits", layout: "heading", tone: "muted" });
    for (const r of analytics.topRoutes.slice(0, 6)) {
      usageRows.push({
        id: `vroute:${r.path}`,
        primary: r.path,
        right: `${formatCompactNumber(r.visits)} visits`,
        tone: "accent",
      });
    }
  }

  // Append non-deploy team/account activity (env, domain, rollback, config) — falls back to latest events if quiet
  const nonDeployEvents = events.filter(
    (e) => e.text && e.type !== "aliases-assigned" && e.type !== "deployment",
  );
  const shownEvents = (nonDeployEvents.length > 0 ? nonDeployEvents : events.filter((e) => e.text && e.type !== "aliases-assigned")).slice(0, 5);
  for (const ev of shownEvents) {
    const cleanText = ev.text.replace(/^You\s+/i, "").trim();
    const shortType = ev.type.replace(/-/g, " ");
    usageRows.push({
      id: `vev:${ev.id || `${ev.type}:${ev.created}`}`,
      primary: `▸ ${cleanText}`,
      right: ev.created ? formatAge(ev.created) : "",
      tone: ev.type.includes("fail") || ev.type.includes("error") ? "danger" : "muted",
      detail: {
        title: `Activity · ${shortType}`,
        subtitle: ev.created ? new Date(ev.created).toLocaleString("en-US") : teamLabel,
        meta: [{ label: "Event", value: ev.type }],
        body: ev.text,
        copyText: ev.text,
        url: `${teamBaseUrl}/activity`,
      },
    });
  }

  const analyticsWidget: CustomWidget = {
    id: "vercel-analytics",
    pluginId: "vercel",
    title: "TRAFFIC & USAGE",
    subtitle: usage
      ? `${formatCompactNumber(usage.totalRequests)} reqs · 7d`
      : analytics
        ? `${analytics.projectName} · 7d`
        : teamLabel || "7d",
    defaultTab,
    priority: 30,
    meters: usageMeters.length > 0 ? usageMeters : undefined,
    keyValues: usageKvs,
    rows: usageRows,
  };

  return {
    widgets: [deploysWidget, projectsWidget, analyticsWidget],
    attention,
  };
}

async function fetchBuildLogsText(
  deploymentId: string,
  auth: { token: string; fromCli: boolean },
  teamId?: string,
): Promise<{ ok: boolean; body: string; error?: string }> {
  const res = await vercelGet<Array<{ created?: number; text?: string; type?: string }>>(
    `/v3/deployments/${encodeURIComponent(deploymentId)}/events?limit=160&direction=backward`,
    auth,
    teamId,
    8000,
  );
  if (!res.ok || !Array.isArray(res.data)) {
    return { ok: false, body: "", error: res.error || "Could not load build events" };
  }
  const lines = res.data
    .filter((e) => typeof e.text === "string" && e.text.trim().length > 0)
    .reverse()
    .map((e) => {
      const ts = e.created
        ? new Date(e.created).toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : "--:--:--";
      const prefix = e.type === "stderr" ? "ERR" : "   ";
      return `${ts} ${prefix} ${e.text!.trimEnd()}`;
    });
  return {
    ok: true,
    body: lines.length > 0 ? lines.join("\n") : "(No build log output recorded for this deployment)",
  };
}

async function fetchRuntimeLogsSample(
  projectId: string,
  deploymentId: string,
  auth: { token: string; fromCli: boolean },
  teamId?: string,
): Promise<{ ok: boolean; body: string; error?: string }> {
  const sep = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
  const url = `https://api.vercel.com/v1/projects/${encodeURIComponent(projectId)}/deployments/${encodeURIComponent(deploymentId)}/runtime-logs${sep}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2400);
  const lines: string[] = [];

  try {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${auth.token}` },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return { ok: false, body: "", error: `Runtime logs HTTP ${resp.status}` };
    }
    const reader = resp.body?.getReader();
    if (!reader) return { ok: true, body: "(No live runtime log stream available)" };
    const decoder = new TextDecoder();
    let buf = "";
    while (lines.length < 60) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const raw = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (raw) {
          try {
            const ev = JSON.parse(raw) as {
              timestampInMs?: number;
              level?: string;
              requestMethod?: string;
              requestPath?: string;
              responseStatusCode?: number;
              message?: string;
            };
            const ts = ev.timestampInMs
              ? new Date(ev.timestampInMs).toLocaleTimeString("en-US", { hour12: false })
              : "";
            const req = ev.requestPath
              ? `${ev.requestMethod || "GET"} ${ev.requestPath} ${ev.responseStatusCode ?? ""}`.trim()
              : "";
            lines.push([ts, (ev.level || "info").toUpperCase(), req, ev.message || ""].filter(Boolean).join(" · "));
          } catch {
            lines.push(raw);
          }
        }
        idx = buf.indexOf("\n");
      }
    }
    reader.cancel().catch(() => {});
  } catch (err) {
    // AbortError after 2.4s is expected on an open SSE/NDJSON stream!
    if (!(err instanceof Error && err.name === "AbortError") && lines.length === 0) {
      return { ok: false, body: "", error: err instanceof Error ? err.message : String(err) };
    }
  } finally {
    clearTimeout(timer);
  }

  return {
    ok: true,
    body:
      lines.length > 0
        ? lines.join("\n")
        : "No live runtime log events arrived during the 2.4s sample window.\n\nPress [o] to open the full Vercel Logs dashboard in your browser.",
  };
}

export const vercelPlugin = definePlugin({
  id: "vercel",
  name: "Vercel Deploys, Logs & Analytics",
  version: "0.1.0",
  kind: "custom-widget",
  scope: "account",
  description: "Live Vercel deployments, build & runtime logs, edge regions map, 7d traffic/bandwidth/function usage, and activity feed",
  pollIntervalMs: 60_000,
  detect(ctx) {
    return resolveVercelToken(ctx.config ?? {}) !== null;
  },
  async collect(ctx): Promise<PluginCollectResult> {
    const cfg = ctx.config ?? {};
    const auth = resolveVercelToken(cfg);
    if (!auth) {
      return {
        customWidgets: [
          {
            id: "vercel-deploys",
            pluginId: "vercel",
            title: "VERCEL",
            defaultTab: "vercel",
            priority: 10,
            error: "Run `vercel login` or set VERCEL_TOKEN / [vercel] token in config.toml",
          },
        ],
      };
    }

    const defaultTab =
      typeof cfg["tab"] === "string" && cfg["tab"].trim() ? cfg["tab"].trim().toLowerCase() : "vercel";
    let teamId =
      (typeof cfg["team_id"] === "string" && cfg["team_id"].trim()) ||
      (typeof cfg["teamId"] === "string" && cfg["teamId"].trim()) ||
      process.env["VERCEL_TEAM_ID"]?.trim() ||
      readVercelCliCurrentTeam();

    try {
      // Proactively refresh expiring Vercel CLI OAuth tokens before hitting the API
      if (auth.fromCli && isVercelTokenExpiringSoon(auth.expiresAt)) {
        const refreshed = await refreshVercelCliToken();
        if (refreshed) auth.token = refreshed;
      }

      let teamLabel = "";
      let teamSlug = "";
      if (!teamId) {
        const userRes = await vercelGet<{ user?: { defaultTeamId?: string; username?: string } }>("/v2/user", auth);
        if (userRes.ok && userRes.data?.user?.defaultTeamId) {
          teamId = userRes.data.user.defaultTeamId;
        }
        teamLabel = userRes.data?.user?.username || "";
        teamSlug = userRes.data?.user?.username || "";
      }

      const nowIso = new Date().toISOString();
      const from7dIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const usageRange = `from=${encodeURIComponent(from7dIso)}&to=${encodeURIComponent(nowIso)}`;

      const [teamsRes, projRes, depRes, domRes, reqUsageRes, bldUsageRes, evRes] = await Promise.all([
        teamId ? vercelGet<{ teams?: Array<{ id: string; slug: string; name: string }> }>("/v2/teams", auth) : Promise.resolve(null),
        vercelGet<{ projects?: VercelProject[] }>("/v9/projects?limit=30", auth, teamId || undefined),
        vercelGet<{ deployments?: VercelDeployment[] }>("/v6/deployments?limit=20", auth, teamId || undefined),
        vercelGet<{ domains?: VercelDomain[] }>("/v5/domains?limit=15", auth, teamId || undefined),
        vercelGet<{ data?: VercelUsageRequestDay[] }>(`/v2/usage?${usageRange}&type=requests`, auth, teamId || undefined),
        vercelGet<{ data?: VercelUsageBuildDay[] }>(`/v2/usage?${usageRange}&type=builds`, auth, teamId || undefined),
        vercelGet<{ events?: VercelActivityEvent[] }>("/v3/events?limit=14", auth, teamId || undefined),
      ]);

      if (!projRes.ok && !depRes.ok) {
        const isAuthErr = projRes.status === 401 || projRes.status === 403 || depRes.status === 401 || depRes.status === 403;
        const baseErr = projRes.error || depRes.error || "Vercel API request failed";
        return {
          customWidgets: [
            {
              id: "vercel-deploys",
              pluginId: "vercel",
              title: "VERCEL",
              defaultTab,
              priority: 10,
              error: isAuthErr
                ? `${baseErr} — run \`vercel login\` or set VERCEL_TOKEN`
                : baseErr,
            },
          ],
        };
      }

      if (teamsRes?.ok && teamsRes.data?.teams && teamId) {
        const matched = teamsRes.data.teams.find((t) => t.id === teamId || t.slug === teamId);
        if (matched) {
          teamId = matched.id;
          teamLabel = matched.name || matched.slug;
          teamSlug = matched.slug || "";
        }
      }

      const filterProjects = Array.isArray(cfg["projects"])
        ? new Set((cfg["projects"] as unknown[]).map((x) => String(x).toLowerCase()))
        : null;

      let projects = projRes.data?.projects ?? [];
      let deployments = depRes.data?.deployments ?? [];
      const domains = domRes.data?.domains ?? [];
      const usage = summarizeVercelUsage(
        reqUsageRes.ok ? (reqUsageRes.data?.data ?? []) : [],
        bldUsageRes.ok ? (bldUsageRes.data?.data ?? []) : [],
      );
      const events = evRes.ok ? (evRes.data?.events ?? []) : [];

      if (filterProjects && filterProjects.size > 0) {
        projects = projects.filter((p) => filterProjects.has(p.name.toLowerCase()) || filterProjects.has(p.id.toLowerCase()));
        deployments = deployments.filter((d) => filterProjects.has(d.name.toLowerCase()));
      }

      // Check Web Analytics on configured project or first project with webAnalytics.enabled
      let analytics: VercelAnalyticsSummary | null = null;
      const explicitAnalyticsProj =
        typeof cfg["analytics_project"] === "string" && cfg["analytics_project"].trim()
          ? projects.find(
              (p) =>
                p.name.toLowerCase() === String(cfg["analytics_project"]).trim().toLowerCase() ||
                p.id === String(cfg["analytics_project"]).trim(),
            )
          : undefined;
      const waProj = explicitAnalyticsProj ?? projects.find((p) => p.webAnalytics?.enabled);
      if (waProj) {
        const now = new Date();
        const from = new Date(now.getTime() - 7 * 86_400_000);
        const rangeQ = `projectId=${encodeURIComponent(waProj.id)}&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(now.toISOString())}`;
        const [countRes, routeRes, countryRes] = await Promise.all([
          vercelGet<{ data?: { pageviews?: number; visitors?: number }; pageviews?: number; visitors?: number }>(
            `/v1/query/web-analytics/visits/count?${rangeQ}`,
            auth,
            teamId || undefined,
          ),
          vercelGet<{ data?: Array<{ key?: string; path?: string; total?: number; visits?: number }> }>(
            `/v1/query/web-analytics/visits/aggregate?${rangeQ}&groupBy=path&limit=5`,
            auth,
            teamId || undefined,
          ),
          vercelGet<{ data?: Array<{ key?: string; country?: string; total?: number; visits?: number }> }>(
            `/v1/query/web-analytics/visits/aggregate?${rangeQ}&groupBy=country&limit=8`,
            auth,
            teamId || undefined,
          ),
        ]);
        if (countRes.ok && countRes.data) {
          const pv = countRes.data.data?.pageviews ?? countRes.data.pageviews ?? 0;
          const vis = countRes.data.data?.visitors ?? countRes.data.visitors ?? 0;
          analytics = {
            projectName: waProj.name,
            pageviews: Number(pv) || 0,
            visitors: Number(vis) || 0,
            dailyCounts: [],
            topRoutes: (routeRes.data?.data ?? []).map((r) => ({
              path: String(r.key || r.path || "/"),
              visits: Number(r.total ?? r.visits ?? 0),
            })),
            topCountries: (countryRes.data?.data ?? []).map((c) => ({
              code: String(c.key || c.country || ""),
              visits: Number(c.total ?? c.visits ?? 0),
            })),
          };
        }
      }

      lastVercelCache = {
        updatedAt: Date.now(),
        teamId: teamId || undefined,
        teamSlug: teamSlug || undefined,
        projects,
        deployments,
        domains,
        analytics,
        usage,
        events,
      };

      const { widgets, attention } = buildVercelDashboard(
        projects,
        deployments,
        domains,
        analytics,
        ctx.host,
        teamLabel,
        defaultTab,
        usage,
        events,
        teamSlug,
      );
      return { customWidgets: widgets, attention };
    } catch (err) {
      return {
        customWidgets: [
          {
            id: "vercel-deploys",
            pluginId: "vercel",
            title: "DEPLOYMENTS & BUILDS",
            defaultTab,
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
      description: "Open Vercel deployment, project, or domain URL in browser",
      run: async (_ctx, args) => {
        if (typeof args["url"] === "string") return openExternalUrl(args["url"]);
        return { ok: false, message: "Missing URL" };
      },
    },
    build_logs: {
      id: "build_logs",
      description: "Fetch compiler & build event logs for a Vercel deployment",
      run: async (ctx, args) => {
        const auth = resolveVercelToken(ctx.config ?? {});
        if (!auth) return { ok: false, message: "Vercel auth missing" };
        const deploymentId = String(args["deploymentId"] || "");
        if (!deploymentId) return { ok: false, message: "Missing deploymentId" };
        const teamId = lastVercelCache?.teamId || readVercelCliCurrentTeam() || undefined;
        const res = await fetchBuildLogsText(deploymentId, auth, teamId);
        if (!res.ok) return { ok: false, message: res.error || "Failed to fetch build logs" };
        return {
          ok: true,
          message: `Build logs (${deploymentId.slice(0, 12)})`,
          data: { body: res.body, copyText: res.body },
        };
      },
    },
    runtime_logs: {
      id: "runtime_logs",
      description: "Sample live runtime logs for a Vercel production deployment",
      run: async (ctx, args) => {
        const auth = resolveVercelToken(ctx.config ?? {});
        if (!auth) return { ok: false, message: "Vercel auth missing" };
        const projectId = String(args["projectId"] || "");
        const deploymentId = String(args["deploymentId"] || "");
        if (!projectId || !deploymentId) return { ok: false, message: "Missing projectId or deploymentId" };
        const teamId = lastVercelCache?.teamId || readVercelCliCurrentTeam() || undefined;
        const res = await fetchRuntimeLogsSample(projectId, deploymentId, auth, teamId);
        if (!res.ok) return { ok: false, message: res.error || "Failed to stream runtime logs" };
        return {
          ok: true,
          message: `Runtime logs (${String(args["projectName"] || projectId)})`,
          data: { body: res.body, copyText: res.body },
        };
      },
    },
  },
  mcpTools: [
    {
      name: "deployments",
      description: "Recent Vercel deployments, build states, durations, and commit metadata",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () =>
        lastVercelCache
          ? {
              updatedAt: lastVercelCache.updatedAt,
              projectsCount: lastVercelCache.projects.length,
              deployments: lastVercelCache.deployments.slice(0, 15).map((d) => ({
                uid: d.uid,
                name: d.name,
                state: d.state || d.readyState,
                target: d.target,
                url: d.url,
                created: d.created ?? d.createdAt,
                branch: d.meta?.["githubCommitRef"],
                commit: d.meta?.["githubCommitMessage"],
              })),
            }
          : { error: "Vercel not yet collected" },
    },
    {
      name: "build_logs",
      description: "Fetch build logs for a specific Vercel deployment ID",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: { deploymentId: { type: "string" } },
        required: ["deploymentId"],
      },
      run: async (ctx, args) => {
        const auth = resolveVercelToken(ctx.config ?? {});
        if (!auth) return { error: "Vercel auth missing" };
        const teamId = lastVercelCache?.teamId || readVercelCliCurrentTeam() || undefined;
        return fetchBuildLogsText(String(args["deploymentId"] || ""), auth, teamId);
      },
    },
    {
      name: "projects",
      description: "List Vercel projects, frameworks, regions, 7d edge usage summary, and domains",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () =>
        lastVercelCache
          ? {
              projects: lastVercelCache.projects.map((p) => ({
                id: p.id,
                name: p.name,
                framework: p.framework,
                region: p.serverlessFunctionRegion,
                webAnalytics: Boolean(p.webAnalytics?.enabled),
              })),
              usage: lastVercelCache.usage,
              domains: lastVercelCache.domains,
            }
          : { error: "Vercel not yet collected" },
    },
  ],
});
