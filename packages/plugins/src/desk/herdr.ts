import {
  definePlugin,
  safeExec,
  type HostSection,
} from "@tui-bridge/sdk";
import {
  hasHerdrAppRunning,
  listHerdrMachines,
  listHerdrSpaces,
  listHerdrTemplates,
  listHerdrTerminals,
  resolveHerdrCoreBin,
} from "../agents/herdr.ts";

async function getHerdrCoreVersion(bin: string): Promise<string> {
  const res = await safeExec(bin, ["--version"], { timeoutMs: 1500 });
  if (!res.ok) return "";
  const m = res.stdout.match(/(\d+\.\d+\.\d+)/);
  return m?.[1] || res.stdout.trim();
}

export const deskHerdrPlugin = definePlugin({
  id: "desk-herdr",
  name: "Herdr Core & Machines",
  version: "1.0.0",
  description:
    "Live herdr-core (hc) runtime status, connected remote machines & version drift, herdr-app spaces, and configured agent templates",
  kind: "host-source",
  scope: "machine",
  pollIntervalMs: 12_000,

  async detect() {
    return resolveHerdrCoreBin() !== null;
  },

  async collect(ctx) {
    const bin = resolveHerdrCoreBin();
    if (!bin) return {};

    const [version, lsData, machines, templates, spaces] = await Promise.all([
      getHerdrCoreVersion(bin),
      listHerdrTerminals(false),
      listHerdrMachines(),
      listHerdrTemplates(),
      listHerdrSpaces(),
    ]);

    const appUp = hasHerdrAppRunning();
    const totalTabs = spaces.reduce((acc, s) => acc + (s.tabs?.length ?? 0), 0);
    const connectedCount = machines.filter((m) => m.state === "connected").length;
    const distinctVersions = new Set(
      [version, ...machines.map((m) => m.version || "")].filter(Boolean),
    );
    const hasDrift = distinctVersions.size > 1;

    const keyValues: NonNullable<HostSection["keyValues"]> = [
      {
        label: "HERDR CORE",
        value: `hc ${version || "live"} · ${lsData.terminals.length} live${lsData.hiddenFinished > 0 ? ` · ${lsData.hiddenFinished} finished` : ""}`,
        tone: "normal",
        layout: "hero",
      },
      {
        label: "DESKTOP",
        value: appUp
          ? `herdr-app · ${spaces.length} ${spaces.length === 1 ? "space" : "spaces"} · ${totalTabs} ${totalTabs === 1 ? "tab" : "tabs"}`
          : "herdr-app not open (headless hc)",
        tone: appUp ? "success" : "muted",
        layout: "subline",
      },
    ];

    if (machines.length > 0) {
      keyValues.push(
        { label: "", value: "", layout: "divider" },
        {
          label: "HC MACHINES",
          value: hasDrift ? `${connectedCount}/${machines.length} · VERSION DRIFT` : `${connectedCount}/${machines.length} ONLINE`,
          tone: hasDrift ? "warn" : connectedCount === machines.length ? "success" : "warn",
          layout: "heading",
        },
      );
    }

    const rows: NonNullable<HostSection["rows"]> = [];
    for (const m of machines) {
      const online = m.state === "connected";
      const verTag = m.version ? `v${m.version}` : "";
      const drift = Boolean(version && m.version && m.version !== version);
      rows.push({
        id: `hc-machine:${m.name}`,
        primary: m.name,
        secondary: [m.target || m.host, verTag, drift ? `local v${version}` : ""].filter(Boolean).join(" · "),
        right: online ? (drift ? "DRIFT" : "UP") : m.state.toUpperCase(),
        tone: !online ? "danger" : drift ? "warn" : "success",
      });
    }

    for (const tpl of templates.slice(0, 6)) {
      rows.push({
        id: `hc-tpl:${tpl.name}`,
        primary: `tpl:${tpl.name}`,
        secondary: tpl.description || tpl.command || (tpl.argv ?? []).join(" "),
        right: "TEMPLATE",
        tone: "accent",
      });
    }

    return {
      hostSections: [
        {
          id: `herdr:${ctx.host}`,
          pluginId: "desk-herdr",
          host: ctx.host,
          title: "HERDR",
          subtitle: machines.length > 0 ? `${connectedCount} remote · ${lsData.terminals.length} live` : `${lsData.terminals.length} live`,
          priority: 26,
          keyValues,
          rows,
        },
      ],
    };
  },
});
