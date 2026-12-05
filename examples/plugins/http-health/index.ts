// Drop-in TUI Bridge example plugin: HTTP endpoint uptime & latency monitor.
// Install: tui-bridge plugin install ./examples/plugins/http-health
// Config (~/.config/tui-bridge/config.toml):
//   [http-health]
//   urls = ["https://api.example.com/health", "https://status.example.com"]
//   timeout_ms = 4000

interface Ctx {
  host: string;
  config: Record<string, unknown>;
  nowMs: () => number;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

interface ProbeResult {
  url: string;
  label: string;
  ok: boolean;
  status: number;
  latencyMs: number;
  error?: string;
}

function configuredUrls(cfg: Record<string, unknown>): string[] {
  const fromCfg = Array.isArray(cfg["urls"])
    ? cfg["urls"].filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
    : [];
  if (fromCfg.length > 0) return fromCfg.map((u) => u.trim());
  const fromEnv = (process.env["TUI_BRIDGE_HEALTH_URLS"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s));
  return fromEnv;
}

function shortLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return rawUrl;
  }
}

async function probeUrl(url: string, timeoutMs: number): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const resp = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    return {
      url,
      label: shortLabel(url),
      ok: resp.ok,
      status: resp.status,
      latencyMs,
    };
  } catch (err) {
    return {
      url,
      label: shortLabel(url),
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const plugin = {
  id: "http-health",
  name: "HTTP Health Monitor",
  version: "0.1.0",
  description: "Monitors configured HTTP/HTTPS endpoints for uptime and latency",
  kind: "host-source" as const,
  scope: "account" as const,
  pollIntervalMs: 30_000,

  async detect(ctx: Ctx) {
    return configuredUrls(ctx.config).length > 0;
  },

  async collect(ctx: Ctx) {
    const urls = configuredUrls(ctx.config);
    if (urls.length === 0) return {};
    const timeoutMs =
      typeof ctx.config["timeout_ms"] === "number" && ctx.config["timeout_ms"] > 500
        ? ctx.config["timeout_ms"]
        : 4000;

    const results = await Promise.all(urls.slice(0, 12).map((u) => probeUrl(u, timeoutMs)));
    const upCount = results.filter((r) => r.ok).length;
    const down = results.filter((r) => !r.ok);

    return {
      hostSections: [
        {
          id: `${ctx.host}:http-health`,
          pluginId: "http-health",
          host: ctx.host,
          title: "HTTP HEALTH",
          subtitle: `${upCount}/${results.length} up`,
          priority: 45,
          rows: results.map((r, i) => ({
            id: `url-${i}`,
            primary: r.label,
            secondary: r.ok ? `HTTP ${r.status}` : r.error || `HTTP ${r.status}`,
            right: r.ok ? `${r.latencyMs}ms` : "DOWN",
            tone: r.ok ? ("success" as const) : ("danger" as const),
          })),
        },
      ],
      attention: down.map((r) => ({
        id: `http-health:${r.label}`,
        severity: "critical" as const,
        category: "host" as const,
        title: `Endpoint down: ${r.label}`,
        subtitle: r.error || `HTTP ${r.status}`,
        host: ctx.host,
        pluginId: "http-health",
        url: r.url,
      })),
    };
  },

  mcpTools: [
    {
      name: "check",
      description: "Probe all configured HTTP health endpoints immediately (or a specific URL)",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Optional single https:// URL to probe" },
        },
      },
      async run(ctx: Ctx, args: Record<string, unknown>) {
        const single = typeof args["url"] === "string" ? args["url"].trim() : "";
        const targets = single && /^https?:\/\//i.test(single) ? [single] : configuredUrls(ctx.config);
        const results = await Promise.all(targets.slice(0, 12).map((u) => probeUrl(u, 4000)));
        return { checked: results.length, up: results.filter((r) => r.ok).length, results };
      },
    },
  ],
};

export default plugin;
