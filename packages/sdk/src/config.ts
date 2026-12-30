import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseToml, type TomlValue } from "./toml.ts";
import type {
  BoardBackendKind,
  BoardChannelConfig,
  BoardChannelMode,
  BoardMirrorConfig,
  BoardWatcherConfig,
  BridgeConfig,
  CustomThemeConfig,
  PluginPlacementConfig,
  TabConfig,
  TabLayoutMode,
  UsageWindowKey,
} from "./types.ts";

export function configDir(): string {
  const base = process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config");
  return join(base, "tui-bridge");
}

export function cacheDir(): string {
  const base = process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache");
  return join(base, "tui-bridge");
}

export function stateDir(): string {
  const base = process.env["XDG_STATE_HOME"] || join(homedir(), ".local", "state");
  return join(base, "tui-bridge");
}

export function defaultSocketPath(): string {
  const uid = process.getuid?.() ?? 0;
  const dir = join(tmpdir(), `tui-bridge-${uid}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, "daemon.sock");
}

export function stableMachineId(name?: string): string {
  const host = name || hostname();
  const raw = `${host}:${process.platform}:${process.arch}`;
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

function asRecord(v: TomlValue | unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return {};
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

function readTomlFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return parseToml(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  try {
    const raw = readFileSync(path, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const cleaned = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eq = cleaned.indexOf("=");
      if (eq <= 0) continue;
      const key = cleaned.slice(0, eq).trim();
      let val = cleaned.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
  } catch {
    // ignore unreadable env file
  }
  return out;
}

export function loadConfig(explicitPath?: string): BridgeConfig {
  const cfgDir = configDir();
  const primaryPath = explicitPath || process.env["TUI_BRIDGE_CONFIG"] || join(cfgDir, "config.toml");
  const primary = readTomlFile(primaryPath);
  const envFile = readEnvFile(join(dirname(primaryPath), "env"));
  const readEnv = (key: string): string => (process.env[key] ?? envFile[key] ?? "").trim();

  const daemon = asRecord(primary["daemon"]);
  const mcp = asRecord(primary["mcp"]);
  const pluginsSection = asRecord(primary["plugins"]);

  const rawRole = asString(process.env["TUI_BRIDGE_ROLE"] || daemon["role"], "standalone");
  const role: BridgeConfig["role"] =
    rawRole === "hub" || rawRole === "spoke" ? rawRole : "standalone";

  const machineName = asString(
    process.env["TUI_BRIDGE_MACHINE"] || daemon["machine_name"] || daemon["machineName"],
    hostname(),
  );

  const port = asNumber(
    process.env["TUI_BRIDGE_PORT"] ? Number(process.env["TUI_BRIDGE_PORT"]) : daemon["port"],
    7742,
  );

  const bindHost = asString(
    process.env["TUI_BRIDGE_BIND"] || daemon["bind_host"] || daemon["bindHost"],
    "127.0.0.1",
  );

  const hubUrl = asString(
    process.env["TUI_BRIDGE_HUB"] || daemon["hub_url"] || daemon["hubUrl"],
    "",
  );

  const authToken = asString(
    process.env["TUI_BRIDGE_TOKEN"] || daemon["auth_token"] || daemon["authToken"],
    "",
  );

  const pluginConfigs: Record<string, Record<string, unknown>> = {};
  const placement: Record<string, PluginPlacementConfig> = {};

  // Merge primary top-level plugin configs ([work-todoist], [todoist], [github], [[calendar]], etc.)
  const aliases: Record<string, string> = {
    todoist: "work-todoist",
    linear: "work-linear",
    github: "work-github",
    calendar: "work-calendar",
    usage: "usage-aggregator",
  };

  const reservedTopLevel = new Set(["daemon", "mcp", "web", "plugins", "ui", "tabs", "theme", "themes", "board"]);

  const extractPlacement = (pluginId: string, tbl: Record<string, unknown>) => {
    const p: PluginPlacementConfig = { ...(placement[pluginId] || {}) };
    if (typeof tbl["tab"] === "string" && tbl["tab"].trim()) {
      p.tab = tbl["tab"].trim().toLowerCase();
    }
    if (typeof tbl["priority"] === "number" && Number.isFinite(tbl["priority"])) {
      p.priority = tbl["priority"];
    }
    if (typeof tbl["hidden"] === "boolean") {
      p.hidden = tbl["hidden"];
    }
    if (p.tab !== undefined || p.priority !== undefined || p.hidden !== undefined) {
      placement[pluginId] = p;
    }
  };

  for (const [key, val] of Object.entries(primary)) {
    if (reservedTopLevel.has(key)) continue;
    const mapped = aliases[key] || key;
    if (key === "calendar" && Array.isArray(val)) {
      pluginConfigs[mapped] = { ...(pluginConfigs[mapped] || {}), calendars: val };
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      pluginConfigs[mapped] = { ...(pluginConfigs[mapped] || {}), ...rec };
      extractPlacement(mapped, rec);
    }
  }

  // Also support [plugins.<id>] tables and [plugins.placement.<id>]
  const placementSection = asRecord(pluginsSection["placement"]);
  for (const [key, val] of Object.entries(placementSection)) {
    const mapped = aliases[key] || key;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      extractPlacement(mapped, val as Record<string, unknown>);
    }
  }

  for (const [key, val] of Object.entries(pluginsSection)) {
    if (key === "disabled" || key === "user_dirs" || key === "userDirs" || key === "placement") continue;
    const mapped = aliases[key] || key;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      pluginConfigs[mapped] = { ...(pluginConfigs[mapped] || {}), ...rec };
      extractPlacement(mapped, rec);
    }
  }

  // Parse [ui] defaults
  const uiSection = asRecord(primary["ui"]);
  const rawCmdMode = asString(uiSection["cmd_mode"] ?? uiSection["cmdMode"]).toLowerCase();
  const cmdMode =
    rawCmdMode === "board" || rawCmdMode === "live" || rawCmdMode === "lanes"
      ? "lanes"
      : rawCmdMode === "split" || rawCmdMode === "cards" || rawCmdMode === "graph" || rawCmdMode === "recent"
        ? rawCmdMode
        : undefined;
  const rawUsageWin = asString(uiSection["usage_window"] ?? uiSection["usageWindow"]).toLowerCase();
  const usageWindow: UsageWindowKey | undefined =
    rawUsageWin === "24h" || rawUsageWin === "7d" || rawUsageWin === "30d" || rawUsageWin === "90d"
      ? rawUsageWin
      : undefined;

  // Parse [[tabs]] definitions
  const rawTabs = Array.isArray(primary["tabs"]) ? primary["tabs"] : [];
  const tabs: TabConfig[] = [];
  for (const entry of rawTabs) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawId = asString(rec["id"] || rec["label"])
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!rawId) continue;
    const rawLayout = asString(rec["layout"], "auto").toLowerCase();
    const layout: TabLayoutMode =
      rawLayout === "columns" || rawLayout === "grid" || rawLayout === "rows" ? rawLayout : "auto";
    const pluginsList = asStringArray(rec["plugins"]).map((p) => aliases[p] || p);
    const cols =
      typeof rec["columns"] === "number" && Number.isFinite(rec["columns"])
        ? Math.max(1, Math.min(4, Math.round(rec["columns"])))
        : undefined;
    tabs.push({
      id: rawId,
      label: asString(rec["label"], rawId.toUpperCase()).trim() || rawId.toUpperCase(),
      plugins: pluginsList.length > 0 ? pluginsList : undefined,
      layout,
      columns: cols,
      hidden: rec["hidden"] === true ? true : undefined,
      exclusive: rec["exclusive"] === true ? true : undefined,
    });
  }

  // Parse custom themes from [themes.<name>] (and optional single [theme] shorthand)
  const themes: Record<string, CustomThemeConfig> = {};
  const parseThemeEntry = (slug: string, rec: Record<string, unknown>) => {
    const clean = slug
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!clean) return;
    const rawBase = asString(rec["base"]).toLowerCase();
    const base =
      rawBase === "obsidian" || rawBase === "midnight" || rawBase === "daylight" || rawBase === "omarchy"
        ? rawBase
        : undefined;
    const pick = (a: string, b?: string) => {
      const v = asString(rec[a] ?? (b ? rec[b] : undefined)).trim();
      return v || undefined;
    };
    themes[clean] = {
      name: clean,
      label: pick("label"),
      base,
      bg: pick("bg", "background"),
      panel: pick("panel", "surface"),
      panelFocus: pick("panel_focus", "panelFocus"),
      raised: pick("raised"),
      grid: pick("grid", "border"),
      white: pick("white", "heading"),
      text: pick("text", "foreground"),
      muted: pick("muted"),
      faint: pick("faint"),
      blue: pick("blue", "accent"),
      teal: pick("teal", "cyan"),
      green: pick("green", "success"),
      amber: pick("amber", "warn"),
      red: pick("red", "danger"),
      violet: pick("violet", "purple"),
      heatLow: pick("heat_low", "heatLow"),
      heatMid: pick("heat_mid", "heatMid"),
      heatHigh: pick("heat_high", "heatHigh"),
    };
  };

  const themesSection = asRecord(primary["themes"]);
  for (const [slug, val] of Object.entries(themesSection)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      parseThemeEntry(slug, val as Record<string, unknown>);
    }
  }
  const singleTheme = asRecord(primary["theme"]);
  if (Object.keys(singleTheme).length > 0) {
    const name = asString(singleTheme["name"], "custom");
    parseThemeEntry(name, singleTheme);
  }

  const userDirs = [
    join(cfgDir, "plugins"),
    ...asStringArray(pluginsSection["user_dirs"] ?? pluginsSection["userDirs"]),
  ];

  const boardSection = asRecord(primary["board"]);
  const xorSection = asRecord(pluginConfigs["xor"]);
  const rawBoardBackend = asString(
    process.env["TUI_BRIDGE_BOARD_BACKEND"] || boardSection["backend"],
    "auto",
  ).toLowerCase();
  const boardBackend: BoardBackendKind =
    rawBoardBackend === "sqlite" || rawBoardBackend === "xor" ? rawBoardBackend : "auto";
  const boardXorApiKey = asString(
    process.env["XOR_BOARD_KEY"] ||
      boardSection["xor_api_key"] ||
      boardSection["api_key"] ||
      xorSection["api_key"] ||
      xorSection["token"] ||
      process.env["XOR_KEY"],
    "",
  ).trim();
  const boardXorBaseUrl = asString(
    boardSection["xor_base_url"] ||
      boardSection["base_url"] ||
      xorSection["base_url"] ||
      process.env["XOR_BASE_URL"],
    "https://systemofreason.com",
  ).trim();

  const rawBoardChannels = Array.isArray(boardSection["channels"]) ? boardSection["channels"] : [];
  const boardChannels: BoardChannelConfig[] = [];
  for (const entry of rawBoardChannels) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const name = asString(rec["name"]).trim().toLowerCase().replace(/^#+/, "");
    if (!name) continue;
    const rawMode = asString(rec["mode"]).toLowerCase();
    const mode: BoardChannelMode | undefined =
      rawMode === "queue" || rawMode === "lounge" || rawMode === "log" ? rawMode : undefined;
    boardChannels.push({
      name,
      description: asString(rec["description"]).trim() || undefined,
      mode,
      autoDispatch: rec["auto_dispatch"] === true || rec["autoDispatch"] === true,
      requireProof: rec["require_proof"] === true || rec["requireProof"] === true ? true : undefined,
    });
  }

  const rawBoardWatchers = Array.isArray(boardSection["watchers"]) ? boardSection["watchers"] : [];
  const boardWatchers: BoardWatcherConfig[] = [];
  for (const entry of rawBoardWatchers) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawKind = asString(rec["target_kind"] ?? rec["targetKind"]).toLowerCase();
    const targetKind: BoardWatcherConfig["targetKind"] | null =
      rawKind === "rex" ||
      rawKind === "herdr" ||
      rawKind === "xor_agent" ||
      rawKind === "webhook" ||
      rawKind === "attention" ||
      rawKind === "spawn" ||
      rawKind === "capy"
        ? rawKind
        : null;
    const target = asString(rec["target"]).trim();
    if (!targetKind || !target) continue;
    const labelsRec = asRecord(rec["labels"]);
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(labelsRec)) {
      if (typeof v === "string") labels[k] = v;
    }
    const chList = asStringArray(rec["channels"]);
    const singleCh = asString(rec["channel"]).trim();
    if (singleCh && !chList.includes(singleCh)) chList.push(singleCh);
    const assignees = asStringArray(rec["assignees"]);
    const singleAssignee = asString(rec["assignee"]).trim();
    if (singleAssignee && !assignees.includes(singleAssignee)) assignees.push(singleAssignee);
    const participants = asStringArray(rec["participants"]);
    const singleParticipant = asString(rec["participant"]).trim();
    if (singleParticipant && !participants.includes(singleParticipant)) participants.push(singleParticipant);
    const ignoreMentions = asStringArray(rec["ignore_mentions"] ?? rec["ignoreMentions"]);
    const actors = asStringArray(rec["actors"]);
    const singleActor = asString(rec["actor"]).trim();
    if (singleActor && !actors.includes(singleActor)) actors.push(singleActor);
    const ignoreActors = asStringArray(rec["ignore_actors"] ?? rec["ignoreActors"]);
    const authTokenEnv = asString(rec["auth_token_env"] ?? rec["authTokenEnv"]).trim();
    const authToken =
      asString(rec["auth_token"] ?? rec["authToken"]).trim() ||
      (authTokenEnv ? readEnv(authTokenEnv) : "");
    const rawSigning = asString(rec["signing"]).trim().toLowerCase();
    const signing: BoardWatcherConfig["signing"] =
      rawSigning === "standard-webhooks" || rawSigning === "standard_webhooks" || rawSigning === "standardwebhooks"
        ? "standard-webhooks"
        : undefined;
    boardWatchers.push({
      name: asString(rec["name"], `${targetKind}:${target}`).trim(),
      events: asStringArray(rec["events"]),
      channels: chList.length > 0 ? chList : undefined,
      assignee: singleAssignee || undefined,
      assignees: assignees.length > 0 ? assignees : undefined,
      participant: singleParticipant || undefined,
      participants: participants.length > 0 ? participants : undefined,
      unassignedOnly:
        rec["unassigned_only"] === true || rec["unassignedOnly"] === true ? true : undefined,
      labels: Object.keys(labels).length > 0 ? labels : undefined,
      mention: asString(rec["mention"]).trim() || undefined,
      ignoreMentions: ignoreMentions.length > 0 ? ignoreMentions : undefined,
      actors: actors.length > 0 ? actors : undefined,
      ignoreActors: ignoreActors.length > 0 ? ignoreActors : undefined,
      targetKind,
      target,
      spawnHost: asString(rec["spawn_host"] ?? rec["spawnHost"]).trim() || undefined,
      spawnProject: asString(rec["spawn_project"] ?? rec["spawnProject"]).trim() || undefined,
      authToken: authToken || undefined,
      authHeader: asString(rec["auth_header"] ?? rec["authHeader"]).trim() || undefined,
      signing,
      promptTemplate: asString(rec["prompt_template"] ?? rec["promptTemplate"]).trim() || undefined,
      cooldownSec: Math.max(5, asNumber(rec["cooldown_sec"] ?? rec["cooldownSec"], 30)),
      maxHops:
        typeof rec["max_hops"] === "number" || typeof rec["maxHops"] === "number"
          ? Math.max(2, asNumber(rec["max_hops"] ?? rec["maxHops"], 8))
          : undefined,
      hopWindowSec:
        typeof rec["hop_window_sec"] === "number" || typeof rec["hopWindowSec"] === "number"
          ? Math.max(60, asNumber(rec["hop_window_sec"] ?? rec["hopWindowSec"], 1800))
          : undefined,
    });
  }

  const autopilotSection = asRecord(primary["autopilot"] ?? boardSection["autopilot"]);
  const rawApMode = asString(autopilotSection["mode"], "propose").toLowerCase();
  const autopilotMode: "propose" | "supervised" | "auto" =
    rawApMode === "supervised" || rawApMode === "auto" ? rawApMode : "propose";
  const boardAutopilot = {
    enabled: autopilotSection["enabled"] === true,
    mode: autopilotMode,
    maxReworkRate:
      typeof autopilotSection["max_rework_rate"] === "number" || typeof autopilotSection["maxReworkRate"] === "number"
        ? Math.min(1, Math.max(0.05, asNumber(autopilotSection["max_rework_rate"] ?? autopilotSection["maxReworkRate"], 0.3)))
        : 0.3,
    defaultBudgetMin: Math.max(
      1,
      asNumber(autopilotSection["default_budget_min"] ?? autopilotSection["defaultBudgetMin"], 30),
    ),
  };

  const mirrorSection = asRecord(boardSection["mirror"]);
  const boardMirror: BoardMirrorConfig = {
    enabled: mirrorSection["enabled"] !== false,
    minIntervalSec: Math.max(
      0,
      asNumber(mirrorSection["min_interval_sec"] ?? mirrorSection["minIntervalSec"], 600),
    ),
    maxChars: Math.max(
      80,
      Math.min(4000, asNumber(mirrorSection["max_chars"] ?? mirrorSection["maxChars"], 600)),
    ),
  };

  const rawCorsOrigins = asStringArray(daemon["cors_origins"] ?? daemon["corsOrigins"]);
  const webSection = asRecord(primary["web"]);
  const expandHome = (p: string): string =>
    p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
  const rawWebEnabled = process.env["TUI_BRIDGE_WEB_ENABLED"];
  const webEnabled =
    rawWebEnabled !== undefined
      ? /^(1|true|yes)$/i.test(rawWebEnabled.trim())
      : webSection["enabled"] === true;
  const webDistDir = asString(
    process.env["TUI_BRIDGE_WEB_DIST"] || webSection["dist_dir"] || webSection["distDir"],
    "",
  ).trim();
  const webTrustUsers = asStringArray(
    webSection["trust_tailscale_users"] ?? webSection["trustTailscaleUsers"],
  );
  const webMediaRoots = asStringArray(
    webSection["media_roots"] ?? webSection["mediaRoots"],
  ).map(expandHome);

  return {
    machineName,
    role,
    port,
    bindHost,
    socketPath: asString(process.env["TUI_BRIDGE_SOCKET"] || daemon["socket"], defaultSocketPath()),
    hubUrl,
    authToken,
    corsOrigins: rawCorsOrigins.length > 0 ? rawCorsOrigins : undefined,
    mcp: {
      enabled: mcp["enabled"] !== false,
      allowActions: asStringArray(mcp["allow_actions"] ?? mcp["allowActions"]),
      authToken: asString(
        process.env["TUI_BRIDGE_MCP_TOKEN"] || mcp["auth_token"] || mcp["authToken"],
        "",
      ),
      trustTailscaleUsers: asStringArray(
        mcp["trust_tailscale_users"] ?? mcp["trustTailscaleUsers"],
      ),
      trustTailscaleIps: asStringArray(
        mcp["trust_tailscale_ips"] ?? mcp["trustTailscaleIps"],
      ),
      tailscaleReadOnly:
        mcp["tailscale_read_only"] !== false && mcp["tailscaleReadOnly"] !== false,
    },
    web: {
      enabled: webEnabled,
      distDir: webDistDir ? expandHome(webDistDir) : undefined,
      trustTailscaleUsers: webTrustUsers.length > 0 ? webTrustUsers : undefined,
      tailscaleReadOnly:
        webSection["tailscale_read_only"] !== false && webSection["tailscaleReadOnly"] !== false,
      mediaRoots: webMediaRoots.length > 0 ? webMediaRoots : [homedir(), tmpdir()],
    },
    plugins: {
      disabled: asStringArray(pluginsSection["disabled"]),
      userDirs,
      config: pluginConfigs,
    },
    ui: {
      theme: asString(process.env["TUI_BRIDGE_THEME"] || uiSection["theme"]).trim() || undefined,
      cmdMode,
      usageWindow,
      defaultTab: asString(uiSection["default_tab"] ?? uiSection["defaultTab"]).trim().toLowerCase() || undefined,
      showSubAgents:
        typeof (uiSection["show_sub_agents"] ?? uiSection["showSubAgents"]) === "boolean"
          ? Boolean(uiSection["show_sub_agents"] ?? uiSection["showSubAgents"])
          : undefined,
      replaceDefaultTabs:
        uiSection["replace_default_tabs"] === true || uiSection["replaceDefaultTabs"] === true,
      tabs,
      placement,
      themes,
    },
    board: {
      enabled: boardSection["enabled"] !== false,
      backend: boardBackend,
      dbPath: asString(boardSection["db_path"] ?? boardSection["dbPath"]).trim() || undefined,
      xorBaseUrl: boardXorBaseUrl,
      xorApiKey: boardXorApiKey || undefined,
      xorProject: asString(boardSection["xor_project"] ?? boardSection["xorProject"], "board").trim() || "board",
      xorDb: asString(boardSection["xor_db"] ?? boardSection["xorDb"], "default").trim() || "default",
      syncIntervalMs: Math.max(
        5_000,
        asNumber(boardSection["sync_interval_ms"] ?? boardSection["syncIntervalMs"], 20_000),
      ),
      defaultLeaseSec: Math.max(
        30,
        asNumber(boardSection["default_lease_sec"] ?? boardSection["defaultLeaseSec"], 900),
      ),
      humanActor: asString(
        boardSection["human_actor"] ?? boardSection["humanActor"] ?? process.env["USER"],
        "human",
      ).trim(),
      channels: boardChannels.length > 0 ? boardChannels : undefined,
      watchers: boardWatchers.length > 0 ? boardWatchers : undefined,
      mirror: boardMirror,
      autopilot: boardAutopilot,
    },
  };
}
