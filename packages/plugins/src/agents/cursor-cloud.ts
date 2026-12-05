import {
  definePlugin,
  openExternalUrl,
  safeExec,
  type AgentItem,
  type AgentStatus,
} from "@tui-bridge/sdk";

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 30_000;
let cache: { at: number; live: AgentItem[]; recent: AgentItem[] } | null = null;

async function lookupCursorToken(config: Record<string, unknown>): Promise<string> {
  if (typeof config["token"] === "string" && config["token"].trim()) return config["token"].trim();
  if (process.env["CURSOR_API_KEY"]?.trim()) return process.env["CURSOR_API_KEY"].trim();
  const res = await safeExec(
    "secret-tool",
    ["lookup", "application", "agents", "purpose", "cursor-api"],
    { timeoutMs: 2000 },
  );
  return res.ok ? res.stdout.trim() : "";
}

export const cursorCloudPlugin = definePlugin({
  id: "agents-cursor",
  name: "Cursor Cloud",
  version: "0.1.0",
  description: "Live and recent Cursor Cloud background agents",
  kind: "agent-source",
  scope: "account",
  pollIntervalMs: 30_000,

  async detect(ctx) {
    const tok = await lookupCursorToken(ctx.config);
    return tok.startsWith("crsr_");
  },

  async collect(ctx) {
    const now = ctx.nowMs();
    if (cache && now - cache.at < CACHE_TTL_MS) {
      return { agents: cache.live, recentAgents: cache.recent };
    }
    const token = await lookupCursorToken(ctx.config);
    if (!token.startsWith("crsr_")) return { agents: [], recentAgents: [] };

    const live: AgentItem[] = [];
    const recent: AgentItem[] = [];
    try {
      const resp = await fetch("https://api.cursor.com/v1/agents?limit=32&includeArchived=false", {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) return { agents: [], recentAgents: [] };
      const payload = (await resp.json()) as { items?: Array<Record<string, unknown>> };
      for (const a of (payload.items ?? []).slice(0, 32)) {
        const sid = String(a["id"] || "").trim();
        if (!sid) continue;
        const st = String(a["status"] || "").toUpperCase();
        let status: AgentStatus = "done";
        let statusLabel = "RECENT";
        let isLive = false;
        let activity = "";
        if (st === "CREATING" || st === "RUNNING") {
          status = "working";
          statusLabel = "WORKING";
          activity = "Working";
          isLive = true;
        } else if (st === "ERROR") {
          status = "blocked";
          statusLabel = "ERROR";
          activity = "Run failed";
          isLive = true;
        }
        const since = Date.parse(String(a["updatedAt"] || a["createdAt"] || "")) || now;
        if (!isLive && now - since > RECENT_MS) continue;

        const repos = Array.isArray(a["repos"]) ? (a["repos"] as Array<Record<string, unknown>>) : [];
        const repoUrl = typeof repos[0]?.["url"] === "string" ? repos[0]["url"] : "";
        const workspace = repoUrl
          ? repoUrl.replace(/\/$/, "").split("/").pop()?.replace(/\.git$/, "") || "cursor"
          : "cursor";
        const href =
          typeof a["url"] === "string" && a["url"].includes("cursor.com/agents/")
            ? a["url"]
            : "";

        const latest =
          typeof a["summary"] === "string"
            ? a["summary"]
            : typeof a["description"] === "string"
              ? a["description"]
              : activity;

        const item: AgentItem = {
          id: `cursor-cloud:${sid}`,
          name: String(a["name"] || "Cursor Cloud").trim().slice(0, 100),
          kind: "cursor",
          kindLabel: "Cursor",
          workspace,
          host: "cloud",
          status,
          statusLabel,
          activity: activity || statusLabel,
          latest: latest.replace(/\s+/g, " ").trim().slice(0, 120),
          sinceMs: since,
          isRecent: !isLive,
          jump: href ? { kind: "url", url: href, sessionId: sid, workspace } : undefined,
          actions: href
            ? [
                {
                  id: "open",
                  pluginId: "agents-cursor",
                  label: "Open in Cursor",
                  args: { url: href },
                  mutating: true,
                },
              ]
            : undefined,
        };
        if (isLive) live.push(item);
        else recent.push(item);
      }
    } catch {
      // ignore network failure
    }

    cache = { at: now, live, recent };
    return { agents: live, recentAgents: recent };
  },

  actions: {
    open: {
      id: "open",
      description: "Open a Cursor Cloud agent URL",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || "https://cursor.com/agents"));
      },
    },
  },
});
