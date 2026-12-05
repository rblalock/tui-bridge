import {
  definePlugin,
  openExternalUrl,
  safeExec,
  type HostSection,
} from "@tui-bridge/sdk";
import {
  collectRexListeningPorts,
  listRexClients,
  listRexSessionsAndBlocks,
} from "../agents/rex.ts";

interface RexStatusSummary {
  version: string;
  sessions: number;
  tailscale: string;
  endpoint: string;
}

async function getLocalRexStatus(): Promise<RexStatusSummary | null> {
  const res = await safeExec("rex", ["server", "status", "--autostart=false"], { timeoutMs: 2000 });
  if (!res.ok) return null;
  const out = res.stdout;
  const pick = (key: string) => {
    const m = out.match(new RegExp(`^${key}:\\s*(.+)$`, "mi"));
    return m?.[1]?.trim() || "";
  };
  return {
    version: pick("version") || "1.x",
    sessions: Number(pick("sessions") || "0") || 0,
    tailscale: pick("tailscale") || "disabled",
    endpoint: pick("endpoint") || "local",
  };
}

export const deskRexPlugin = definePlugin({
  id: "desk-rex",
  name: "Rex Server & Dev Ports",
  version: "1.0.0",
  description:
    "Live Superlogical Rex server status, connected clients (Mac/CLI), sessions, and clickable listening dev-server ports",
  kind: "host-source",
  scope: "machine",
  pollIntervalMs: 12_000,

  async detect() {
    const which = await safeExec("which", ["rex"], { timeoutMs: 1500 });
    if (!which.ok) return false;
    const status = await getLocalRexStatus();
    return status !== null;
  },

  async collect(ctx) {
    const [status, clients, sessions, ports] = await Promise.all([
      getLocalRexStatus(),
      listRexClients(),
      listRexSessionsAndBlocks(),
      collectRexListeningPorts(ctx.host),
    ]);
    if (!status) return {};

    const appClients = clients.filter((c) => c.kind === "app");
    const tsRunning = status.tailscale.toLowerCase().startsWith("running");
    const tsLabel = tsRunning
      ? status.tailscale.replace(/^running\s*·\s*/i, "").trim()
      : "local unix";

    const keyValues: NonNullable<HostSection["keyValues"]> = [
      {
        label: "SERVER",
        value: `rex ${status.version} · ${sessions.length} ${sessions.length === 1 ? "session" : "sessions"}`,
        tone: "normal",
        layout: "hero",
      },
      {
        label: "CLIENTS",
        value:
          appClients.length > 0
            ? appClients.map((c) => `${c.name} ${c.platform}${c.label ? ` (${c.label})` : ""}`).join(", ")
            : `${clients.length} connected`,
        tone: appClients.length > 0 ? "success" : "muted",
        layout: "subline",
      },
      { label: "", value: "", layout: "divider" },
      {
        label: "REX TAILSCALE",
        value: tsRunning ? "UP" : "LOCAL",
        tone: tsRunning ? "success" : "muted",
        layout: "heading",
      },
      {
        label: "ENDPOINT",
        value: tsLabel,
        tone: "normal",
        layout: "subline",
      },
    ];

    const rows: NonNullable<HostSection["rows"]> = [];
    if (ports.length > 0) {
      keyValues.push({ label: "", value: "", layout: "divider" });
      keyValues.push({
        label: "LISTENING PORTS",
        value: `${ports.length} live`,
        tone: "accent",
        layout: "heading",
      });
      for (const p of ports.slice(0, 8)) {
        rows.push({
          id: `port:${p.blockId}:${p.port}`,
          primary: `:${p.port}  ${p.processName}`,
          secondary: p.sessionLabel || undefined,
          right: "OPEN",
          tone: "success",
          actions: [
            {
              id: "open_port",
              pluginId: "desk-rex",
              label: `Open :${p.port}`,
              host: ctx.host,
              args: { url: p.url },
            },
          ],
        });
      }
    } else if (sessions.length > 0) {
      keyValues.push({ label: "", value: "", layout: "divider" });
      keyValues.push({
        label: "SESSIONS",
        value: `${sessions.length} active`,
        tone: "muted",
        layout: "heading",
      });
      for (const s of sessions.slice(0, 6)) {
        rows.push({
          id: `sess:${s.sessionId}`,
          primary: s.sessionLabel || s.sessionId.slice(0, 18),
          right: `${s.blocks.length} ${s.blocks.length === 1 ? "block" : "blocks"}`,
          tone: "normal",
        });
      }
    }

    const section: HostSection = {
      id: `rex:${ctx.host}`,
      pluginId: "desk-rex",
      host: ctx.host,
      title: "REX",
      subtitle: `${ports.length} ${ports.length === 1 ? "port" : "ports"} · ${appClients.length || clients.length} client${(appClients.length || clients.length) === 1 ? "" : "s"}`,
      priority: 25,
      keyValues,
      rows,
    };

    return { hostSections: [section] };
  },

  actions: {
    open_port: {
      id: "open_port",
      description: "Open a Rex listening dev-server port via `rex open` (auto-forwards localhost to remote Rex client)",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        const url = String(args["url"] || "").trim();
        if (!url) return { ok: false, message: "Missing url" };
        return openExternalUrl(url, { preferRex: true });
      },
    },
  },
});
