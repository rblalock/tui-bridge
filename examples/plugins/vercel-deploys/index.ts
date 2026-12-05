// Drop-in TUI Bridge example plugin: Vercel Deployments lane + MCP tool.
// Install: tui-bridge plugin install ./examples/plugins/vercel-deploys
// Config (~/.config/tui-bridge/config.toml):
//   [vercel-deploys]
//   token = "vcp_..."      # or set VERCEL_TOKEN env var
//   team_id = "team_..."   # optional
//   limit = 8              # optional

interface Ctx {
  host: string;
  config: Record<string, unknown>;
  nowMs: () => number;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

interface VercelDeployment {
  uid: string;
  name: string;
  url?: string;
  state?: string;
  target?: string;
  created?: number;
  meta?: { githubCommitMessage?: string; githubCommitRef?: string };
}

function getToken(cfg: Record<string, unknown>): string {
  return String(cfg["token"] || process.env["VERCEL_TOKEN"] || "").trim();
}

async function fetchDeployments(cfg: Record<string, unknown>): Promise<VercelDeployment[]> {
  const token = getToken(cfg);
  if (!token) return [];
  const limit = typeof cfg["limit"] === "number" ? Math.max(1, Math.min(20, cfg["limit"])) : 8;
  const teamId = typeof cfg["team_id"] === "string" ? cfg["team_id"].trim() : "";
  const qs = new URLSearchParams({ limit: String(limit) });
  if (teamId) qs.set("teamId", teamId);

  const resp = await fetch(`https://api.vercel.com/v6/deployments?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(6000),
  });
  if (!resp.ok) {
    throw new Error(`Vercel API HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { deployments?: VercelDeployment[] };
  return data.deployments ?? [];
}

function toneForState(state: string): "success" | "warn" | "danger" | "muted" {
  if (state === "READY") return "success";
  if (state === "ERROR" || state === "CANCELED") return "danger";
  if (state === "BUILDING" || state === "INITIALIZING" || state === "QUEUED") return "warn";
  return "muted";
}

const plugin = {
  id: "vercel-deploys",
  name: "Vercel Deployments",
  version: "0.1.0",
  description: "Recent Vercel deployments with build status, failure alerts, and MCP summary",
  kind: "work-source" as const,
  scope: "account" as const,
  pollIntervalMs: 30_000,

  async detect(ctx: Ctx) {
    return getToken(ctx.config).length > 0;
  },

  async collect(ctx: Ctx) {
    try {
      const deploys = await fetchDeployments(ctx.config);
      const failed = deploys.filter((d) => d.state === "ERROR");
      return {
        workLanes: [
          {
            id: "vercel-deploys",
            pluginId: "vercel-deploys",
            title: "VERCEL",
            subtitle: `${deploys.length} recent`,
            priority: 45,
            items: deploys.map((d) => {
              const st = (d.state || "UNKNOWN").toUpperCase();
              const commit = d.meta?.githubCommitMessage?.split("\n")[0] || d.url || d.uid;
              const branch = d.meta?.githubCommitRef ? `${d.meta.githubCommitRef} · ` : "";
              const target = d.target === "production" ? "prod" : "preview";
              return {
                id: d.uid,
                title: `${d.name}: ${commit}`,
                meta: `${branch}${target} · ${st.toLowerCase()}`,
                badge: st === "READY" ? "OK" : st === "BUILDING" ? "BUILD" : st.slice(0, 5),
                tone: toneForState(st),
                attention: st === "ERROR",
                url: d.url ? `https://${d.url}` : undefined,
              };
            }),
            emptyHint: "No recent deployments",
          },
        ],
        attention: failed.slice(0, 3).map((d) => ({
          id: `vercel:${d.uid}`,
          severity: "high" as const,
          category: "work" as const,
          title: `Vercel deploy failed: ${d.name}`,
          subtitle: d.meta?.githubCommitMessage?.split("\n")[0] || d.uid,
          host: ctx.host,
          pluginId: "vercel-deploys",
          url: d.url ? `https://${d.url}` : undefined,
        })),
      };
    } catch (err) {
      return {
        workLanes: [
          {
            id: "vercel-deploys",
            pluginId: "vercel-deploys",
            title: "VERCEL",
            priority: 45,
            items: [],
            error: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  },

  mcpTools: [
    {
      name: "latest",
      description: "List the latest Vercel deployments and their statuses",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      async run(ctx: Ctx) {
        const deploys = await fetchDeployments(ctx.config);
        return {
          count: deploys.length,
          deployments: deploys.map((d) => ({
            id: d.uid,
            project: d.name,
            state: d.state,
            target: d.target,
            url: d.url ? `https://${d.url}` : undefined,
            branch: d.meta?.githubCommitRef,
            commit: d.meta?.githubCommitMessage?.split("\n")[0],
          })),
        };
      },
    },
  ],
};

export default plugin;
