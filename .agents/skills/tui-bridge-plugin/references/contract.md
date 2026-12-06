# TUI Bridge Plugin Contract Reference

Self-contained TypeScript contract for drop-in and built-in TUI Bridge plugins. Canonical source in repo: `packages/sdk/src/types.ts`.

## `PluginManifest`

```ts
type PluginKind =
  | "agent-source"
  | "usage-source"
  | "work-source"
  | "host-source"
  | "custom-widget";

type PluginScope = "machine" | "account";

interface PluginManifest {
  id: string;                     // lowercase kebab-case, e.g. "work-vercel" (2-49 chars)
  name: string;                   // Human display name, e.g. "Vercel Deployments"
  version: string;                // Semver string, e.g. "0.1.0"
  description: string;            // One-line summary shown in PLUGINS tab & MCP
  kind: PluginKind;
  scope: PluginScope;             // "machine" = run on every spoke; "account" = hub-deduplicated
  pollIntervalMs: number;         // >= 1000ms (typical: 5_000 for local, 30_000-60_000 for APIs)
  configHint?: string;            // Optional hint shown if undetected
  detect?: (ctx: PluginContext) => Promise<boolean> | boolean;
  collect: (ctx: PluginContext) => Promise<PluginCollectResult> | PluginCollectResult;
  actions?: Record<string, PluginActionSpec>;
  mcpTools?: PluginMcpToolSpec[];
}
```

## `PluginContext`

Passed into `detect(ctx)`, `collect(ctx)`, `action.run(ctx, args)`, and `mcpTool.run(ctx, args)`:

```ts
interface PluginContext {
  host: string;                   // Current machine hostname (e.g. "dev-box")
  machineId: string;              // Stable machine identifier
  config: Record<string, unknown>;// Values from `[<plugin-id>]` in ~/.config/tui-bridge/config.toml
  globalConfig: unknown;          // Full parsed BridgeConfig
  cacheDir: string;               // Per-host cache directory (~/.cache/tui-bridge)
  stateDir: string;               // Persistent state directory (~/.local/state/tui-bridge)
  nowMs: () => number;            // Current epoch ms
  log: (level: "info" | "warn" | "error", msg: string) => void;
}
```

## `PluginCollectResult`

Return any combination of normalized fields:

```ts
interface PluginCollectResult {
  agents?: AgentItem[];
  recentAgents?: AgentItem[];
  bots?: BotItem[];
  workLanes?: WorkLane[];
  usage?: Partial<UsageSnapshot>;
  hostSections?: HostSection[];
  customWidgets?: CustomWidget[];
  attention?: AttentionItem[];
  machineMeta?: {
    cpuPct?: number;
    memPct?: number;
    batteryPct?: number | null;
    tailscaleIp?: string;
    tailscaleName?: string;
  };
}
```

## Normalized Data Shapes

### 1. `agent-source` (`AgentItem`, `BotItem`)

```ts
type AgentStatus = "review" | "blocked" | "working" | "idle" | "done" | "offline";

interface AgentItem {
  id: string;                     // Globally unique id (prefix with plugin/host)
  name: string;                   // Short card title (branch, task, session name)
  kind: string;                   // Provider slug ("claude", "codex", "devin", "custom")
  kindLabel: string;              // Display badge ("Claude", "Devin", "MyAgent")
  workspace: string;              // Repo or project name
  host: string;                   // Usually ctx.host (or "cloud")
  status: AgentStatus;            // "blocked" and "review" auto-promote to Attention Queue
  statusLabel: string;            // Uppercase chip ("APPROVAL", "REVIEW READY", "WORKING")
  activity: string;               // Short current step / PR / tool call
  latest: string;                 // Latest output snippet shown in card & inspector
  sinceMs: number;                // Last activity epoch ms
  focused?: boolean;
  isRecent?: boolean;
  usageModel?: string;
  usageTokens?: string;
  usageCost?: string;
  graph?: Array<{ id: string; label: string; status: "working" | "done" | "blocked"; detail?: string }>;
  jump?: {
    kind: "url" | "resume" | "ssh" | "herdr" | "t3code" | string;
    url?: string;
    target?: string;
    cwd?: string;
    sessionId?: string;
    resumeCommand?: string;
    workspace?: string;
  };
  actions?: PluginActionRef[];    // Inline modal actions (e.g. id "send" wires up `[r] Reply`)
}
```

### 2. `work-source` (`WorkLane`, `WorkItem`)

```ts
type WorkItemTone = "normal" | "accent" | "warn" | "danger" | "muted" | "success";

interface WorkLane {
  id: string;                     // Unique lane id (usually matches plugin.id)
  pluginId: string;               // Must match plugin.id
  title: string;                  // Uppercase section title, e.g. "VERCEL"
  subtitle?: string;              // Right-aligned summary, e.g. "3 prod · 1 failing"
  priority: number;               // Lower renders higher (Calendar=10, Todoist=20, GitHub=30, custom=50+)
  items: WorkItem[];
  emptyHint: string;              // Shown when items is empty
  fallbackUrl?: string;
  error?: string;
  collapsible?: boolean;
}

interface WorkItem {
  id: string;
  title: string;                  // Primary line
  meta: string;                   // Secondary line (repo, branch, age, status)
  detail?: string;
  url?: string;                   // Opened when clicked / Enter pressed
  badge?: string;                 // Short pill, e.g. "READY", "ERROR", "BUILDING"
  tone?: WorkItemTone;
  checked?: boolean;
  completable?: boolean;          // If true, renders clickable `[ ]` checkbox
  attention?: boolean;            // Auto-surfaces in Attention Queue if true
  actions?: PluginActionRef[];
}
```

### 3. `host-source` & `custom-widget` (`HostSection`, `CustomWidget`)

```ts
interface HostMeter {
  label: string;                  // e.g. "GPU 0"
  valueText: string;              // e.g. "64% · 14.2 / 24 GB"
  fraction: number;               // 0..1
  tone?: WorkItemTone;
  history?: number[];             // Optional sparkline values (0..1)
}

interface HostRowDetail {
  title: string;
  subtitle?: string;
  body: string;                   // Word-wrapped scrollable modal body
  meta?: Array<{ label: string; value: string }>;
  copyText?: string;              // Copied via `[c]` in modal
  url?: string;                   // Opened via `[o]` in modal
  loadAction?: PluginActionRef;   // Optional async action fired on open; result.data.{body,subtitle,copyText,url} hydrates modal live
}

interface HostRow {
  id: string;
  primary: string;
  secondary?: string;
  right?: string;
  tone?: WorkItemTone;
  hiddenByDefault?: boolean;
  actions?: PluginActionRef[];
  detail?: HostRowDetail;         // Click opens scrollable Detail Inspector modal
}

interface WorldMapPoint {
  lat: number;
  lon: number;
  intensity?: number;             // 0..1 glow radius & opacity
  tone?: WorkItemTone;
  label?: string;
}

interface PixelCanvas {
  width: number;
  height: number;
  pixels?: readonly (number | string)[];  // Row-major RGB24 ints or hex strings
  rgbaBase64?: string;                    // Compact RGBA32 base64 buffer
  caption?: string;
  legend?: string;
  radarOverlay?: { rings?: number; windDeg?: number; windMph?: number; label?: string; sweepAngleDeg?: number };
  worldMap?: {
    points: readonly WorldMapPoint[];
    arcs?: readonly { fromLat: number; fromLon: number; toLat: number; toLon: number; tone?: WorkItemTone }[];
  };
}

interface HostSection {
  id: string;
  pluginId: string;
  host: string;                   // ctx.host (or "" for account-scoped widgets)
  title: string;                  // e.g. "GPU" or "KUBERNETES"
  subtitle?: string;
  priority: number;               // System=10, Network=20, Docker=30, custom=40+
  meters?: HostMeter[];           // Supports history, historyMin/Max, nowIndex, curveRows, hideBar, axisLabels
  canvas?: PixelCanvas;           // Renders half-block pixel graphics onto PixelSurface
  keyValues?: Array<{
    label: string;
    value: string;
    tone?: WorkItemTone;
    layout?: "row" | "hero" | "subline" | "heading" | "divider";
  }>;
  rows?: HostRow[];
  hiddenRowCount?: number;
  hiddenRowLabel?: string;
  error?: string;
}

// CustomWidget has the same meters / canvas / keyValues / rows structure plus optional `defaultTab` and `emptyHint`
```

### 4. `attention` (`AttentionItem`)

```ts
interface AttentionItem {
  id: string;
  severity: "critical" | "high" | "normal";
  category: "agent" | "bot" | "pr" | "task" | "meeting" | "quota" | "host" | "custom";
  title: string;
  subtitle: string;
  host: string;
  pluginId: string;
  sinceMs?: number;
  action?: PluginActionRef;
}
```

### 5. `actions` & `mcpTools`

```ts
interface PluginActionRef {
  id: string;                     // Key inside plugin.actions
  pluginId: string;               // Must match plugin.id
  label: string;                  // Button / shortcut label
  host?: string;                  // Target spoke host for forwarded execution
  args?: Record<string, unknown>;
  mutating?: boolean;
}

interface PluginActionSpec {
  id: string;
  description: string;
  mutating?: boolean;             // Mutating actions require `[mcp] allow_actions` over MCP
  inputSchema?: Record<string, unknown>;
  run: (ctx: PluginContext, args: Record<string, unknown>) =>
    Promise<{ ok: boolean; message: string; data?: unknown; refresh?: boolean }>;
}

interface PluginMcpToolSpec {
  name: string;                   // Exposed over MCP as `<pluginId>__<name>`
  description: string;
  readOnly?: boolean;
  inputSchema: Record<string, unknown>;
  run: (ctx: PluginContext, args: Record<string, unknown>) => Promise<unknown>;
}
```

## Wiring Into the Live System

| Step | Command / Config |
| :--- | :--- |
| Scaffold plugin | `tui-bridge plugin new <id> --kind <kind>` |
| Configure plugin | Add `[<id>]` section to `~/.config/tui-bridge/config.toml` (`chmod 600`) |
| Add extra plugin folder | `[plugins] user_dirs = ["~/my-private-plugins"]` in `config.toml` |
| Verify contract & UI render | `tui-bridge plugin verify ~/.config/tui-bridge/plugins/<id>/index.ts` |
| Load into running daemon | `tui-bridge service restart` (or relaunch standalone `tui-bridge`) |
| Allow mutating action over MCP | `[mcp] allow_actions = ["<id>:<action>"]` in `config.toml` + restart |
| Confirm live state | `tui-bridge status` |
