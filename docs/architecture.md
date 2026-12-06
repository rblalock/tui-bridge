# TUI Bridge Architecture & How It Works

This document explains how TUI Bridge is structured, how data flows across machines, plugins, the TUI, Rex, and Dual MCP, and where each responsibility lives in the codebase.

> Printable anytime from the CLI: `tui-bridge docs architecture`

---

## 1. Package Dependency Graph (Strict Acyclic DAG)

TUI Bridge is a Node 24+ native TypeScript monorepo (`pnpm` workspaces) with minimal runtime dependencies (`tui` + `ws`):

```mermaid
flowchart TD
  CLI["@tui-bridge/cli\npackages/cli/\nCLI router · init/onboard · plugin ops · service · rex"]
  TUI["@tui-bridge/tui\npackages/tui/\nPixelSurface · definePrimitive UI · tabs · themes · Rex OSC 7501"]
  DAEMON["@tui-bridge/daemon\npackages/daemon/\nScheduler · BridgeStore · Hub/Spoke WS · MCP 2026"]
  PLUGINS["@tui-bridge/plugins\npackages/plugins/\n19 built-in collectors (Agents · Work · Usage · Desk · Custom)"]
  SDK["@tui-bridge/sdk\npackages/sdk/\nTypes · zero-dep TOML · config · verifyPlugin · safeExec"]

  CLI --> TUI
  CLI --> DAEMON
  CLI --> SDK
  TUI --> SDK
  DAEMON --> PLUGINS
  DAEMON --> SDK
  PLUGINS --> SDK
```

**Why this boundary matters:**
- **`@tui-bridge/tui`** has zero daemon, SQLite, or HTTP server dependencies — it starts instantaneously and stays event-driven at **0% idle CPU**.
- **Drop-in user plugins** (`~/.config/tui-bridge/plugins/<id>/index.ts`) don't even import `@tui-bridge/sdk` — they use Node 24 built-ins + global `fetch` and conform structurally to `PluginManifest`.

---

## 2. End-to-End Data & Control Flow

```mermaid
flowchart LR
  subgraph Collectors["Plugins (Built-In + Drop-In)"]
    P1["machine scope\n(Runs on every host)"]
    P2["account scope\n(Deduplicated on Hub)"]
  end

  subgraph Store["BridgeStore (packages/daemon/src/store.ts)"]
    S["Per-plugin scheduler\nNormalized NodeSnapshot\nMulti-host merge & Usage dedup\nAttention synthesizer & Event log"]
  end

  subgraph Transport["BridgeDaemon (packages/daemon/src/server.ts)"]
    U["Unix Socket\n(Local TUI push)"]
    W["WebSocket /ws/spoke\n(Outbound Spoke <-> Hub)"]
    H["HTTP /api/* & /mcp\n(127.0.0.1:7742 + tailscale serve)"]
  end

  Collectors --> S
  S --> U
  S --> W
  S --> H
```

1. **Collection (`BridgeStore`):** Each enabled plugin runs `detect(ctx)` once on startup. Detected plugins are polled on their own `pollIntervalMs` (or event-driven, like `agents-rex` via `rex events --all --json`).
2. **Normalization:** Every plugin returns a `PluginCollectResult` (`agents`, `recentAgents`, `bots`, `workLanes`, `usage`, `hostSections`, `customWidgets`, `attention`). Nothing writes terminal UI directly.
3. **Multi-Machine Federation:**
   - **Standalone:** `tui-bridge` connects to a running local daemon over Unix socket, or transparently spawns an in-process embedded daemon if none is running.
   - **Hub + Spoke (Tailscale):** Spokes initiate outbound WebSockets to `wss://<hub>.<tailnet>.ts.net/ws/spoke`, pushing `NodeSnapshot`s whenever state changes. Sleeping laptops never stall Hub polling and transition cleanly to `offline` on disconnect. Launching `tui-bridge`, `tui-bridge status`, or `tui-bridge mcp` on a spoke automatically targets `hub_url` so the full fleet appears everywhere (falling back to the local Unix socket if offline; pass `--local` to force local-only).
   - **Usage Merge:** Token & cost totals sum across machines (`byHost` + `topModels`), while account-wide subscription quotas deduplicate instead of double-counting.
   - **Action Routing:** Clicking an action or calling MCP `run_action` with a target `host` routes locally on the Hub or forwards the RPC down the target spoke's WebSocket.

---

## 3. TUI Rendering Pipeline (`packages/tui/`)

Every frame in `packages/tui/src/app.ts` executes in **two clean passes**, driven purely by input events, snapshot pushes, or on-demand springs/transitions (0 FPS when quiet):

1. **Pass 1 — Pixel-Baked Surface (`PixelSurface` in `surface.ts`):**
   - Renders sub-cell half-block (`▀`/`▄`) panels, sparkline area curves, usage bars, and big pixel digits into a virtual pixel buffer, then flushes cleanly onto the `tui` `Frame`.
   - Palette resolves dynamically from `resolvePalette(themeName, uiConfig.themes)` — supporting live Omarchy `colors.toml` watching (`omarchy.ts`), built-in `obsidian`/`midnight`/`daylight`, and arbitrary custom `[themes.<name>]` in `config.toml`.
2. **Pass 2 — Typography & `definePrimitive` Controls (`primitives.ts`):**
   - Draws crisp text, 1px box-drawing dividers (`─`), thin left status rails (`▎`), and mounts every interactive control using `tui`'s `definePrimitive`:
     - `BridgeController` (global tab/mode/theme/host/palette/help/refresh state)
     - `AgentGrid` (`LANES` weighted status lanes, `SPLIT` tree + live inspector, `CARDS` grid, universal `buildAgentHierarchy` parent ↔ sub-agent nesting)
     - `AgentGraphPrimitive` (nested topology graph, weighted columns, auto-zoom, paging)
     - `AgentInspectorPrimitive` (modal + inline Reply composer)
     - `WorkLanePrimitive` (Todoist checkboxes, GitHub PR velocity/CI, Calendar, custom work plugins)
     - `UsagePanelPrimitive` (24H/7D/30D/90D morphing curves & quotas)
     - `DeskSectionPrimitive` (meters, area curves with `axisLabels` & `nowIndex`, `PixelCanvas` half-block graphics/radar/`worldMap`, key-values, clickable rows & async `HostRow.detail.loadAction` modal inspector)
     - `CommandPalettePrimitive` (global `/` fuzzy search across agents, work, tabs, hosts, themes)

### Responsive Breakpoints (`layout.ts`) & Custom Tabs (`tabs.ts`)
- **4 Tiers:** `compact` (`<80` cols) → 1 col · `standard` (`80–129`) → 2 cols · `wide` (`130–199`) → 3 cols · `ultrawide` (`200+`) → 4+ cols.
- **Tab Resolution (`resolveTabs` & `collectTabWidgets` in `tabs.ts`):**
  - Default tabs: `CMD`, `BOARD` (auto-inserted when `[board]` is enabled), `WORK`, `DESK`, `PLUGINS`.
  - **Shared Coordination Board (`packages/daemon/src/board.ts`):** Built-in 5-table SQLite engine (`board_channels`, `board_threads`, `board_messages`, `board_events`, `board_schedules`) supporting atomic task claim leases, DAG dependency unblocking, `#lounge` agent proposals, scheduled follow-ups, MCP tools (`board_*`) + SSE resource push (`tui-bridge://board/events`), and `tui-bridge board` CLI. Runs locally on Node 24+ `node:sqlite` or syncs bidirectionally with XOR SQLite (`board/default`) via adaptive cursor polling so cloud/mobile agents and local Rex/T3 agents share one board.
  - Multi-host `DESK` groups host sections into scrollable **vertical host lanes** (1 column per machine in canonical order, with content-aware card heights and `[/]` / `h`/`l` / trackpad / footer `◀ ▶` horizontal scrolling).
  - Optional `[[tabs]]` in `config.toml` can add custom pages, override/hide defaults, or replace the tab bar (`replace_default_tabs = true`).
  - Per-plugin `tab = "<id>"`, `priority`, and `hidden` overrides inside `[<plugin-id>]` (or `[plugins.placement.<id>]`) move/reorder widgets across any tab and auto-create undeclared custom tabs. `CustomWidget.defaultTab` (e.g. `weather`, `xor`, `vercel`, `posthog`) also auto-creates tabs on connected spokes without duplicating config.

---

## 4. Dual MCP Architecture

TUI Bridge exposes **two complementary MCP surfaces** following the latest **MCP `2026-07-28`** and **`tui/agent`** specifications:

| Surface | Entrypoint | Protocol & Capabilities | Use Case |
| :--- | :--- | :--- | :--- |
| **Domain MCP** (`packages/daemon/src/mcp.ts`) | `POST /mcp` (Streamable HTTP over Tailscale) & `tui-bridge mcp` (stdio / `--hub` bridge) | MCP `2026-07-28` (`tools/list` + dynamic `<pluginId>__<toolName>` registry, `structuredContent`, `resources/list` & `resources/read`, live SSE `subscriptions/listen` & `notifications/resources/updated`, `prompts/list` & `prompts/get`, `MCP-Protocol-Version` validation, `Mcp-Session-Id`) | 24/7 fleet queries, remote bots, local Claude/Codex/T3 agents — no open TUI required |
| **Live UI MCP** (`packages/tui/src/app.ts`) | `tui-bridge tui-mcp` (stdio via `tui/agent`) | `snapshot` + `act` over user-private Unix socket driving `definePrimitive` components directly | Inspecting & driving an open TUI window structurally with zero screen scraping |

---

## 5. Native Superlogical Rex Integration

When Rex 1.0+ is present ([docs/rex.md](./rex.md)):
- **`agents-rex`** subscribes to `rex events --all --json` for event-driven updates, parses full OSC 7501 (`program_status` including hierarchical `parent/child` sub-tasks), reads safe program basenames from `program_resume_records`, captures clean output via `terminal.format`, and exposes `focus`/`send`/`interrupt` + 4 read-only MCP tools (`sessions`, `capture`, `ports`, `clients`).
- **`desk-rex`** surfaces Rex server state, connected Mac/CLI clients, Tailscale endpoint status, and clickable live listening dev-server ports (`terminal.ports`).
- **Rex Resident (`packages/tui/src/rex.ts`):** When `tui-bridge` runs inside `$REX_BLOCK`, it emits deduplicated **OSC 7501** fleet status back to Rex tabs/session picker and routes clicked URLs/ports through **`rex open`** so links and forwarded `localhost` ports open directly on your active Rex client machine.

---

## 6. Security & Trust Boundaries

- **Loopback by default:** HTTP/WS binds to `127.0.0.1:7742`; Unix socket directory is `0700` and `config.toml` is written `0600`.
- **Constant-time auth:** Bearer token checks use `crypto.timingSafeEqual`. Optional `[mcp] auth_token` isolates remote MCP clients from Hub/Spoke `[daemon] auth_token`.
- **Opt-in Tailscale Identity auth:** `tailscale-user-login` / `x-forwarded-for` headers are ONLY trusted when the daemon binds to loopback AND the TCP peer is loopback (`tailscale serve`), and default to `tailscale_read_only = true`.
- **Deny-by-default mutations:** Mutating plugin actions over MCP require explicit allowlisting under `[mcp] allow_actions`.
- **Safe process execution:** All CLI calls use `execFile` / `spawn` with argv arrays (zero `shell: true`), `--` argument terminators before user text/URLs, strict URL scheme allowlists in `openExternalUrl()`, and path-containment checks in `plugin install`/`remove`.
- **Zero secret persistence:** Raw tokens, Rex resume flags/env vars, and `config.toml` secrets are excluded from snapshots, logs, `config_summary`, and `tui-bridge://config/ui`.
