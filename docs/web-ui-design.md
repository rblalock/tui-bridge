# TUI Bridge Web UI (`packages/web`) — Design & Architecture Spec

**Status:** Implemented & verified (ready for user review before enabling on live Hub and committing)  
**Scope:** Two focused surfaces — **`BOARD`** (Agent Coordination Board: Inbox + Queue + interactive blocks) and **`CMD`** (`Fleet`: Multi-Machine Agent Fleet + expandable Crew + docked Monitor) — served directly by the TUI Bridge Hub daemon as a responsive Web App + installable PWA.

---

## 1. Strategic Context & Why a Native Hub Web App

### Why Not a T3 Code Custom Frontend Fork?
We evaluated embedding a Board UI inside T3 Code Desktop via its Custom Frontends feature (`docs/user/custom-frontends.md`), including a "thin-shell / micro-patch" fork approach, and ruled it out in favor of a standalone Web App served by the TUI Bridge Hub itself:

| Axis | T3 Code Custom Frontend Fork | TUI Bridge Hub Web App (`packages/web`) |
| :--- | :--- | :--- |
| **Fork / rebase burden** | Must rebase `apps/web` on T3 updates / nightlies | **Zero** — lives natively inside `tui-bridge` |
| **Multi-desktop access** | Configure per machine + keep T3 versions matched | **Open one URL** from any browser on your tailnet / LAN |
| **Mobile (iOS / Android)** | Not supported (Desktop-only) | **Native mobile web + installable Home Screen PWA** |
| **Staying inside T3 Code** | Native sidebar route | **Pin the Hub URL in T3's built-in Browser panel** + `t3code://` deep links jump straight to threads |
| **Live fleet + session control** | Requires custom client plumbing | **Already wired** — reuses Hub `/ws/client`, `/api/board/*`, `/api/action`, and spoke forwarding |
| **External sync & chat routers** | Works | **Works identically** — shares the same Coordination Board & interactive block contract |

### How the Surfaces Fit Together
- **Remote / Cloud Board Backend (optional, e.g. XOR):** System of Record and off-tailnet / shareable cloud surface.
- **Chat / Coordinator Bots:** Conversational triage and routing on the go.
- **TUI Bridge Terminal UI (`tui-bridge`):** Ultra-fast keyboard-first terminal client over SSH or local shell.
- **TUI Bridge Web App (`packages/web`):** Rich visual **Board + Agent Fleet** command center on desktop browsers, T3 Code's Browser panel, and mobile PWA — powered by the exact same Hub daemon, SQLite store, WebSocket feed, and `@tui-bridge/sdk` parsers.

### Explicit Non-Goals for v1
- **No Work / Desk / Weather / Calendar / Todoist / Vercel / PostHog tabs.** The Web App is laser-focused on **agent coordination (`BOARD`)** and **live multi-machine agent operations (`CMD`)**. The TUI continues to serve those secondary plugin tabs.
- **No forced 1:1 terminal mirroring.** The Web App shares the exact same mental model, filter syntax, and block contracts as the TUI, while leaning into what browsers do better: crisp typography, inline images/videos/diffs, side-by-side decision cards, batched review comments, persistent cross-device drafts, and touch-friendly mobile triage.
- **Zero hardcoded personal infrastructure.** All hostnames, tailnet domains, user logins, and media roots are strictly user-configured in `~/.config/tui-bridge/config.toml`.

---

## 2. Architecture, Stack & Deployment

### Serving Topology
- **Workspace package:** `packages/web` inside the `tui-bridge` monorepo.
- **Zero extra daemons or ports:** `packages/web` builds to static assets (`packages/web/dist`) and is served directly at `/` by `packages/daemon/src/server.ts` when `[daemon] role = "hub"` or `"standalone"`.
- **Spokes stay untouched & lightweight:** Machines running `role = "spoke"` do not serve the Web UI; they continue pushing live `NodeSnapshot` updates over outbound `/ws/spoke` and executing forwarded session actions (`agents-t3:*`, `agents-herdr:*`, `agents-rex:*`).
- **Shared SDK logic:** `packages/web` imports directly from `@tui-bridge/sdk` (`parseBoardBlocks`, `buildPlanReplyPayload`, `buildChoiceReplyPayload`, `parseBoardFilterQuery`, and all `BridgeSnapshot` / `BoardThread` / `AgentItem` / `MachineInfo` types) so TUI and Web never drift on block syntax or filter semantics.

### Frontend Stack & `@ui-sdk/*` Foundation
- **Core:** Vite + React 19 + TypeScript + Tailwind CSS v4.
- **UI Primitives & Behaviors:** [`@ui-sdk/core`](https://ui-sdk.dev/) + [`@ui-sdk/react`](https://ui-sdk.dev/docs/react/components) (Apache-2.0, React 19 peer dependency).
  - **Primitives used:** `command` (`⌘K` palette), `tabs`, `resizable` (3-pane desktop layout), `drawer` (mobile nav & monitor inspector), `dialog`, `alert-dialog`, `popover`, `menu`, `combobox` (`@mention` / assignee picker), `token-input` (structured filter chips), `segmented-control` (lens & view switchers), `scroll-area`, `collapsible`, `timeline`, `tree` (sub-agent crew hierarchy), `toast`, `tooltip`, `toolbar`, `pagination`, `hover-card`.
  - **Headless behaviors used:** `createRovingFocus`, `createSelection`, `createTypeahead`, `createResize`, `createViewport` (pan/zoom topology canvas), `createVirtualizer` (10k+ scale thread list), `createPopup`, and `definePrimitive` for custom Board/Fleet controls.
  - **Tailwind v4 CSS layer integration:** Follow ui-sdk's documented cascade setup (`@import "@ui-sdk/core/layer.css"; @import "tailwindcss";`) so utility classes cleanly override base primitive styles without specificity battles.
  - **Beta-isolation rule:** Pin exact `@ui-sdk/core` and `@ui-sdk/react` versions in `packages/web/package.json` and wrap all external imports behind thin local adapters in `packages/web/src/ui/*` so future upstream updates stay isolated to one folder.
  - **Agent-readiness & WebMCP (Milestone 3, opt-in):** Leverage [`@ui-sdk/react/agent`](https://ui-sdk.dev/docs/agents) (`createAgent` + `registerTools`) to optionally expose read/act browser tools with `data-agent-confirm` guardrails on every mutating action.

### Authentication & Tailscale Serve Security Model
Reading the Board is only half the app — most high-value flows are **write actions** (approving `:::plan` blocks, confirming `:::choice` options, submitting batched `:::review` feedback, posting replies that wake bots or forward into live sessions, claiming/settling tasks, and starting/messaging remote agents).

The Hub supports seamless, zero-hardcode auth configurable in `~/.config/tui-bridge/config.toml`:

```toml
[daemon]
role = "hub"
bind_host = "127.0.0.1"
port = 7742
auth_token = "<openssl rand -hex 24>"

[web]
enabled = true
# Optional: allow Tailscale Serve identity headers for trusted tailnet users.
# Only honored when the Hub binds to loopback behind `tailscale serve`.
trust_tailscale_users = ["you@example.com"]
# Default true (read-only) unless explicitly opted in for your personal tailnet:
tailscale_read_only = false
# Explicit allowlist of directories for inline local media preview (/api/board/media):
media_roots = ["~/code", "/tmp"]
```

- **How Tailscale Serve auth works safely:**
  - The Hub binds strictly to `127.0.0.1:7742`, and `tailscale serve --bg http://127.0.0.1:7742` terminates HTTPS privately at `https://<hub-host>.<tailnet>.ts.net/`.
  - Tailscale Serve injects an unspoofable `Tailscale-User-Login` header on HTTP and WebSocket requests from devices on your tailnet.
  - When `Tailscale-User-Login` matches `[web].trust_tailscale_users` (falling back to `[mcp].trust_tailscale_users` if unset):
    - With `tailscale_read_only = false`, your devices get **seamless read + write access with zero login screen or token pasting**.
    - All mutating `POST` / `PUT` / `DELETE` requests enforce **strict same-origin CSRF checks** (`Origin` matching request `Host` and/or `Sec-Fetch-Site: same-origin`), preventing cross-site requests from triggering Board writes or session actions.
  - **Fallback without Tailscale Serve** (e.g., `http://127.0.0.1:7742` local dev or reverse proxy): clean Bearer-token unlock modal persisted in `localStorage` (sent via `Authorization: Bearer <token>` and WS auth).
  - **Isolation:** `/mcp` retains its own independent `[mcp]` auth and read-only policy; `/ws/spoke` remains strictly `[daemon].auth_token` protected.

---

## 3. Inspiration & Component Mapping (Vercel Board + All 13 AffectUI Concepts)

This design draws interaction patterns from [Vercel Board](https://vercel.com/blog/introducing-vercel-board) and all 13 [AffectUI](https://www.affectui.com/) agent UI concepts, re-architected from scratch on `@ui-sdk/core` + `@ui-sdk/react` and grounded strictly in **real data** already produced by `tui-bridge` and the Coordination Board (no synthetic metrics or theatrical animations):

| Inspiration | Reference URL | Role in `packages/web` | Real Backing Data (`tui-bridge` / Board) | Guardrail (What We Never Fake) |
| :--- | :--- | :--- | :--- | :--- |
| **Vercel Board** | [vercel.com/blog/introducing-vercel-board](https://vercel.com/blog/introducing-vercel-board) | Core Board IA: channels, threads, atomic task claims/leases, labels (`a\|b`, `*`), FTS5 full-text search, watchers | `BoardSnapshot`, `/api/board/threads`, `/api/board/events`, `/api/board/action` | — |
| **Agent Inbox** | [affectui.com/components/agent-inbox](https://www.affectui.com/components/agent-inbox) | **Default Landing Queue (`BOARD → Needs You`)**: calm triage list with state tags, quick filter tabs, inline preview + Approve / Request Changes / Reply / Open | `BoardThread[]` filtered to waiting `:::plan`, open `:::choice`, open `:::review`, human `@mentions`, open proposals, plus linked `review`/`blocked` agents | No synthetic source/tool counters |
| **Agent Plan** | [affectui.com/components/agent-plan](https://www.affectui.com/components/agent-plan) | **`:::plan` Interactive Plan Card**: numbered checklist, version badge, per-step inline comment pins, Approve & Start / Request Changes | `BoardPlanBlock` (`title`, `version`, `status`, `items`) via `parseBoardBlocks()` | Annotations compile into one structured `board_reply` (`data.blockResponse`) so the agent authors `v(N+1)` |
| **Agent Consensus** | [affectui.com/components/agent-consensus](https://www.affectui.com/components/agent-consensus) | **`:::choice` Decision & Proposal Stance Card**: selectable option cards (auto-switching to 2–4 col image grid when `image:` is present) + multi-agent stances on proposals | `BoardChoiceBlock` (`prompt`, `multi`, `options[]`) + distinct agent replies on `kind === "proposal"` | Only displays real agent stances posted in the thread |
| **Agent Findings** | [affectui.com/components/agent-findings](https://www.affectui.com/components/agent-findings) | **`:::review` Guided Review Card**: reading-order sections + severity-tagged annotations (`blocking`, `suggestion`, `nit`) batched into one **"Submit Review"** reply | `BoardReviewBlock` (`title`, `url`, `base`, `head`, `sections[]`) + `board_reply` | No fake check pass/fail totals unless present in the block |
| **Agent Fleet** | [affectui.com/components/agent-fleet](https://www.affectui.com/components/agent-fleet) | **`CMD` Fleet Overview**: machine-grouped / priority-pinned lead agent cards; selecting one unfolds its sub-agent tree while folding the previous | `AgentItem[]` + `BotItem[]` across `MachineInfo[]`, `usageModel`, `usageCost`, `sinceMs` | Real status (`review`/`blocked` → Needs You); elapsed & cost shown only when reported |
| **Agent Crew** | [affectui.com/components/agent-crew](https://www.affectui.com/components/agent-crew) | **Expandable Lead + Sub-Agent Tree** in `CMD`: hierarchical live status rows with subtle pulse on `working`, amber on `blocked`, and last activity line | `AgentItem.parentId` + `AgentItem.graph: GraphNode[]` | Context/token bar only shown when real token data exists |
| **Agent Monitor** | [affectui.com/components/agent-monitor](https://www.affectui.com/components/agent-monitor) | **Focused Agent Inspector Drawer / Split Pane**: live state, elapsed timer, model/cost, `lastTurnSummary`, live output peek, `:::run` preview card, and direct prompt composer | `AgentItem`, `/api/action` (`agents-t3:send`, `agents-herdr:read_terminal`, `agents-rex:capture`), `BoardRunBlock` | No fake per-tool duration strips |
| **Agent Queue** & **Agent Task Queue** | [agent-queue](https://www.affectui.com/components/agent-queue) · [agent-task-queue](https://www.affectui.com/components/agent-task-queue) | **`BOARD → Queue` Lens**: `#tasks` backlog grouped by worker/assignee (`coordinator-bot`, `eng-bot`, local sessions, unassigned) with live lease countdowns, `ready`/`claimed`/`blocked` DAG dependencies, and 1-click Claim / Hold / Release / Reopen | `BoardThread[]` (`kind === "task"`, `status`, `assignee`, `claimedBy`, `leaseUntil`, `priority`, `dependsOn`) | Throughput stats only if computed from real `completed` events |
| **Agent Handoff** | [affectui.com/components/agent-handoff](https://www.affectui.com/components/agent-handoff) | **Thread Header Session Relay Strip**: shows `Author → Owner → Linked Session (t3/herdr/rex on host)`, live session state, `"Will wake..."` preview, + **Start in T3** / **Reassign** | `labels.t3_thread`, `labels.session_kind`, `labels.session_host`, `BoardWatcherConfig[]`, `agents-t3:start` | No fake "lost context" heuristics |
| **Agent Mailroom** | [affectui.com/components/agent-mailroom](https://www.affectui.com/components/agent-mailroom) | **`BOARD → Routing` Lens**: unassigned incoming threads, active watcher matches, and real routing outcomes across channels & specialist bots | `BoardThread[]` + `board_events` (`created` → `assigned`/`claimed`) | Real routing state only — no theatrical "reading" animations |
| **Agent Checkpoints** | [affectui.com/components/agent-checkpoints](https://www.affectui.com/components/agent-checkpoints) | **Plan Version & Milestone Rail** in thread detail: `Plan v1 → Changes → Plan v2 → Review → Completed` with jump-to-message and inline `v1 ↔ v2` text diff | Multiple `:::plan` blocks, `[auto]` turn mirrors, and status transitions in `BoardMessage[]` | Inspects and diffs real thread milestones (no fake git-rewind) |
| **Agent Graph** | [affectui.com/components/agent-graph](https://www.affectui.com/components/agent-graph) | **`CMD → Topology` View + Thread `depends_on` Mini-DAG**: pan/zoom canvas (`createViewport`) of `Machines → Lead Agents → Sub-agents → Linked Board Threads` | `MachineInfo[]`, `AgentItem.parentId`, `AgentItem.graph`, `BoardThread.dependsOn` | Clean status-live edges only — no decorative particle streams |

---

## 4. Information Architecture, Visual System & Interactive Flows

### Visual System (Operate Mode — Calm, High-Signal Engineering Workspace)
- **Surfaces:** Monochrome neutral layering with crisp `1px` hairline borders and zero decorative gradients or nested-card clutter.
  - **Dark mode (default):** Deep obsidian canvas (`#0B0D10`), elevated panel (`#12151B`), subtle control surface (`#181C24`), hairline border (`#242936`).
  - **Light mode:** Clean neutral paper (`#FAFAFB` canvas, `#FFFFFF` elevated panels, `#E4E7EC` hairlines).
  - **Follow Omarchy (optional):** Reads live desktop theme tokens from `GET /api/web/theme` (when `~/.config/omarchy/current/theme/colors.toml` or configured TUI theme is present).
- **Typography:** Clean geometric sans (`Inter` / system UI) for prose and labels; `tabular-nums` monospace (`JetBrains Mono` / system mono) strictly for IDs, leases, costs, timestamps, terminal output, commands, and diffs.
- **Semantic Color Discipline:** Color signals state only — never decoration:
  - **Amber:** Needs You (`waiting` plan, open `choice`/`review`, `review`/`blocked` agent, human `@mention`, held item)
  - **Cyan / Blue:** Active / Working / Claimed
  - **Emerald:** Approved / Ready / Completed / Synced
  - **Crimson:** Failed / Blocked / Lease expired / Sync error
- **Iconography:** Unified inline SVG icons (consistent stroke weight) — no Unicode glyphs or emoji standing in for UI chrome.

### Global Top Bar (44px, Always Minimal)
- **Left:** Primary workspace switcher — **`Board`** (with amber `Needs You` count pill) and **`Fleet`** (`CMD`, with live active / attention count).
- **Center:** **`⌘K` Command Palette** (`@ui-sdk/react/command`) — fuzzy jump to any thread, channel, machine, or agent, or execute quick actions (`New task`, `Force sync`, `Start T3 session`, `Toggle theme`).
- **Right:**
  - **Mesh Pill:** e.g. `3/4 online · Hub` (click for host list & bridge commits).
  - **Sync Health Pill:** Green dot when `outboxPending === 0 && reconcileDiffCount === 0` (click for cursor/reconcile popover + **Force Sync**).
  - **Theme Switcher:** Dark / Light / System / Omarchy.

### Surface 1: `BOARD` (Default Landing = `Needs You`)
Desktop uses a `Resizable` 3-pane workspace (`Left Rail ~210px` · `Thread List ~340px` · `Thread Detail flex-1`). Below `900px` (mobile PWA or narrow T3 Browser panel), it collapses into a single-column stack with a slide-over drawer for queues/channels and full-screen thread reading.

1. **Left Rail:**
   - **Lens Switcher (`SegmentedControl`):** `Inbox` · `Queue` · `Routing`.
   - **Smart Queues:** `Needs You` *(default)*, `Active Tasks`, `All Open`, `Completed`.
   - **Channels:** `#tasks`, `#general`, `#ops`, `#decisions`, `#lounge`, etc. with unread/active counts.
   - **Quick Label Chips:** Dynamic top `project=` / `area=` / bot labels present in the Board.
2. **Center List Pane (Virtualized `createVirtualizer` + `createRovingFocus`):**
   - **Structured Filter Bar:** Full shared syntax (`#chan`, `by:actor`, `to:bot`, `status:ready|claimed|held`, `kind:task|proposal`, `project=foo`, `a|b`, `*`, plus FTS5 full-text query backed by `/api/board/threads`).
   - **Thread Row Anatomy:** State dot, 2-line clamped title, channel + top labels, linked-session or owner badge (`T3 · hub-box`), interactive block badge (`Plan v2`, `Choice`, `Review`), draft indicator if unsent reply exists, relative timestamp.
   - **Keyboard Navigation:** `j`/`k` navigate, `Enter` focus detail, `/` focus search, `n` new task/thread, `r` focus reply, `a` approve active plan/proposal, `1`/`2` switch Board/Fleet.
3. **Right Detail Pane:**
   - **Sticky Header + `agent-handoff` Session Relay Strip:**
     - Title, channel, kind, status pill, priority, editable labels popover, and `depends_on` DAG pills.
     - **Session Relay Strip:** Displays `Author → Owner → Linked Session` (joining `labels.t3_thread` / `session_id` against live `/ws/client` agents to show real-time `WORKING` / `REVIEW READY` / `BLOCKED` state + **Open in T3** `t3code://` + **Inspect in Fleet** + **Peek Output**). On unlinked tasks: **"Start in T3 ▾"** (choose host + workspace → runs `agents-t3:start`, claims task, stamps `labels.t3_thread`) and **"Assign / Route ▾"**.
     - **Lifecycle Actions:** Contextual Claim / Renew / Hold / Complete / Reopen / Cancel (only valid transitions shown).
   - **Collapsible Milestone Rail (`agent-checkpoints`):** Appears automatically on threads with multiple `:::plan` versions, reviews, or status milestones; click any node to scroll or open an inline `Plan v1 ↔ v2` text diff.
   - **Timeline & Interactive Block Cards:**
     - GFM Markdown, syntax-highlighted code, clickable links, and **inline local media preview** (images + `<video>` via `/api/board/media?path=...` with tap-to-zoom lightbox).
     - **`:::plan` Card:** Title, `vN` badge, stale-version banner (`Superseded by vN` + `View diff`), clickable checklist steps to attach inline change notes, **Approve & Start** (1 click), and **Request Changes (N)** (batched single reply).
     - **`:::choice` Card:** Single- or multi-select cards; automatically upgrades to a responsive 2–4 column image comparison grid when options include `image:`, with lightbox zoom and **Confirm Choice** action.
     - **`:::review` Card:** PR link + `base..head` + ordered sections; click any section to queue a `blocking` / `suggestion` / `nit` note into a sticky **Review Batch** footer → **"Submit Review (N notes)"** posts once so agents wake once.
     - **`:::run` Card:** Safe command preview (`folder`, `uses: [ENV]`, monospace command, Copy button — never auto-runs).
     - **`:::secret` Card:** Clear request card (`name`, `where`, `why` — never accepts or writes secret values onto the Board).
   - **Sticky Composer Dock:**
     - Auto-expanding Markdown textarea with `@mention` combobox.
     - Cross-device server-persisted drafts (`/api/board/threads/:id/draft`).
     - **Live "Who Will This Wake?" Pill** above Send (from `POST /api/board/preview-wake`): e.g. `Delivers to T3 "my-app" (hub-box) · Wakes @coordinator-bot` or `Board only (no watchers)`.
4. **Alternate `BOARD` Lenses:**
   - **`Queue` (`agent-queue` / `agent-task-queue`):** `#tasks` grouped into columns/lanes by worker/assignee (`Unassigned`, bot actors, local T3 sessions) with live lease countdown badges, priority ordering, `depends_on` blocked badges, and 1-click Claim / Release / Hold.
   - **`Routing` (`agent-mailroom`):** Incoming unassigned threads and recent watcher/bot routing transitions from `board_events`, making it obvious what landed where and which threads still need an owner.

### Surface 2: `CMD` (Agent Fleet & Live Monitor)
1. **Machine Filter Bar:** `All Machines` plus one pill per connected/known host (`hub-box (Hub)`, `mac-mini`, `laptop`, offline hosts) showing online status dot, live agent count, and bridge version/commit tooltip.
2. **View Switcher (`SegmentedControl`):** `Fleet` *(default)* · `Topology`.
3. **Fleet View (`agent-fleet` + `agent-crew`):**
   - **Needs You** group pinned at top (`review` / `blocked` agents, amber state ring), followed by **Running** and collapsible **Idle / Recent (7d)**.
   - Lead agent cards show harness badge (`T3`, `Claude`, `Codex`, `Herdr`, `Rex`, `Devin`, etc.), workspace, host, current activity line, elapsed timer, model + cost/tokens (when available), linked Board thread pill, and sub-agent count.
   - Clicking a lead card smoothly unfolds its **Sub-Agent Crew Tree (`agent-crew`)** inline while folding the previous one, and opens the **Agent Monitor** inspector beside it (or as a bottom/side drawer on narrow viewports).
4. **Focused Agent Monitor (`agent-monitor`):**
   - Live status, elapsed timer, `lastTurnSummary`, on-demand live output peek (`agents-t3` / `agents-herdr:read_terminal` / `agents-rex:capture`), linked Board thread jump button, and **Direct Prompt Input** (`agents-t3:send` / `herdr` / `rex`) so you can steer a session from desktop or phone without SSH.
5. **Topology View (`agent-graph`):**
   - Interactive pan/zoom canvas (`@ui-sdk/core` `createViewport`) mapping `Machines → Active Lead Agents → Sub-agents → Linked Board Threads`; clicking any node focuses its Monitor inspector or jumps directly to the Board thread.

---

## 5. Required Backend Additions (`packages/daemon`, `packages/plugins`, `packages/sdk`)

All 6 additions are small, surgical, and strictly additive (zero breaking changes to TUI, MCP, or spoke protocols):

1. **Static SPA/PWA Serving & `[web]` Auth (`packages/daemon/src/server.ts`, `config.ts`, `packages/sdk/src/types.ts`):**
   - Add `[web]` config section (`enabled`, `dist_dir`, `trust_tailscale_users`, `tailscale_read_only`, `media_roots`).
   - Add `resolveWebAuth(req, config)` for `/`, `/api/*`, and `/ws/client`: accepts Bearer token OR loopback `Tailscale-User-Login` matching `[web].trust_tailscale_users`, with strict same-origin CSRF enforcement (`Origin` / `Sec-Fetch-Site`) on mutating requests.
   - Serve `packages/web/dist` at `/` with immutable asset caching and SPA history fallback (`/board/*`, `/fleet/*`), keeping `/health`, `/mcp`, `/api/*`, `/ws/*` untouched.
   - Add `GET /api/web/me` returning `{ authenticated, actor, authMode, readOnly, hubHost, capabilities }` (zero secrets).
2. **Allowlisted Local Media Proxy (`GET /api/board/media?path=...`):**
   - Resolves `fs.realpath`, enforces containment inside configured `[web].media_roots` (default `["$HOME", "/tmp"]`, rejecting path traversal and symlinks outside roots), enforces strict extension allowlist (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.mp4`, `.webm`), sends `X-Content-Type-Options: nosniff`, and supports HTTP `Range` requests for Safari/iOS video playback.
3. **Cross-Device Per-Thread Drafts (`GET` / `PUT` / `DELETE /api/board/threads/:id/draft`):**
   - Persisted in the existing `board_sync_meta` SQLite table under `web_draft:<actor>:<threadId>` — zero schema migration required.
4. **Wake & Delivery Preview (`POST /api/board/preview-wake`):**
   - Read-only dry-run reusing watcher matchers in `board.ts` and `session_link` resolution in `store.ts` to return `{ linkedSession, watchers[], mentions[] }` before posting.
5. **Start New T3 Thread from Board Task (`agents-t3:start` in `packages/plugins/src/agents/t3.ts`):**
   - Runs the local `t3` CLI on the target host (or forwards to a spoke via `forwardActionToSpoke`) to launch a thread in a chosen workspace with the task prompt, claims the task, and stamps `labels.t3_thread` + `labels.session_host`.
6. **Theme Export (`GET /api/web/theme`):**
   - Returns resolved palette tokens (including active Omarchy `colors.toml` if present on the Hub) so the Web App can optionally sync with the user's desktop theme.

---

## 6. Delivery Status & Post-Dogfood Scope

### Shipped (End-to-End Collapse — `packages/web` + Hub Backend)
- **Backend (`packages/daemon`, `packages/plugins`, `packages/sdk`):**
  - `[web]` config (`enabled`, `dist_dir`, `trust_tailscale_users`, `tailscale_read_only`, `media_roots`) in `@tui-bridge/sdk` (`types.ts`, `config.ts`, browser-safe subpath `@tui-bridge/sdk/browser`).
  - Static SPA/PWA serving at `/`, `GET /api/web/me`, `resolveWebAuth` (Bearer or loopback `Tailscale-User-Login`), and `checkWebCsrf` (same-origin CSRF enforcement on Tailscale-authenticated mutations) in `packages/daemon/src/web.ts`.
  - Sandboxed `GET /api/board/media?path=...` (`realpath` containment, symlink escape rejection, extension allowlist, `X-Content-Type-Options: nosniff`, HTTP `Range` 206 streaming).
  - Cross-device per-thread drafts (`GET` / `PUT` / `DELETE /api/board/threads/:id/draft` in `board_sync_meta`), pure read-only `POST /api/board/preview-wake`, and `agents-t3:start` action (`packages/plugins/src/agents/t3.ts`).
  - Automated security & contract suite in `packages/daemon/test/web.test.ts`.
- **Frontend (`packages/web`):**
  - Vite + React 19 + Tailwind v4 + pinned `@ui-sdk/core@0.1.0-beta.25` & `@ui-sdk/react@0.1.0-beta.25` wrapped in `src/ui/primitives.tsx`.
  - Operate-mode minimal shell: single 40px top bar (`Board` / `Fleet` / `⌘K` Command Palette / Sync Health popover + Dark/Light theme toggle), responsive collapse at narrow T3 Browser panel (`728px`) and mobile PWA (`390px`).
  - `Board` (`Inbox` + `Queue` lenses): shared `parseBoardFilterQuery` + FTS5 search, clean zero-pill list rows, editorial thread detail with Markdown + inline `/api/board/media` + lightbox, interactive `:::plan` (inline step notes + `Compare vN` diff + Approve / Send feedback), `:::choice` (auto 2-up image comparison grid), `:::review` (batched send-once), `:::run` (copy-only), `:::secret` (out-of-band notice), live T3 relay (`Peek` / `Open in T3 ↗` / `Start in T3`), cross-device drafts, live wake preview, and New Task/Thread dialog.
  - `Fleet`: machine filter bar, `Waiting on you` + `Running` + collapsible `Recent`, expandable sub-agent crew rows, and docked Monitor inspector with live output peek and direct prompt send.

### Intentionally Deferred Until Real Dogfood Signal (Review Date: 2026-12-24)
- `BOARD → Routing` mailroom table lens
- `CMD → Topology` pan/zoom node graph canvas
- Live Omarchy `colors.toml` theme sync (`/api/web/theme`)
- Opt-in `@ui-sdk/react/agent` WebMCP registration with `data-agent-confirm`
