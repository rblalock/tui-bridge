<div align="center">

# TUI Bridge

**A portable, pluggable, multi-machine AI Agent & Work Command Center in your terminal.**

Built with [`tui-sdk.dev`](https://tui-sdk.dev/) (`vercel-labs/tui`), Tailscale Hub/Spoke sync, and dual MCP — designed to be equally native for **humans** and **AI agents**.

<p>
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node 24+" />
  <img src="https://img.shields.io/badge/TypeScript-Native-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/UI-tui--sdk.dev-000000?style=flat-square&logo=vercel&logoColor=white" alt="tui-sdk.dev" />
  <img src="https://img.shields.io/badge/MCP-Domain%20%2B%20UI%20Agent-6E56CF?style=flat-square" alt="Dual MCP" />
  <img src="https://img.shields.io/badge/License-MIT-0EA5E9?style=flat-square" alt="MIT License" />
</p>

<p>
  <a href="#quick-start">Quick Start</a> ·
  <a href="#views-at-a-glance">Visual Tour</a> ·
  <a href="#how-it-works-across-computers-plugins--mcp">Architecture</a> ·
  <a href="#built-in-plugins">Plugins</a> ·
  <a href="#build-or-install-plugins-in-60-seconds">Plugin Flywheel</a> ·
  <a href="#for-ai-agents--mcp">MCP &amp; Agents</a> ·
  <a href="./AGENTS.md">AGENTS.md</a>
</p>

<br />

<img src="./docs/assets/demo.gif" alt="TUI Bridge interactive demo — CMD board lanes, split hierarchy tree + live inspector, cards grid, inline reply, nested topology graph, work & multi-host usage, fuzzy search, desk & Tailscale peers, and theme switching" width="100%" />

<sub>All screens above are rendered directly by TUI Bridge using synthetic demo data across a 3-machine fleet (<code>dev-box</code>, <code>studio-mac</code>, <code>build-mini</code>).</sub>

</div>

---

## Why TUI Bridge

- **One fleet view across every machine** — Run standalone on a single laptop, or run a Tailscale **Hub** on an always-on workstation with lightweight **Spokes** on macOS and Linux. Live agents, AI token spend, and host diagnostics merge automatically.
- **Bidirectional, not just read-only** — Inspect any coding agent, view its sub-agent tree and recent output, jump/focus its terminal or PR, copy its resume/SSH command (OSC 52), or **reply inline (`r`)** directly from the modal.
- **Agent-first dual MCP** — Every view and interaction is exposed structurally through two MCP servers: an always-on **Domain MCP** (`POST /mcp` over Tailscale + stdio) and a live **UI Component MCP** (`tui-bridge tui-mcp` via `tui/agent`) with zero screen scraping.
- **Zero-friction plugin model** — Drop a self-contained TypeScript file into `~/.config/tui-bridge/plugins/` (or point `plugins.user_dirs` at a private plugins repo). It auto-loads into the TUI, Tailscale mesh, and MCP server with zero core edits.
- **Responsive, customizable & 0% idle CPU** — Adapts from a narrow tmux split (`60×18`) to an ultrawide desk display (`240×28`). Works out of the box with 4 default tabs, or customize **tabs (`[[tabs]]`)**, **plugin placement (`tab = "ops"`, `priority`)**, and **custom color themes (`[themes.<name>]`)** in `config.toml` — alongside built-in `Obsidian`, `Midnight`, `Daylight`, and live [Omarchy](https://omarchy.org/) theme sync.

---

## Views at a Glance

<table>
  <tr>
    <td width="50%">
      <img src="./docs/assets/cmd-live.png" alt="CMD Board Status Lanes" />
      <br />
      <strong><code>1 · CMD (BOARD)</code></strong> — Weighted status lanes (<code>NEEDS YOU</code>, <code>WORKING</code>, <code>SLEEPING</code>) with thin accent rails, nested sub-agent counts (<code>u</code> toggles <code>NESTED</code>/<code>FLAT</code>), and instant switching to <code>SPLIT</code> (<code>s</code>) or <code>CARDS</code> (<code>c</code>).
    </td>
    <td width="50%">
      <img src="./docs/assets/cmd-split.png" alt="CMD Split Tree and Live Inspector" />
      <br />
      <strong><code>s · CMD (SPLIT)</code></strong> — Master-detail indented parent &amp; sub-agent hierarchy on the left paired with an always-on live Inspector on the right (<code>[r] Reply</code>, <code>[o] Open</code>, <code>[y] Copy</code>, <code>[x] Stop</code>).
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/assets/cmd-graph.png" alt="CMD Nested Topology Graph" />
      <br />
      <strong><code>g · CMD (GRAPH)</code></strong> — Live node-and-edge topology grouping agents by host/provider with clickable nested sub-agent branches and auto-zoom (<code>z</code> cycles <code>AUTO</code>/<code>COMPACT</code>/<code>BOX</code>).
    </td>
    <td width="50%">
      <img src="./docs/assets/work.png" alt="Work and Multi-Host AI Usage" />
      <br />
      <strong><code>2 · WORK</code></strong> — Auto-collapsing Calendar bar, 2-line Todoist (click <code>[ ]</code> to complete, title to open), multi-host AI Usage &amp; Quotas (<code>24H</code>/<code>7D</code>/<code>30D</code>/<code>90D</code>), and 2-line CI-badged GitHub PRs.
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./docs/assets/desk.png" alt="Desk System, Network and Docker" width="52%" />
      <br />
      <strong><code>3 · DESK</code></strong> — Cross-platform Linux &amp; macOS CPU/RAM/Battery meters + sparklines, Wi-Fi/LAN + Tailscale peer list, and smart Docker view (running first, exited collapsed).
    </td>
  </tr>
</table>

---

## How It Works Across Computers, Plugins & MCP

Start on a **single laptop** with zero config (`tui-bridge` auto-starts an embedded daemon), or promote one always-on machine to a **Tailscale Hub** so every laptop, mini, cloud agent, and AI bot shares one live state & control plane:

```mermaid
flowchart LR
  subgraph Spokes["Spoke Machines (macOS & Linux)"]
    S1["studio-mac Spoke\nClaude · Codex · Rex · Herdr\nCPU / RAM / Battery"]
    S2["build-mini Spoke\nLocal Agents · Docker\nSystem / Tailnet"]
  end

  subgraph Plugins["Zero-Dep Plugin Layer"]
    BP["Built-in Plugins\n19 auto-detected collectors"]
    UP["Drop-In & Installed Plugins\n~/.config/tui-bridge/plugins/\ntui-bridge plugin install"]
  end

  subgraph Hub["Always-On Hub (dev-box · 127.0.0.1:7742)"]
    D["tui-bridge daemon\nScheduler · Unified State Store\nCoordination Board (SQLite / XOR)\nMulti-Host Usage Merge · Action Router"]
  end

  subgraph Surfaces["Live Control Planes"]
    TUI["Human Terminal TUI\ntui-bridge (Unix socket / WS)\nBOARD · SPLIT · GRAPH · WORK · DESK\nInline Reply & Click Actions"]
    LMCP["Local Coding Agents (stdio)\nClaude Code · Codex · T3 · Cursor\ntui-bridge mcp (Domain MCP)\ntui-bridge tui-mcp (Live UI MCP)"]
    RMCP["Remote Bots & Cloud Agents\nTailscale HTTPS POST /mcp\nBearer Token or Tailscale Identity\nattention_queue · agent_output · run_action"]
  end

  S1 -- "Outbound WS /ws/spoke\nSnapshots up / Actions down" --> D
  S2 -- "Outbound WS /ws/spoke\nSnapshots up / Actions down" --> D
  BP --> D
  UP --> D
  D -- "Real-time push" --> TUI
  D -- "Local stdio JSON-RPC" --> LMCP
  D -- "tailscale serve (private TLS)" --> RMCP
```

> **Single-machine mode works identically without Tailscale:** run `tui-bridge init` (or just `tui-bridge`) and `tui-bridge mcp` on one computer, and promote it to a Hub whenever you add a second machine or remote bot.

---

## Quick Start

Requires **Node.js 24+** (`node:sqlite` and native TypeScript execution are built in).

### One-Line Install (macOS & Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/rblalock/tui-bridge/main/install.sh | bash

# Try the interactive 3-host demo immediately (zero config or API keys required)
tui-bridge --demo

# Interactive onboarding wizard (auto-detects tools, writes config.toml, prints MCP config)
tui-bridge init

# Launch your live command center
tui-bridge

# Update anytime (pulls latest main & restarts service if active)
tui-bridge update
```

> **Onboarding with an AI coding agent?** Ask Claude Code, Codex, T3 Code, or Cursor to run `tui-bridge onboard --json` — it inspects your machine, reports every auto-detected plugin and missing optional integration, and outputs ready-to-wire MCP snippets.

### Or Run From Source

```bash
git clone https://github.com/rblalock/tui-bridge.git
cd tui-bridge
pnpm install

pnpm demo      # interactive 3-host synthetic demo
pnpm start     # live TUI (auto-starts an embedded local daemon)
pnpm status    # fast non-interactive fleet summary
```

### Run as a Background Service (Optional)

```bash
# Guided setup (generates 0600 ~/.config/tui-bridge/config.toml & offers service install)
tui-bridge init

# Or install/restart the boot service directly (systemd --user on Linux, launchd on macOS)
tui-bridge service install
```

### Keyboard & Mouse Controls

| Input | Action |
| :--- | :--- |
| `1`–`9` or **click tab** | Switch between `CMD`, `WORK`, `DESK`, custom `[[tabs]]`, and `PLUGINS` |
| **Click card** / `Enter` | Open Agent Inspector (`[o]` open/focus, `[r]` inline reply, `[c]` copy command, `[x]` stop) |
| `v` or `b`/`s`/`c`/`g`/`e` | Cycle `CMD` view (`BOARD` / `SPLIT` / `CARDS`) or jump to `GRAPH` / `RECENT` (`u` subs, `z` graph zoom) |
| `/` or `Ctrl+K` | Global fuzzy search across agents, PRs, tasks, hosts, and themes |
| **Click `[ ]`** vs **title** | Complete a Todoist task vs. open it in Todoist |
| `w` or **click chip** | Switch Usage range (`24H` / `7D` / `30D` / `90D`) |
| `m` or **click host badge** | Filter all views by machine (`all` / `dev-box` / `studio-mac` / …) |
| `t` · `r` · `?` · `q` | Cycle theme · refresh plugins · shortcut help · quit |

---

## Built-In Plugins

Every plugin implements `detect()` and silently skips itself if a tool or credential isn't installed on that host — zero setup errors on a fresh machine.

| Plugin ID | Category | Scope | Auto-Detects / Configuration |
| :--- | :--- | :--- | :--- |
| `agents-sessions` | Agents | `machine` | Local Claude Code, Codex CLI, and Hermes sessions |
| `agents-herdr` | Agents | `machine` | `herdr-core` (`hc`) / `herdr-app` &amp; legacy `herdr` (`read`, `send`, `interrupt`, `spawn`) |
| `agents-rex` | Agents | `machine` | [Superlogical Rex](./docs/rex.md) event-driven collector, OSC 7501 status & sub-tasks, `focus`/`send`/`interrupt`, `rex open` |
| `agents-t3` | Agents | `machine` | Local T3 Code threads &amp; sub-agents (`~/.t3`) |
| `agents-devin` | Agents | `account` | Devin Cloud v3 API (`DEVIN_API_KEY`, `[agents-devin]`, or keyring; supports inline reply) |
| `agents-cursor` | Agents | `account` | Cursor Cloud API (`CURSOR_API_KEY` or keyring) |
| `work-calendar` | Work | `account` | `[[calendar]]` ICS feeds in `config.toml` |
| `work-todoist` | Work | `account` | `TODOIST_API_TOKEN` or `[todoist]` in `config.toml` |
| `work-github` | Work | `account` | Existing `gh auth login` (optional `[github] owners = [...]`) |
| `work-linear` | Work | `account` | Strictly opt-in (`[linear] enabled = true` + `LINEAR_API_KEY`) |
| `usage-aggregator` | Usage | `machine` | Claude, Codex, Gemini, Devin &amp; T3 tokens/costs/quotas (merged across hosts on Hub) |
| `desk-system` | Desk | `machine` | Cross-platform Linux `/proc` &amp; macOS `vm_stat`/`pmset` |
| `desk-network` | Desk | `machine` | Wi-Fi/LAN link, signal, throughput &amp; `tailscale status --json` |
| `desk-rex` | Desk | `machine` | [Superlogical Rex](./docs/rex.md) server status, connected clients &amp; clickable listening dev ports (`terminal.ports`) |
| `desk-docker` | Desk | `machine` | Local Docker daemon (running containers first, exited collapsed) |
| `weather` | Custom (`WEATHER` tab) | `account` | Free local weather, wind, 24h temp curve, NOAA tides, marine swell &amp; live RainViewer pixel radar (`[weather] spot = "..."`, zero API keys) |
| `xor` | Custom (`XOR` tab) | `account` | [System of Reason](https://systemofreason.com/docs) running dashboard: account balance, SQLite/KV memories, recent files, pages &amp; automations (`XOR_KEY` or `[xor] api_key`) |
| `vercel` | Custom (`VERCEL` tab) | `account` | Vercel deployments, build-time curve, on-demand Build &amp; Runtime Log modals, Edge Region world map, 7d Edge Requests/Bandwidth/Function usage &amp; live activity feed (auto-detects Vercel CLI auth or `VERCEL_TOKEN`) |
| `posthog` | Custom (`POSTHOG` tab) | `account` | PostHog HogQL traffic &amp; Web Vitals curves, live visitor geo world map, clickable event stream, `$exception` crash alerts &amp; feature flags (`POSTHOG_API_KEY` or `[posthog] api_key`) |

## Build or Install Plugins in 60 Seconds

Every plugin is a **single zero-dependency TypeScript file** (Node 24 native TS). Once verified and loaded, it automatically populates the **responsive TUI**, **Attention Queue**, **Tailscale Hub/Spoke mesh**, and **Domain MCP server** (`<pluginId>__<toolName>`).

```mermaid
flowchart LR
  P["1. Ask Agent or Pick Source\ntui-bridge plugin prompt\nor plugin install <src>"] --> D["2. Live Contract & Scaffold\ntui-bridge plugin docs\ntui-bridge plugin new"]
  D --> V["3. Headless Verification\ntui-bridge plugin verify\nManifest + 4 TUI Sizes"]
  V --> R["4. Hot Reload\ntui-bridge service restart"]
  R --> L["Live Everywhere\nTUI + Attention Queue\nTailscale Mesh + MCP Tools"]
```

### Install an Existing Plugin (1 Command)

Install from a GitHub repo, subpath, raw `.ts` URL, or local directory — TUI Bridge stages and runs `verifyPlugin()` **before** activating so a broken plugin never takes down your daemon:

```bash
# Install bundled examples (see ./examples/plugins/)
tui-bridge plugin install ./examples/plugins/http-health
tui-bridge plugin install ./examples/plugins/vercel-deploys

# Or install directly from GitHub (shorthand, subpath, @branch, or raw .ts URL)
tui-bridge plugin install owner/repo
tui-bridge plugin install owner/repo/plugins/my-widget@main

# Remove a drop-in plugin anytime
tui-bridge plugin remove http-health
```

### Build a New Plugin With One Prompt (Any AI Coding Agent)

Generate a battle-tested prompt tailored to what you want and paste it into Claude Code, Codex, T3 Code, or Cursor:

```bash
# Prints a complete agent prompt (add --copy to copy straight to clipboard)
tui-bridge plugin prompt "Show my Vercel deployments in WORK and alert on failed builds" --copy
```

Or install the bundled [Agent Skill](./.agents/skills/tui-bridge-plugin/SKILL.md) once across your coding agents:

```bash
npx skills add rblalock/tui-bridge
```

Your agent will call `tui-bridge plugin docs` (or `tui-bridge plugin docs --json`) to read the live contract and machine environment, scaffold with `tui-bridge plugin new <id> --kind <kind>`, verify across all 4 responsive breakpoints with `tui-bridge plugin verify`, and reload via `tui-bridge service restart`.

### Private Plugins, Custom Tabs & Custom Themes

Keep personal integrations outside this repository and tailor pages, plugin placement, and color palettes in `~/.config/tui-bridge/config.toml` (full guide: [docs/customization.md](./docs/customization.md) or `tui-bridge docs customization`):

```toml
# ~/.config/tui-bridge/config.toml
[ui]
theme = "catppuccin"     # omarchy | obsidian | midnight | daylight | <custom>
cmd_mode = "board"       # board | split | cards | graph | recent

[[tabs]]
id = "ops"
label = "OPS"
plugins = ["vercel-deploys", "http-health", "desk-docker"]
exclusive = true         # move these plugins onto the OPS tab (keys 1-9)

[themes.catppuccin]
label = "Catppuccin Mocha"
base = "obsidian"        # inherits any omitted color keys automatically
bg = "#1e1e2e"
panel = "#181825"
blue = "#89b4fa"
teal = "#94e2d5"

[plugins]
disabled = []
user_dirs = ["~/my-private-tui-bridge-plugins"]
```

You can also place any plugin onto a custom or built-in page with a single line inside its `[<plugin-id>]` block (`tab = "ops"`, `priority = 10`, `hidden = false`). See [examples/plugins/](./examples/plugins/), [docs/customization.md](./docs/customization.md), and [docs/creating-a-plugin.md](./docs/creating-a-plugin.md).

---

## Multi-Machine Tailscale Mesh

Connect all of your machines over private Tailscale HTTPS + WebSockets without opening a single public port:

```bash
# Print tailored tailscale serve, Spoke, and MCP setup for this host
node packages/cli/src/cli.ts tailscale setup
```

- **Hub** (`role = "hub"`): Binds to `127.0.0.1:7742` and is exposed privately on your tailnet via `tailscale serve --bg http://127.0.0.1:7742`.
- **Spokes** (`role = "spoke"`): Connect outbound to `https://<hub>.<tailnet>.ts.net`, push live snapshots on change, handle laptop sleep/wake automatically, and run forwarded actions.

See [docs/tailscale-mcp.md](./docs/tailscale-mcp.md) for the complete guide.

---

## For AI Agents & MCP

TUI Bridge exposes **two complementary MCP surfaces** so agents never need screenshots or fragile terminal scraping:

### 1. Always-On Domain MCP (24/7, no TUI required)

<details open>
<summary><strong>Local stdio (Claude Code, Codex, T3 Code, Cursor)</strong></summary>

```json
{
  "mcpServers": {
    "tui-bridge": {
      "command": "tui-bridge",
      "args": ["mcp"]
    }
  }
}
```
</details>

<details open>
<summary><strong>Remote Streamable HTTP over Tailscale (remote bots &amp; cloud agents)</strong></summary>

```json
{
  "mcpServers": {
    "tui-bridge": {
      "url": "https://<hub-host>.<tailnet>.ts.net/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TUI_BRIDGE_TOKEN>"
      }
    }
  }
}
```

- **Auth options (no OAuth flow):**
  1. **Scoped Bearer Token:** Set `[mcp] auth_token` (isolated from `[daemon] auth_token`) or reuse `[daemon] auth_token` in `~/.config/tui-bridge/config.toml`. Clients without custom header support may use `?token=<token>` or the built-in stdio bridge `tui-bridge mcp --hub https://<hub-host>.<tailnet>.ts.net` (reads `TUI_BRIDGE_MCP_TOKEN` / `TUI_BRIDGE_TOKEN`).
  2. **Zero-Token Tailscale Identity (opt-in):** Add `trust_tailscale_users = ["you@example.com"]` (or `trust_tailscale_ips = [...]` for tagged nodes) under `[mcp]` on a loopback-bound Hub behind `tailscale serve`. Read-only by default (`tailscale_read_only = true`); clients connect with just the URL.
- **Quick verify:**
  ```bash
  curl -sS -X POST https://<hub-host>.<tailnet>.ts.net/mcp \
    -H "Authorization: Bearer $(awk -F'"' '/^auth_token/{print $2}' ~/.config/tui-bridge/config.toml | tail -n1)" \
    -H "Content-Type: application/json" \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```
</details>

**MCP 2026 (`2026-07-28`) Tools, Resources & Live Events:**
- **Tools:** `attention_queue`, `fleet_status`, `agent_detail`, `agent_output`, `fleet_search`, `bots_status`, `work_overview`, `usage_summary` (with `byHost` & `topModels`), `desk_status`, `container_logs`, `machines_list`, `events_recent`, `plugins_status`, `config_summary`, `refresh`, `run_action`, plus plugin tools (`agents-rex__sessions`/`capture`/`ports`/`clients`, `work-github__pr_checks`, `agents-herdr__read_terminal`, and any drop-in `<pluginId>__<toolName>`), returning both `content` and `structuredContent`.
- **Resources & Live Events (`subscriptions/listen`):** Subscribe over Streamable HTTP SSE (`POST /mcp` `subscriptions/listen` or `GET /mcp`) to `tui-bridge://snapshot`, `tui-bridge://attention`, `tui-bridge://events`, `tui-bridge://config/ui`, and `tui-bridge://docs/customization` for real-time `notifications/resources/updated` & `notifications/message` pushes.
- **Prompts:** `morning_briefing`, `triage_blocked_agents`, `cost_audit`.

### 2. Live UI Component MCP (`tui/agent`)

Connect an MCP client to `tui-bridge tui-mcp` to inspect and drive an open TUI window structurally via `snapshot` and `act` across all `definePrimitive` components (`bridge-controller`, `agent-grid`, `agent-graph`, `agent-inspector`, `command-palette`, `usage-panel`, `desk-section`).

### 3. Security Model

- HTTP/WS binds to `127.0.0.1` by default; remote access uses private Tailscale HTTPS + bearer token authentication.
- Mutating actions are **denied by default** over MCP unless explicitly allowlisted under `[mcp] allow_actions` in `~/.config/tui-bridge/config.toml` (`chmod 600`).

### 4. Agent-First Plugin Authoring

- **Generate a drop-in prompt:** `tui-bridge plugin prompt "<what you want>" --copy`
- **Give your agent the live environment & contract:** `tui-bridge plugin docs` (or `--json`) and `tui-bridge onboard --json`
- **Install the bundled [Agent Skill](./.agents/skills/tui-bridge-plugin/SKILL.md):** `npx skills add rblalock/tui-bridge`
- **Reference examples:** [`examples/plugins/http-health`](./examples/plugins/http-health/index.ts), [`examples/plugins/vercel-deploys`](./examples/plugins/vercel-deploys/index.ts), [AGENTS.md](./AGENTS.md), and [docs/creating-a-plugin.md](./docs/creating-a-plugin.md).

For extending the interactive TUI itself with `definePrimitive` and `tui/agent`, see the upstream [`tui-sdk.dev` Agents Guide](https://tui-sdk.dev/docs/guides/agents) and [`vercel-labs/tui`](https://github.com/vercel-labs/tui).

---

## Development

```text
packages/
  sdk/       Plugin SDK, normalized types, zero-dep TOML parser, contract verifier
  plugins/   Cross-platform built-in collectors (Agents, Work, Usage, Desk)
  daemon/    Scheduler, state store, multi-host usage merge, Tailscale Hub/Spoke WS, Domain MCP
  tui/       Responsive vercel-labs/tui client, PixelSurface, zero-idle motion, definePrimitive UI
  cli/       Unified CLI (`tui-bridge`, `daemon`, `mcp`, `tui-mcp`, `status`, `plugin`, `tailscale`, `service`)
```

```bash
pnpm typecheck
pnpm test
node packages/cli/src/cli.ts plugin verify
```

## License

[MIT](./LICENSE)
