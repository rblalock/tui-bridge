import {
  definePlugin,
  formatAge,
  formatCompactNumber,
  openExternalUrl,
  type AttentionItem,
  type CustomWidget,
  type HostRow,
  type PluginCollectResult,
  type PluginContext,
  type WorldMapPoint,
} from "@tui-bridge/sdk";

interface PostHogTrafficData {
  windowLabel: string;
  uniqueUsers: number;
  pageviews: number;
  totalEvents: number;
  series: number[];
  axisLabels: string[];
  topPages: Array<{ path: string; views: number; users: number }>;
  vitals?: { lcpMs?: number | null; inpMs?: number | null; ttfbMs?: number | null };
}

interface PostHogGeoCluster {
  country: string;
  lat: number;
  lon: number;
  events: number;
}

interface PostHogEventRow {
  id: string;
  event: string;
  timestamp: string;
  distinctId: string;
  url?: string;
  country?: string;
  propertiesJson?: string;
}

interface PostHogErrorGroup {
  type: string;
  message: string;
  count: number;
  users: number;
  lastSeen: string;
  url?: string;
  browser?: string;
  stack?: string;
}

interface PostHogFlag {
  id?: number;
  key: string;
  name?: string;
  active?: boolean;
  rollout_percentage?: number | null;
}

let cachedProjectMeta: { keyHash: string; id: string; name: string } | null = null;
let lastPostHogSummary: Record<string, unknown> | null = null;

function resolvePostHogKey(cfg: Record<string, unknown>): string {
  return (
    (typeof cfg["api_key"] === "string" && cfg["api_key"].trim()) ||
    (typeof cfg["token"] === "string" && cfg["token"].trim()) ||
    process.env["POSTHOG_API_KEY"]?.trim() ||
    process.env["POSTHOG_PERSONAL_API_KEY"]?.trim() ||
    ""
  );
}

function resolvePostHogHost(cfg: Record<string, unknown>): string {
  const raw =
    (typeof cfg["host"] === "string" && cfg["host"].trim()) ||
    process.env["POSTHOG_HOST"]?.trim() ||
    "https://us.posthog.com";
  return raw.replace(/\/$/, "");
}

async function posthogHogql(
  host: string,
  projectId: string,
  apiKey: string,
  query: string,
  name: string,
): Promise<{ columns: string[]; results: unknown[][] } | null> {
  const resp = await fetch(`${host}/api/projects/${encodeURIComponent(projectId)}/query/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: { kind: "HogQLQuery", query },
      name,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`PostHog HogQL (${name}) HTTP ${resp.status}: ${text.slice(0, 120)}`);
  }
  const data = (await resp.json()) as { columns?: string[]; results?: unknown[][] };
  return {
    columns: Array.isArray(data.columns) ? data.columns : [],
    results: Array.isArray(data.results) ? data.results : [],
  };
}

async function resolveProjectId(
  host: string,
  apiKey: string,
  cfg: Record<string, unknown>,
): Promise<{ id: string; name: string }> {
  const explicitId =
    (typeof cfg["project_id"] === "string" || typeof cfg["project_id"] === "number"
      ? String(cfg["project_id"]).trim()
      : "") ||
    (typeof cfg["projectId"] === "string" || typeof cfg["projectId"] === "number"
      ? String(cfg["projectId"]).trim()
      : "") ||
    process.env["POSTHOG_PROJECT_ID"]?.trim() ||
    "";

  if (explicitId) {
    return { id: explicitId, name: String(cfg["project_name"] || `#${explicitId}`) };
  }

  const keySig = `${host}:${apiKey.slice(0, 12)}`;
  if (cachedProjectMeta && cachedProjectMeta.keyHash === keySig) {
    return { id: cachedProjectMeta.id, name: cachedProjectMeta.name };
  }

  const resp = await fetch(`${host}/api/projects/?limit=10`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(7000),
  });
  if (!resp.ok) throw new Error(`PostHog /api/projects HTTP ${resp.status}`);
  const data = (await resp.json()) as { results?: Array<{ id: number | string; name?: string }> };
  const first = data.results?.[0];
  if (!first) throw new Error("No PostHog projects accessible with this API key");
  cachedProjectMeta = { keyHash: keySig, id: String(first.id), name: first.name || `#${first.id}` };
  return { id: cachedProjectMeta.id, name: cachedProjectMeta.name };
}

function cleanPathFromUrl(raw: string | undefined): string {
  if (!raw) return "/";
  try {
    const u = new URL(raw);
    return u.pathname + (u.search || "");
  } catch {
    return raw;
  }
}

export function buildPostHogDashboard(
  projectName: string,
  projectId: string,
  hostUrl: string,
  traffic: PostHogTrafficData,
  geoClusters: readonly PostHogGeoCluster[],
  recentEvents: readonly PostHogEventRow[],
  errors: readonly PostHogErrorGroup[],
  flags: readonly PostHogFlag[],
  localHost: string,
  defaultTab = "posthog",
): { widgets: CustomWidget[]; attention: AttentionItem[] } {
  const attention: AttentionItem[] = [];
  const projectBaseUrl = `${hostUrl}/project/${encodeURIComponent(projectId)}`;

  // ── CARD 1: TRAFFIC & VITALS ───────────────────────────────────────────────
  const maxSeries = Math.max(1, ...traffic.series);
  const trafficMeters: CustomWidget["meters"] =
    traffic.series.length >= 2
      ? [
          {
            label: `PAGEVIEWS (${traffic.windowLabel})`,
            valueText: `${formatCompactNumber(traffic.uniqueUsers)} users · ${formatCompactNumber(traffic.pageviews)} views`,
            fraction: 0.7,
            tone: "accent",
            hideBar: true,
            history: traffic.series,
            historyMin: 0,
            historyMax: maxSeries * 1.15,
            nowIndex: traffic.series.length - 1,
            curveRows: 5,
            axisLabels: traffic.axisLabels,
          },
        ]
      : undefined;

  const trafficKvs: NonNullable<CustomWidget["keyValues"]> = [
    {
      label: "",
      value: `${formatCompactNumber(traffic.uniqueUsers)} active users · ${formatCompactNumber(traffic.pageviews)} views`,
      layout: "hero",
    },
    {
      label: "",
      value: `${formatCompactNumber(traffic.totalEvents)} total events (${traffic.windowLabel})`,
      layout: "subline",
      tone: "muted",
    },
  ];

  if (traffic.vitals && (traffic.vitals.lcpMs || traffic.vitals.inpMs || traffic.vitals.ttfbMs)) {
    const parts: string[] = [];
    if (traffic.vitals.lcpMs) parts.push(`LCP ${(traffic.vitals.lcpMs / 1000).toFixed(1)}s`);
    if (traffic.vitals.inpMs) parts.push(`INP ${Math.round(traffic.vitals.inpMs)}ms`);
    if (traffic.vitals.ttfbMs) parts.push(`TTFB ${Math.round(traffic.vitals.ttfbMs)}ms`);
    trafficKvs.push({
      label: "Vitals",
      value: `Vitals p75  ${parts.join(" · ")}`,
      layout: "subline",
      tone: (traffic.vitals.lcpMs ?? 0) > 2500 ? "warn" : "success",
    });
  }

  if (traffic.topPages.length > 0) {
    trafficKvs.push({ label: "", value: "", layout: "divider" });
    trafficKvs.push({ label: "TOP PAGES", value: "views · users", layout: "heading", tone: "muted" });
  }

  const pageRows: HostRow[] = traffic.topPages.slice(0, 8).map((p, idx) => ({
    id: `ph-page:${idx}:${p.path}`,
    primary: p.path,
    right: `${formatCompactNumber(p.views)} · ${formatCompactNumber(p.users)}u`,
    tone: idx === 0 ? "accent" : "normal",
    detail: {
      title: p.path,
      subtitle: `Top Page · ${projectName} (${traffic.windowLabel})`,
      meta: [
        { label: "Pageviews", value: String(p.views) },
        { label: "Unique Users", value: String(p.users) },
      ],
      body: `Route: ${p.path}\nPageviews (${traffic.windowLabel}): ${p.views.toLocaleString("en-US")}\nUnique visitors: ${p.users.toLocaleString("en-US")}`,
      copyText: p.path,
      url: `${projectBaseUrl}/web`,
    },
  }));

  const trafficWidget: CustomWidget = {
    id: "posthog-traffic",
    pluginId: "posthog",
    title: "TRAFFIC & VITALS",
    subtitle: `${projectName} · ${traffic.windowLabel}`,
    defaultTab,
    priority: 10,
    meters: trafficMeters,
    keyValues: trafficKvs,
    rows: pageRows,
  };

  // ── CARD 2: LIVE GEO & EVENTS (PIXEL WORLD MAP) ────────────────────────────
  const maxGeo = Math.max(1, ...geoClusters.map((g) => g.events));
  const mapPoints: WorldMapPoint[] = geoClusters.slice(0, 20).map((g) => ({
    lat: g.lat,
    lon: g.lon,
    intensity: 0.3 + (g.events / maxGeo) * 0.7,
    tone: g.events / maxGeo > 0.6 ? "warn" : "accent",
    label: `${g.country} (${g.events})`,
  }));

  const topCountriesStr = [...new Set(geoClusters.map((g) => g.country).filter(Boolean))]
    .slice(0, 5)
    .join(", ");

  const eventRows: HostRow[] = recentEvents.slice(0, 12).map((ev) => {
    const tsMs = Date.parse(ev.timestamp);
    const path = ev.url ? cleanPathFromUrl(ev.url) : "";
    const isException = ev.event === "$exception";
    const isCustom = !ev.event.startsWith("$");
    const tone: HostRow["tone"] = isException ? "danger" : isCustom ? "accent" : "normal";
    return {
      id: `ph-ev:${ev.id}`,
      primary: ev.event,
      secondary: path || ev.distinctId.slice(0, 16),
      right: [ev.country || "", Number.isFinite(tsMs) ? formatAge(tsMs) : ""].filter(Boolean).join(" · "),
      tone,
      detail: {
        title: `Event · ${ev.event}`,
        subtitle: `${projectName} · distinct_id: ${ev.distinctId}`,
        meta: [
          ...(ev.timestamp ? [{ label: "Time", value: ev.timestamp }] : []),
          ...(ev.country ? [{ label: "Country", value: ev.country }] : []),
          ...(ev.url ? [{ label: "URL", value: ev.url }] : []),
        ],
        body: ev.propertiesJson || `Event: ${ev.event}\nUser: ${ev.distinctId}\nURL: ${ev.url || "—"}`,
        copyText: ev.propertiesJson || ev.event,
        url: `${projectBaseUrl}/activity/explore`,
      },
    };
  });

  const geoEventsWidget: CustomWidget = {
    id: "posthog-geo-events",
    pluginId: "posthog",
    title: "LIVE GEO & EVENTS",
    subtitle: `${recentEvents.length} recent`,
    defaultTab,
    priority: 20,
    canvas:
      mapPoints.length > 0
        ? {
            width: 48,
            height: 20,
            caption: topCountriesStr ? `Visitors · ${topCountriesStr}` : "Live visitor map",
            legend: `${geoClusters.length} regions`,
            worldMap: { points: mapPoints },
          }
        : undefined,
    rows: eventRows,
  };

  // ── CARD 3: ERRORS & FEATURE FLAGS ─────────────────────────────────────────
  const errFlagRows: HostRow[] = [];
  const errKvs: NonNullable<CustomWidget["keyValues"]> = [];

  if (errors.length > 0) {
    errKvs.push({ label: "EXCEPTIONS", value: `${errors.length} groups (${traffic.windowLabel})`, layout: "heading", tone: "danger" });
  } else {
    errKvs.push({ label: "Exceptions", value: `0 crashes in last ${traffic.windowLabel}`, tone: "success" });
  }

  for (const err of errors.slice(0, 7)) {
    const lastMs = Date.parse(err.lastSeen);
    errFlagRows.push({
      id: `ph-err:${err.type}:${err.message.slice(0, 24)}`,
      primary: `${err.type}: ${err.message}`,
      right: `${err.count}x · ${err.users}u${Number.isFinite(lastMs) ? ` · ${formatAge(lastMs)}` : ""}`,
      tone: "danger",
      detail: {
        title: err.type || "$exception",
        subtitle: `${err.count} occurrences · ${err.users} affected user${err.users === 1 ? "" : "s"}`,
        meta: [
          ...(err.url ? [{ label: "URL", value: err.url }] : []),
          ...(err.browser ? [{ label: "Browser", value: err.browser }] : []),
          ...(err.lastSeen ? [{ label: "Last seen", value: err.lastSeen }] : []),
        ],
        body: [err.message, err.stack ? `\nStack:\n${err.stack}` : ""].filter(Boolean).join("\n"),
        copyText: `${err.type}: ${err.message}\n${err.stack || ""}`.trim(),
        url: `${projectBaseUrl}/error_tracking`,
      },
    });

    if (err.count >= 3 || (Number.isFinite(lastMs) && Date.now() - lastMs < 6 * 3600_000)) {
      attention.push({
        id: `posthog-err:${err.type}:${err.message.slice(0, 24)}`,
        severity: err.count >= 10 ? "critical" : "high",
        category: "custom",
        title: `PostHog error (${err.count}x): ${err.type}`,
        subtitle: `${err.message.slice(0, 72)} · ${projectName}`,
        host: localHost,
        pluginId: "posthog",
        sinceMs: Number.isFinite(lastMs) ? lastMs : undefined,
        action: {
          id: "open_url",
          pluginId: "posthog",
          label: "Open Error Tracking",
          args: { url: `${projectBaseUrl}/error_tracking` },
        },
      });
    }
  }

  if (flags.length > 0) {
    if (errFlagRows.length === 0) {
      errKvs.push({ label: "", value: "", layout: "divider" });
      errKvs.push({ label: "FEATURE FLAGS", value: `${flags.filter((f) => f.active).length}/${flags.length} on`, layout: "heading", tone: "muted" });
    }
    for (const f of flags.slice(0, 8)) {
      const pct = typeof f.rollout_percentage === "number" ? `${f.rollout_percentage}%` : f.active ? "ON" : "OFF";
      errFlagRows.push({
        id: `ph-flag:${f.key}`,
        primary: `FLAG  ${f.key}`,
        secondary: f.name && f.name !== f.key ? f.name : undefined,
        right: pct,
        tone: f.active ? "success" : "muted",
        detail: {
          title: `Feature Flag · ${f.key}`,
          subtitle: f.active ? `Active (${pct})` : "Disabled",
          body: `${f.name || f.key}\nKey: ${f.key}\nStatus: ${f.active ? "Enabled" : "Disabled"}\nRollout: ${pct}`,
          copyText: f.key,
          url: `${projectBaseUrl}/feature_flags${f.id ? `/${f.id}` : ""}`,
        },
      });
    }
  }

  const errorsFlagsWidget: CustomWidget = {
    id: "posthog-errors-flags",
    pluginId: "posthog",
    title: "ERRORS & FLAGS",
    subtitle: `${errors.length} errs · ${flags.filter((f) => f.active).length} flags`,
    defaultTab,
    priority: 30,
    keyValues: errKvs,
    rows: errFlagRows,
  };

  return {
    widgets: [trafficWidget, geoEventsWidget, errorsFlagsWidget],
    attention,
  };
}

export const posthogPlugin = definePlugin({
  id: "posthog",
  name: "PostHog Analytics, Geo & Errors",
  version: "0.1.0",
  kind: "custom-widget",
  scope: "account",
  description: "PostHog HogQL traffic & Web Vitals curves, live visitor world map, event stream, error tracking, and feature flags",
  pollIntervalMs: 180_000,
  detect(ctx) {
    return resolvePostHogKey(ctx.config ?? {}).length > 0;
  },
  async collect(ctx): Promise<PluginCollectResult> {
    const cfg = ctx.config ?? {};
    const apiKey = resolvePostHogKey(cfg);
    const defaultTab =
      typeof cfg["tab"] === "string" && cfg["tab"].trim() ? cfg["tab"].trim().toLowerCase() : "posthog";
    if (!apiKey) {
      return {
        customWidgets: [
          {
            id: "posthog-traffic",
            pluginId: "posthog",
            title: "POSTHOG",
            defaultTab,
            priority: 10,
            error: "Set POSTHOG_API_KEY or [posthog] api_key in config.toml",
          },
        ],
      };
    }

    const host = resolvePostHogHost(cfg);
    const winRaw = String(cfg["window"] || "7d").toLowerCase();
    const days = winRaw === "24h" || winRaw === "1d" ? 1 : winRaw === "30d" ? 30 : 7;
    const windowLabel = days === 1 ? "24h" : `${days}d`;
    const bucketFn = days === 1 ? "toStartOfHour(timestamp)" : "toStartOfDay(timestamp)";

    try {
      const proj = await resolveProjectId(host, apiKey, cfg);

      const [totalsQ, trendQ, pagesQ, vitalsQ, geoQ, eventsQ, errorsQ, flagsResp] = await Promise.all([
        posthogHogql(
          host,
          proj.id,
          apiKey,
          `SELECT count(DISTINCT distinct_id) AS users, countIf(event = '$pageview') AS views, count() AS total FROM events WHERE timestamp >= now() - INTERVAL ${days} DAY`,
          "tb_totals",
        ).catch(() => null),
        posthogHogql(
          host,
          proj.id,
          apiKey,
          `SELECT ${bucketFn} AS bucket, countIf(event = '$pageview') AS views FROM events WHERE timestamp >= now() - INTERVAL ${days} DAY GROUP BY bucket ORDER BY bucket ASC`,
          "tb_trend",
        ).catch(() => null),
        posthogHogql(
          host,
          proj.id,
          apiKey,
          `SELECT coalesce(properties.$pathname, properties.$current_url, '/') AS path, count() AS views, count(DISTINCT distinct_id) AS users FROM events WHERE event = '$pageview' AND timestamp >= now() - INTERVAL ${days} DAY GROUP BY path ORDER BY views DESC LIMIT 8`,
          "tb_pages",
        ).catch(() => null),
        posthogHogql(
          host,
          proj.id,
          apiKey,
          `SELECT quantile(0.75)(toFloat(properties.$web_vitals_LCP_value)) AS lcp, quantile(0.75)(toFloat(properties.$web_vitals_INP_value)) AS inp, quantile(0.75)(toFloat(properties.$web_vitals_TTFB_value)) AS ttfb FROM events WHERE event = '$web_vitals' AND timestamp >= now() - INTERVAL ${days} DAY`,
          "tb_vitals",
        ).catch(() => null),
        posthogHogql(
          host,
          proj.id,
          apiKey,
          `SELECT properties.$geoip_country_code AS cc, round(toFloat(properties.$geoip_latitude), 1) AS lat, round(toFloat(properties.$geoip_longitude), 1) AS lon, count() AS n FROM events WHERE timestamp >= now() - INTERVAL ${days} DAY AND properties.$geoip_latitude IS NOT NULL AND properties.$geoip_longitude IS NOT NULL GROUP BY cc, lat, lon ORDER BY n DESC LIMIT 20`,
          "tb_geo",
        ).catch(() => null),
        posthogHogql(
          host,
          proj.id,
          apiKey,
          `SELECT uuid, event, timestamp, distinct_id, properties.$current_url, properties.$geoip_country_code FROM events WHERE timestamp >= now() - INTERVAL ${days} DAY AND event NOT IN ('$pageleave', '$autocapture', '$web_vitals') ORDER BY timestamp DESC LIMIT 14`,
          "tb_events",
        ).catch(() => null),
        posthogHogql(
          host,
          proj.id,
          apiKey,
          `SELECT coalesce(properties.$exception_type, 'Error') AS typ, coalesce(properties.$exception_message, 'Unknown error') AS msg, count() AS n, count(DISTINCT distinct_id) AS users, max(timestamp) AS last_seen, any(properties.$current_url) AS url, any(properties.$browser) AS browser FROM events WHERE event = '$exception' AND timestamp >= now() - INTERVAL ${days} DAY GROUP BY typ, msg ORDER BY n DESC LIMIT 8`,
          "tb_errors",
        ).catch(() => null),
        fetch(`${host}/api/projects/${encodeURIComponent(proj.id)}/feature_flags/?limit=15`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(6000),
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ results?: PostHogFlag[] }>) : null))
          .catch(() => null),
      ]);

      const tRow = totalsQ?.results?.[0] ?? [0, 0, 0];
      const series = (trendQ?.results ?? []).map((r) => Number(r[1] ?? 0));
      const vitRow = vitalsQ?.results?.[0];
      const vitals =
        vitRow && (Number(vitRow[0]) > 0 || Number(vitRow[1]) > 0 || Number(vitRow[2]) > 0)
          ? {
              lcpMs: Number(vitRow[0]) > 0 ? Number(vitRow[0]) : null,
              inpMs: Number(vitRow[1]) > 0 ? Number(vitRow[1]) : null,
              ttfbMs: Number(vitRow[2]) > 0 ? Number(vitRow[2]) : null,
            }
          : undefined;

      const traffic: PostHogTrafficData = {
        windowLabel,
        uniqueUsers: Number(tRow[0] ?? 0),
        pageviews: Number(tRow[1] ?? 0),
        totalEvents: Number(tRow[2] ?? 0),
        series,
        axisLabels: days === 1 ? ["24h", "18h", "12h", "6h", "now"] : [`${days}d`, "", "mid", "now"],
        topPages: (pagesQ?.results ?? []).map((r) => ({
          path: cleanPathFromUrl(String(r[0] ?? "/")),
          views: Number(r[1] ?? 0),
          users: Number(r[2] ?? 0),
        })),
        vitals,
      };

      const geoClusters: PostHogGeoCluster[] = (geoQ?.results ?? [])
        .map((r) => ({
          country: String(r[0] ?? ""),
          lat: Number(r[1]),
          lon: Number(r[2]),
          events: Number(r[3] ?? 0),
        }))
        .filter((g) => Number.isFinite(g.lat) && Number.isFinite(g.lon));

      const recentEvents: PostHogEventRow[] = (eventsQ?.results ?? []).map((r, i) => ({
        id: String(r[0] ?? `ev-${i}`),
        event: String(r[1] ?? "event"),
        timestamp: String(r[2] ?? ""),
        distinctId: String(r[3] ?? ""),
        url: r[4] ? String(r[4]) : undefined,
        country: r[5] ? String(r[5]) : undefined,
      }));

      const errors: PostHogErrorGroup[] = (errorsQ?.results ?? []).map((r) => ({
        type: String(r[0] ?? "Error"),
        message: String(r[1] ?? ""),
        count: Number(r[2] ?? 0),
        users: Number(r[3] ?? 0),
        lastSeen: String(r[4] ?? ""),
        url: r[5] ? String(r[5]) : undefined,
        browser: r[6] ? String(r[6]) : undefined,
      }));

      const flags = flagsResp?.results ?? [];

      lastPostHogSummary = {
        updatedAt: Date.now(),
        project: proj,
        traffic,
        geoCount: geoClusters.length,
        errors,
        activeFlags: flags.filter((f) => f.active).map((f) => f.key),
      };

      const { widgets, attention } = buildPostHogDashboard(
        proj.name,
        proj.id,
        host,
        traffic,
        geoClusters,
        recentEvents,
        errors,
        flags,
        ctx.host,
        defaultTab,
      );
      return { customWidgets: widgets, attention };
    } catch (err) {
      return {
        customWidgets: [
          {
            id: "posthog-traffic",
            pluginId: "posthog",
            title: "TRAFFIC & VITALS",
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
      description: "Open PostHog dashboard URL in browser",
      run: async (_ctx, args) => {
        if (typeof args["url"] === "string") return openExternalUrl(args["url"]);
        return { ok: false, message: "Missing URL" };
      },
    },
  },
  mcpTools: [
    {
      name: "summary",
      description: "Cached PostHog traffic, active users, top pages, Web Vitals, geo clusters, and active feature flags",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => lastPostHogSummary ?? { error: "PostHog not yet collected" },
    },
    {
      name: "errors",
      description: "Recent grouped PostHog $exception errors with occurrence counts and URLs",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => (lastPostHogSummary ? lastPostHogSummary["errors"] : { error: "PostHog not yet collected" }),
    },
    {
      name: "query",
      description: "Run a read-only HogQL query against the configured PostHog project",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: { hogql: { type: "string", description: "Read-only HogQL SELECT query" } },
        required: ["hogql"],
      },
      run: async (ctx, args) => {
        const cfg = ctx.config ?? {};
        const apiKey = resolvePostHogKey(cfg);
        if (!apiKey) return { error: "Missing PostHog API key" };
        const host = resolvePostHogHost(cfg);
        const proj = await resolveProjectId(host, apiKey, cfg);
        const sql = String(args["hogql"] || "").trim();
        if (!/^select\b/i.test(sql)) return { error: "Only read-only SELECT HogQL queries are allowed" };
        return posthogHogql(host, proj.id, apiKey, sql, "tb_mcp_query");
      },
    },
  ],
});
