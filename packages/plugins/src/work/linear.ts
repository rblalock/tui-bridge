import {
  definePlugin,
  openExternalUrl,
  type WorkItem,
  type WorkLane,
} from "@tui-bridge/sdk";

function getToken(config: Record<string, unknown>): string {
  const fromCfg = typeof config["token"] === "string" ? config["token"].trim() : "";
  return fromCfg || (process.env["LINEAR_API_KEY"] || "").trim();
}

export const linearPlugin = definePlugin({
  id: "work-linear",
  name: "Linear Inbox",
  version: "0.1.0",
  description: "Optional opt-in Linear unread inbox notifications",
  kind: "work-source",
  scope: "account",
  pollIntervalMs: 45_000,
  configHint: "Set [linear] token in config.toml or LINEAR_API_KEY env var",

  detect(ctx) {
    // Opt-in only: must explicitly set `[linear] enabled = true` in ~/.config/tui-bridge/config.toml
    return ctx.config["enabled"] === true && Boolean(getToken(ctx.config));
  },

  async collect(ctx) {
    const token = getToken(ctx.config);
    if (!token) return { workLanes: [] };

    const query = `query {
      notifications(first: 15) {
        nodes {
          id
          type
          readAt
          ... on IssueNotification {
            issue {
              identifier
              title
              url
            }
          }
        }
      }
    }`;

    try {
      const resp = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: token,
        },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) throw new Error(`Linear HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        data?: { notifications?: { nodes?: Array<Record<string, unknown>> } };
      };
      const nodes = json.data?.notifications?.nodes ?? [];
      const items: WorkItem[] = [];
      for (const n of nodes) {
        if (n["readAt"]) continue;
        const issue = n["issue"] as Record<string, unknown> | undefined;
        if (!issue) continue;
        const ident = String(issue["identifier"] || "");
        const title = String(issue["title"] || "Notification");
        const url = String(issue["url"] || "https://linear.app/inbox");
        items.push({
          id: String(n["id"] || ident),
          title: ident ? `${ident} · ${title}` : title,
          meta: String(n["type"] || "unread"),
          url,
          badge: "UNREAD",
          tone: "accent",
          attention: true,
          actions: [
            {
              id: "open",
              pluginId: "work-linear",
              label: "Open in Linear",
              args: { url },
              mutating: true,
            },
          ],
        });
      }

      const lane: WorkLane = {
        id: "linear",
        pluginId: "work-linear",
        title: "LINEAR",
        subtitle: `${items.length} unread`,
        priority: 35,
        items,
        emptyHint: "Inbox clear",
        fallbackUrl: "https://linear.app/inbox",
        collapsible: true,
      };
      return { workLanes: [lane] };
    } catch (err) {
      return {
        workLanes: [
          {
            id: "linear",
            pluginId: "work-linear",
            title: "LINEAR",
            priority: 35,
            items: [],
            emptyHint: "Linear unavailable",
            fallbackUrl: "https://linear.app/inbox",
            error: err instanceof Error ? err.message : String(err),
            collapsible: true,
          },
        ],
      };
    }
  },

  actions: {
    open: {
      id: "open",
      description: "Open a Linear issue URL",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || "https://linear.app/inbox"));
      },
    },
  },
});
