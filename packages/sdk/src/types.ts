export type PluginKind =
  | "agent-source"
  | "usage-source"
  | "work-source"
  | "host-source"
  | "custom-widget";

export type PluginScope = "machine" | "account";

export type AgentStatus =
  | "review"
  | "blocked"
  | "working"
  | "idle"
  | "done"
  | "offline";

export type Severity = "critical" | "high" | "normal";

export interface GraphNode {
  id: string;
  label: string;
  status: "working" | "done" | "blocked";
  detail?: string;
  /** Canonical AgentItem.id of the child session, when resolvable. */
  agentId?: string;
  /** Direct deep link or URL to open this child session natively. */
  jumpUrl?: string;
}

export interface AgentJump {
  kind: "herdr" | "url" | "resume" | "codex" | "hermes" | "t3code" | "ssh" | (string & {});
  url?: string;
  target?: string;
  cwd?: string;
  sessionId?: string;
  resumeCommand?: string;
  workspace?: string;
}

export interface PluginActionRef {
  id: string;
  pluginId: string;
  label: string;
  description?: string;
  host?: string;
  args?: Record<string, unknown>;
  mutating?: boolean;
}

export interface AgentItem {
  id: string;
  name: string;
  kind: string;
  kindLabel: string;
  workspace: string;
  host: string;
  status: AgentStatus;
  statusLabel: string;
  activity: string;
  latest: string;
  /** Final non-streaming assistant summary from the most recent completed turn, when available. */
  lastTurnSummary?: string;
  /** Timestamp (ms) of `lastTurnSummary`, when available. */
  lastTurnAt?: number;
  sinceMs: number;
  focused?: boolean;
  isRecent?: boolean;
  usageModel?: string;
  usageTokens?: string;
  usageCost?: string;
  parentId?: string;
  parentName?: string;
  graph?: GraphNode[];
  jump?: AgentJump;
  actions?: PluginActionRef[];
}

export interface BotItem {
  id: string;
  name: string;
  host: string;
  color: string;
  shape?: string;
  streaming: boolean;
  attention: boolean;
  jumpUrl?: string;
}

export type WorkItemTone = "normal" | "accent" | "warn" | "danger" | "muted" | "success";

export interface WorkItem {
  id: string;
  title: string;
  meta: string;
  detail?: string;
  url?: string;
  joinUrl?: string;
  badge?: string;
  tone?: WorkItemTone;
  checked?: boolean;
  completable?: boolean;
  attention?: boolean;
  divider?: boolean;
  actions?: PluginActionRef[];
}

export interface WorkStatsRow {
  label: string;
  today: number | null;
  week: number | null;
  month: number | null;
}

export interface WorkStatsSummary {
  scope: string;
  rows: WorkStatsRow[];
  badges?: Array<{ label: string; value: string; tone?: WorkItemTone; url?: string }>;
  status?: "ok" | "partial" | "stale" | "unavailable";
  error?: string;
}

export interface WorkLane {
  id: string;
  pluginId: string;
  title: string;
  subtitle?: string;
  priority: number;
  items: WorkItem[];
  stats?: WorkStatsSummary;
  emptyHint: string;
  fallbackUrl?: string;
  error?: string;
  collapsible?: boolean;
}

export type UsageWindowKey = "24h" | "7d" | "30d" | "90d";

export interface ProviderUsageRow {
  id: string;
  label: string;
  tokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  sessions: number;
  estimatedCostUsd?: number | null;
  reportedCostUsd?: number | null;
  quotaUsedPct?: number | null;
  quotaLabel?: string;
  resetAt?: string;
  resetLabel?: string;
  note?: string;
  stale?: boolean;
  sourceScope?: "local" | "account" | "lifetime";
  models?: Array<{ model: string; tokens: number; costUsd?: number | null }>;
}

export interface UsageWindowSummary {
  key: UsageWindowKey;
  totalTokens: number;
  sessions: number;
  estimatedCostUsd: number;
  reportedCostUsd: number;
  dailyTokens: number[];
  dailyLabels: string[];
  providers: ProviderUsageRow[];
}

export interface UsageSourceStatus {
  id: string;
  label: string;
  status: "ok" | "stale" | "missing" | "error";
  detail?: string;
  updatedAt?: number;
}

export interface UsageSnapshot {
  generatedAt: number;
  scopeLabel: string;
  windows: Record<UsageWindowKey, UsageWindowSummary>;
  sources: UsageSourceStatus[];
}

export interface WorldMapPoint {
  lat: number;
  lon: number;
  intensity?: number; // 0..1
  tone?: WorkItemTone;
  label?: string;
}

export interface PixelCanvas {
  width: number;
  height: number;
  /** Row-major RGB24 integers (`0xrrggbb`) or hex strings; `0` / `""` = transparent. */
  pixels?: readonly (number | string)[];
  /** Compact RGBA32 base64 buffer (`width * height * 4` bytes) for alpha-blended visuals (e.g. live radar). */
  rgbaBase64?: string;
  caption?: string;
  legend?: string;
  radarOverlay?: {
    rings?: number;
    windDeg?: number;
    windMph?: number;
    label?: string;
    sweepAngleDeg?: number;
  };
  /** Optional world-map coastline backdrop with glowing lat/lon points & region arcs (PostHog Geo / Vercel Edge). */
  worldMap?: {
    points: WorldMapPoint[];
    arcs?: Array<{ fromLat: number; fromLon: number; toLat: number; toLon: number; tone?: WorkItemTone }>;
  };
}

export interface HostMeter {
  label: string;
  valueText: string;
  fraction: number; // 0..1
  tone?: WorkItemTone;
  history?: number[];
  /** Optional explicit scale for `history` curves (defaults to 0..100 for percentages). */
  historyMin?: number;
  historyMax?: number;
  /** Optional index into `history` highlighted with a glowing "NOW" marker dot. */
  nowIndex?: number;
  /** Optional taller curve height in terminal rows (default 2). */
  curveRows?: number;
  /** Omit the linear progress bar when the area curve itself is the primary visual. */
  hideBar?: boolean;
  /** Optional evenly spaced X-axis labels rendered directly beneath the curve (e.g. hourly times). */
  axisLabels?: string[];
}

export interface HostRowDetail {
  title: string;
  subtitle?: string;
  body: string;
  meta?: Array<{ label: string; value: string }>;
  copyText?: string;
  url?: string;
  /** Optional on-demand action invoked when the modal opens to load rich content (e.g. build/runtime logs). */
  loadAction?: PluginActionRef;
}

export interface HostRow {
  id: string;
  primary: string;
  secondary?: string;
  right?: string;
  tone?: WorkItemTone;
  hiddenByDefault?: boolean;
  actions?: PluginActionRef[];
  /** Optional rich detail payload shown in an interactive modal when the user clicks the row. */
  detail?: HostRowDetail;
}

export interface HostSection {
  id: string;
  pluginId: string;
  host: string;
  title: string;
  subtitle?: string;
  priority: number;
  meters?: HostMeter[];
  canvas?: PixelCanvas;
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

export interface CustomWidget {
  id: string;
  pluginId: string;
  title: string;
  subtitle?: string;
  host?: string;
  /** Optional default tab id (e.g. "weather", "xor") auto-created on both Hub and spokes unless overridden in config.toml. */
  defaultTab?: string;
  priority: number;
  meters?: HostMeter[];
  canvas?: PixelCanvas;
  keyValues?: Array<{
    label: string;
    value: string;
    tone?: WorkItemTone;
    layout?: "row" | "hero" | "subline" | "heading" | "divider";
  }>;
  rows?: HostRow[];
  emptyHint?: string;
  error?: string;
}

export interface AttentionItem {
  id: string;
  severity: Severity;
  category: "agent" | "bot" | "pr" | "task" | "meeting" | "quota" | "host" | "custom";
  title: string;
  subtitle: string;
  host: string;
  pluginId: string;
  sinceMs?: number;
  action?: PluginActionRef;
}

export interface BridgeEvent {
  id: string;
  at: number;
  host: string;
  severity: Severity;
  kind: string;
  title: string;
  detail?: string;
}

export interface BridgeVersionInfo {
  version: string;
  commit: string;
  branch?: string;
  dirty?: boolean;
  lastUpdateAt?: number;
  lastUpdateIso?: string;
  lastUpdateResult?: "noop" | "updated" | "failed" | "never";
  lastUpdateBefore?: string;
  lastUpdateAfter?: string;
  lastUpdateInstall?: "ran" | "skipped" | "failed" | "not-needed";
  lastUpdateRestarted?: boolean;
  lastUpdateError?: string | null;
  lastLogError?: string | null;
  pendingInstall?: boolean;
  pendingRestart?: boolean;
}

export interface MachineInfo {
  id: string;
  hostname: string;
  os: string;
  arch: string;
  role: "standalone" | "hub" | "spoke";
  tailscaleIp?: string;
  tailscaleName?: string;
  online: boolean;
  lastSeenMs: number;
  cpuPct?: number;
  memPct?: number;
  memUsedGb?: number;
  memTotalGb?: number;
  diskPct?: number;
  diskUsedGb?: number;
  diskTotalGb?: number;
  cpuTempC?: number | null;
  gpuPct?: number | null;
  gpuTempC?: number | null;
  batteryPct?: number | null;
  batteryCharging?: boolean;
  load1?: number;
  uptimeSec?: number;
  netLink?: string;
  netSignalPct?: number | null;
  netRateLabel?: string;
  agentCount: number;
  attentionCount: number;
  bridge?: BridgeVersionInfo;
}

export type MachineMetaPatch = Partial<
  Pick<
    MachineInfo,
    | "cpuPct"
    | "memPct"
    | "memUsedGb"
    | "memTotalGb"
    | "diskPct"
    | "diskUsedGb"
    | "diskTotalGb"
    | "cpuTempC"
    | "gpuPct"
    | "gpuTempC"
    | "batteryPct"
    | "batteryCharging"
    | "load1"
    | "uptimeSec"
    | "netLink"
    | "netSignalPct"
    | "netRateLabel"
    | "tailscaleIp"
    | "tailscaleName"
  >
>;

export interface PluginHealth {
  id: string;
  name: string;
  description: string;
  kind: PluginKind;
  scope: PluginScope;
  source: "builtin" | "user";
  enabled: boolean;
  detected: boolean;
  status: "ok" | "idle" | "error" | "disabled" | "undetected";
  lastRunMs?: number;
  durationMs?: number;
  error?: string;
  pollIntervalMs: number;
  actions: string[];
  mcpTools: string[];
}

export interface PluginCollectResult {
  agents?: AgentItem[];
  recentAgents?: AgentItem[];
  bots?: BotItem[];
  workLanes?: WorkLane[];
  usage?: Partial<UsageSnapshot>;
  hostSections?: HostSection[];
  customWidgets?: CustomWidget[];
  attention?: AttentionItem[];
  machineMeta?: MachineMetaPatch;
}

export interface PluginActionResult {
  ok: boolean;
  message: string;
  data?: unknown;
  refresh?: boolean;
}

export interface PluginActionSpec {
  id: string;
  description: string;
  mutating?: boolean;
  inputSchema?: Record<string, unknown>;
  run: (ctx: PluginContext, args: Record<string, unknown>) => Promise<PluginActionResult> | PluginActionResult;
}

export interface PluginMcpToolSpec {
  name: string;
  description: string;
  readOnly?: boolean;
  inputSchema: Record<string, unknown>;
  run: (ctx: PluginContext, args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface PluginContext {
  host: string;
  machineId: string;
  config: Record<string, unknown>;
  globalConfig: BridgeConfig;
  cacheDir: string;
  stateDir: string;
  nowMs: () => number;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  kind: PluginKind;
  scope: PluginScope;
  pollIntervalMs: number;
  configHint?: string;
  detect?: (ctx: PluginContext) => Promise<boolean> | boolean;
  collect: (ctx: PluginContext) => Promise<PluginCollectResult> | PluginCollectResult;
  actions?: Record<string, PluginActionSpec>;
  mcpTools?: PluginMcpToolSpec[];
}

export interface NodeSnapshot {
  machine: MachineInfo;
  generatedAt: number;
  agents: AgentItem[];
  recentAgents: AgentItem[];
  bots: BotItem[];
  workLanes: WorkLane[];
  usage: UsageSnapshot | null;
  hostSections: HostSection[];
  customWidgets: CustomWidget[];
  attention: AttentionItem[];
  plugins: PluginHealth[];
}

export interface WebOmarchyTheme {
  name: string;
  mode: "dark" | "light";
  generation?: string;
  tokens: Record<string, string>;
}

export interface BridgeSnapshot {
  generatedAt: number;
  localMachineId: string;
  localHostname: string;
  role: "standalone" | "hub" | "spoke";
  hubConnected?: boolean;
  machines: MachineInfo[];
  agents: AgentItem[];
  recentAgents: AgentItem[];
  bots: BotItem[];
  workLanes: WorkLane[];
  usage: UsageSnapshot | null;
  hostSections: HostSection[];
  customWidgets: CustomWidget[];
  attention: AttentionItem[];
  events: BridgeEvent[];
  plugins: PluginHealth[];
  /** Live Coordination Board snapshot (channels, tasks with leases, proposals, event cursor) */
  board?: BoardSnapshot;
  /** Live Omarchy dynamic desktop theme tokens (when running on an Omarchy host) */
  omarchyTheme?: WebOmarchyTheme;
}

export type BoardBackendKind = "auto" | "sqlite" | "xor";
export type BoardChannelMode = "queue" | "lounge" | "log";
export type BoardThreadKind = "task" | "proposal" | "discussion";
export type BoardThreadStatus =
  | "open"
  | "ready"
  | "claimed"
  | "verifying"
  | "blocked"
  | "held"
  | "completed"
  | "failed"
  | "canceled";

export interface BoardChannel {
  name: string;
  description: string;
  mode: BoardChannelMode;
  autoDispatch: boolean;
  createdAt: number;
  threadCount?: number;
  readyCount?: number;
  claimedCount?: number;
  heldCount?: number;
  proposalCount?: number;
}

export interface BoardMessage {
  id: string;
  threadId: string;
  author: string;
  body: string;
  data?: Record<string, unknown>;
  noSync?: boolean;
  createdAt: number;
}

export type BoardDeliveryReceiptStatus = "queued" | "delivered" | "failed" | "deferred";

export interface BoardDeliveryReceipt {
  id: number;
  threadId: string;
  messageId: string;
  targetName: string;
  targetKind: string;
  status: BoardDeliveryReceiptStatus;
  detail?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BoardThread {
  id: string;
  channel: string;
  title: string;
  kind: BoardThreadKind;
  status: BoardThreadStatus;
  author: string;
  assignee: string;
  claimedBy: string;
  claimEpoch?: number;
  leaseUntilMs?: number | null;
  priority: number;
  product?: string;
  labels: Record<string, string>;
  dependsOn: string[];
  externalRef?: string;
  resultSummary?: string;
  messageCount?: number;
  latestMessage?: BoardMessage;
  createdAt: number;
  updatedAt: number;
}

export interface BoardEvent {
  cursor: number;
  type: string;
  channel: string;
  threadId: string;
  messageId: string;
  actor: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface BoardSchedule {
  id: string;
  threadId: string;
  channel: string;
  actor: string;
  prompt: string;
  wakeTarget: string;
  runAtMs: number;
  /** Optional recurring interval in seconds (>0 re-arms automatically for perpetual outcome health checks). */
  intervalSec?: number;
  status: "pending" | "fired" | "canceled";
  createdAt: number;
}

export type AutopilotMode = "propose" | "supervised" | "auto";

export interface BoardAutopilotConfig {
  enabled: boolean;
  mode: AutopilotMode;
  maxReworkRate?: number;
  defaultBudgetMin?: number;
}

export interface BoardDispatchDecision {
  at: number;
  threadId: string;
  title: string;
  action: "dispatched" | "proposed" | "held_no_criteria" | "held_blast_prod" | "downgraded";
  reason: string;
  target?: string;
}

export interface BoardAutopilotScorecard {
  verifiedOutcomes: number;
  humanDecisions: number;
  outcomesPerDecision: number | null;
  autoRecovered: number;
  reworkRate: number;
  downgradedToPropose: boolean;
  downgradeReason?: string;
}

export interface BoardFileOverlap {
  file: string;
  threadIds: string[];
  actors: string[];
}

export interface BoardSnapshot {
  enabled: boolean;
  backendActive: "sqlite" | "xor";
  backendConfigured: BoardBackendKind;
  xorProject?: string;
  xorDb?: string;
  xorStreamConnected?: boolean;
  xorSyncedAt?: number;
  xorError?: string;
  /** Local SQLite board_events monotonic cursor (NOT comparable to XOR's latestCursor). */
  cursor: number;
  /** Last XOR board_events cursor persisted by the Hub (directly comparable to XOR latestCursor). */
  xorLastCursor?: number;
  /** Pending outbound writes waiting in local board_xor_outbox. */
  outboxPending?: number;
  /** Remaining message/thread ID diffs from the most recent full XOR ID reconcile (0 = in sync). */
  reconcileDiffCount?: number;
  /** Count of missing messages/threads additively repaired on the most recent full XOR reconcile. */
  reconcileRepaired?: number;
  /** Epoch ms of the most recent full XOR ID reconcile. */
  reconcileAt?: number;
  /** Last reconcile error, if any. */
  reconcileError?: string;
  /** Local thread and message totals for steward ID-count comparison. */
  localThreadCount?: number;
  localMessageCount?: number;
  /** Whether this process holds the exclusive single-writer board.db lock. */
  writerLocked?: boolean;
  /** PID holding the single-writer board.db lock, if known. */
  writerPid?: number;
  /** Global emergency kill switch: when true, new claims, watchers, schedules, and agent settlements are frozen. */
  halted?: boolean;
  haltedAt?: number;
  haltedBy?: string;
  haltReason?: string;
  autopilotMode?: AutopilotMode;
  autopilotEnabled?: boolean;
  scorecard?: BoardAutopilotScorecard;
  dispatchDecisions?: BoardDispatchDecision[];
  activeOverlaps?: BoardFileOverlap[];
  channels: BoardChannel[];
  threads: BoardThread[];
  recentEvents: BoardEvent[];
  pendingSchedules: BoardSchedule[];
  owners?: Record<string, string>;
}

export interface BoardChannelConfig {
  name: string;
  description?: string;
  mode?: BoardChannelMode;
  autoDispatch?: boolean;
  /** When true, tasks in this channel require a :::result proof block and independent verification before completing. */
  requireProof?: boolean;
}

export interface BoardWatcherConfig {
  name: string;
  events?: string[];
  channels?: string[];
  assignee?: string;
  /** Optional list of assignee/claimedBy handles (case-insensitive) that match this watcher. */
  assignees?: string[];
  /** Matches active threads where this actor is author, assignee, claimedBy, previously replied, or was @mentioned. */
  participant?: string;
  /** Optional list of participant handles (case-insensitive) that match this watcher. */
  participants?: string[];
  /** When true, only fires on threads that have no assignee and no claimedBy owner yet. */
  unassignedOnly?: boolean;
  labels?: Record<string, string>;
  mention?: string;
  /** Optional list of @mentions that suppress this watcher (e.g. when another cloud rule already handles @mention wakes). */
  ignoreMentions?: string[];
  /** Optional allowlist of event authors (case-insensitive) that trigger this watcher (e.g. human actor). */
  actors?: string[];
  ignoreActors?: string[];
  targetKind: "rex" | "herdr" | "xor_agent" | "webhook" | "attention" | "spawn" | "capy";
  target: string;
  /** Optional spoke host override for targetKind="spawn" (e.g. "t3:project" or "herdr:claude"). */
  spawnHost?: string;
  /** Optional project path/slug for targetKind="spawn". */
  spawnProject?: string;
  authToken?: string;
  authHeader?: string;
  /** Optional webhook payload signing scheme. Auto-enabled when authToken starts with `whsec_`. */
  signing?: "standard-webhooks";
  promptTemplate?: string;
  cooldownSec?: number;
  /** Persistent loop-breaker cap: max fires per thread within hopWindowSec before holding thread (default 8). */
  maxHops?: number;
  /** Rolling window in seconds for persistent loop-breaker hop accounting (default 1800). */
  hopWindowSec?: number;
}

export interface BoardInboxItem {
  id: string;
  channel: string;
  title: string;
  kind: BoardThreadKind;
  status: BoardThreadStatus;
  author: string;
  assignee: string;
  claimedBy: string;
  priority: number;
  product?: string;
  labels: Record<string, string>;
  externalRef?: string;
  reason: "assigned" | "claimed" | "mention" | "ready";
  preview?: string;
  updatedAt: number;
}

export interface BoardInboxResult {
  actor: string;
  cursor: number;
  hasWork: boolean;
  counts: { assigned: number; mentions: number; ready: number };
  assigned: BoardInboxItem[];
  mentions: BoardInboxItem[];
  ready: BoardInboxItem[];
}

export interface BoardMirrorConfig {
  /** Automatically mirror completed agent turns onto linked active Board threads (default true). */
  enabled: boolean;
  /** Minimum interval in seconds between auto-mirrored updates per Board thread (default 600). */
  minIntervalSec: number;
  /** Maximum character length of each auto-mirrored update body (default 600). */
  maxChars: number;
}

export interface BoardConfig {
  enabled: boolean;
  backend: BoardBackendKind;
  dbPath?: string;
  xorBaseUrl?: string;
  xorApiKey?: string;
  xorProject: string;
  xorDb: string;
  syncIntervalMs: number;
  /** Periodic full message-ID reconcile interval against XOR (default 30 minutes). */
  reconcileIntervalMs?: number;
  defaultLeaseSec: number;
  humanActor: string;
  channels?: BoardChannelConfig[];
  watchers?: BoardWatcherConfig[];
  mirror?: BoardMirrorConfig;
  autopilot?: BoardAutopilotConfig;
}

export type TabLayoutMode = "auto" | "columns" | "grid" | "rows";

export interface TabConfig {
  /** Unique lowercase slug (e.g. "cmd", "work", "desk", "plugins", "ops", "biz") */
  id: string;
  /** Header tab label (defaults to id.toUpperCase()) */
  label: string;
  /** Optional ordered list of plugin IDs (or "usage") to display on this tab */
  plugins?: string[];
  /** Layout arrangement for plugins on this tab */
  layout?: TabLayoutMode;
  /** Optional max column count (1..4) */
  columns?: number;
  /** Hide this tab from the tab bar (useful for hiding default tabs) */
  hidden?: boolean;
  /** When true, plugins listed here are moved off their default tabs instead of mirrored */
  exclusive?: boolean;
}

export interface PluginPlacementConfig {
  /** Target tab id ("work", "desk", or any custom tab id — auto-creates the tab if undeclared!) */
  tab?: string;
  /** Numeric sort order override (lower = further left / higher up) */
  priority?: number;
  /** Hide plugin output from TUI while keeping daemon collection & MCP tools active */
  hidden?: boolean;
}

export interface CustomThemeConfig {
  /** Theme slug (e.g. "catppuccin", "gruvbox", "brand") */
  name: string;
  /** Display label shown in toast / palette */
  label?: string;
  /** Built-in base palette to inherit omitted colors from ("obsidian" | "midnight" | "daylight" | "omarchy") */
  base?: "obsidian" | "midnight" | "daylight" | "omarchy";
  bg?: string;
  panel?: string;
  panelFocus?: string;
  raised?: string;
  grid?: string;
  white?: string;
  text?: string;
  muted?: string;
  faint?: string;
  blue?: string;
  teal?: string;
  green?: string;
  amber?: string;
  red?: string;
  violet?: string;
  heatLow?: string;
  heatMid?: string;
  heatHigh?: string;
}

export interface UiConfig {
  /** Default theme name (built-in or custom theme from [themes.<name>]) */
  theme?: string;
  /** Default CMD view mode */
  cmdMode?: "lanes" | "split" | "cards" | "graph" | "recent";
  /** Default usage window */
  usageWindow?: UsageWindowKey;
  /** Initial tab id on launch */
  defaultTab?: string;
  /** Default sub-agent display in BOARD/CARDS (false = nested, true = flat) */
  showSubAgents?: boolean;
  /** If true, render ONLY tabs listed in [[tabs]] instead of merging with default tabs */
  replaceDefaultTabs?: boolean;
  /** Custom or overridden tabs from [[tabs]] */
  tabs: TabConfig[];
  /** Per-plugin placement overrides (from [<plugin-id>] tab/priority/hidden or [plugins.placement.<id>]) */
  placement: Record<string, PluginPlacementConfig>;
  /** Custom color themes from [themes.<name>] */
  themes: Record<string, CustomThemeConfig>;
}

export interface WebConfig {
  /** Serve the built Web UI SPA/PWA from `/` on Hub or standalone daemons (default false). */
  enabled: boolean;
  /** Optional override path to the built `packages/web/dist` static bundle. */
  distDir?: string;
  /** Trusted Tailscale user logins via loopback `Tailscale-User-Login` (falls back to `[mcp].trust_tailscale_users`). */
  trustTailscaleUsers?: string[];
  /** When true (default), Tailscale-identity-only Web requests are read-only; set false to allow seamless read+write on your tailnet. */
  tailscaleReadOnly?: boolean;
  /** Allowlisted local directory roots for inline media previews (`GET /api/board/media?path=...`). */
  mediaRoots?: string[];
}

export interface BridgeConfig {
  machineName: string;
  role: "standalone" | "hub" | "spoke";
  port: number;
  bindHost: string;
  socketPath: string;
  hubUrl: string;
  authToken: string;
  /** Allowed browser CORS origins for HTTP /api/* endpoints (supports wildcards like "https://*.example.com"). */
  corsOrigins?: string[];
  mcp: {
    enabled: boolean;
    allowActions: string[];
    authToken?: string;
    trustTailscaleUsers?: string[];
    trustTailscaleIps?: string[];
    tailscaleReadOnly?: boolean;
  };
  web?: WebConfig;
  plugins: {
    disabled: string[];
    userDirs: string[];
    config: Record<string, Record<string, unknown>>;
  };
  ui: UiConfig;
  board?: BoardConfig;
}

export type SpokeWireMessage =
  | { type: "hello"; token?: string; machine: MachineInfo }
  | { type: "snapshot"; snapshot: NodeSnapshot }
  | { type: "action_result"; requestId: string; result: PluginActionResult }
  | { type: "ping"; at: number };

export type HubWireMessage =
  | { type: "welcome"; hubHost: string; at: number }
  | { type: "snapshot"; snapshot: BridgeSnapshot }
  | { type: "action"; requestId: string; pluginId: string; actionId: string; args: Record<string, unknown> }
  | { type: "pong"; at: number }
  | { type: "error"; message: string };
