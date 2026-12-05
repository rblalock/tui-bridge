---
name: tui-bridge-plugin
description: Build, configure, verify, and load a TUI Bridge plugin (drop-in user plugin or built-in collector) for agents, work lanes, usage/quotas, host diagnostics, custom widgets, or MCP tools. Use whenever the user asks to add a plugin, integrate a new service/tool into TUI Bridge, or extend TUI Bridge's TUI/MCP.
---

# Authoring TUI Bridge Plugins

TUI Bridge plugins are self-contained TypeScript modules exporting a `PluginManifest`. Once verified and loaded, a single plugin automatically populates:
- The interactive responsive **TUI** (all 4 breakpoints: `60×18`, `100×30`, `160×40`, `240×28`)
- The **Attention Queue** (`tui-bridge status` and the `attention_queue` MCP tool)
- The **Tailscale Hub/Spoke mesh** (machine-scoped plugins push snapshots to the Hub automatically)
- The **Domain MCP server** (`POST /mcp` & `tui-bridge mcp` stdio — custom `mcpTools` register as `<pluginId>__<toolName>`)

## 1. Choose Drop-In, Install Existing, or Built-In

- **Install an existing plugin (1 command, auto-verified before activating):**
  - `tui-bridge plugin install <owner/repo[/subpath]|git-url|raw-ts-url|local-path>` (e.g. `tui-bridge plugin install ./examples/plugins/http-health`)
  - Remove anytime with `tui-bridge plugin remove <plugin-id>`.
- **Inspect the current machine first (recommended when onboarding a user):**
  - `tui-bridge onboard --json` (shows Node version, config path, detected plugins, Tailscale DNS, daemon status, and MCP snippets)
  - `tui-bridge plugin docs --json` (shows live plugin paths, installed drop-ins, examples, and full contract)
- **Drop-in user plugin (default — recommended for personal, private, or quick integrations):**
  - Location: `~/.config/tui-bridge/plugins/<plugin-id>/index.ts` (or any directory listed under `[plugins] user_dirs = [...]` in `~/.config/tui-bridge/config.toml`).
  - Requires **zero edits** to the TUI Bridge repo and survives `tui-bridge update`.
  - Can also override a built-in plugin by exporting the same `id`.
- **Built-in public plugin (when contributing to the `tui-bridge` repo):**
  - Location: `packages/plugins/src/<category>/<name>.ts`, registered in `packages/plugins/src/index.ts` inside `builtinPlugins()`.

## 2. Scaffold the Plugin

Run the built-in generator with the matching `--kind`:

```bash
tui-bridge plugin new <plugin-id> --kind <kind>
```

Available `--kind` values:
- `agent-source` → `agents`, `recentAgents`, `bots` (shown on `CMD` tab & topology graph)
- `work-source` → `workLanes` (shown on `WORK` tab — PRs, tasks, deploys, alerts, calendars)
- `usage-source` → `usage` (merged into `WORK` AI Usage & Quotas across hosts)
- `host-source` → `hostSections`, `machineMeta` (shown on `DESK` tab — GPU, K8s, Docker, system)
- `custom-widget` → `customWidgets` (declarative meters, key-values, sparklines, rows)

Optional: pass `--dir ~/my-private-plugins` to scaffold into a custom `user_dirs` folder instead of `~/.config/tui-bridge/plugins/`.

## 3. Implement the Plugin

Read [references/contract.md](./references/contract.md) (or run `tui-bridge plugin docs`) for the exact TypeScript interfaces of `PluginManifest`, `PluginContext`, `PluginCollectResult`, actions, and MCP tools.

### Hard Rules for Drop-In Plugins (Node 24 Native TypeScript)
1. **Zero third-party imports** — `~/.config/tui-bridge/plugins/` sits outside the repo's `node_modules`. Use only Node 24 built-ins (`node:fs`, `node:child_process`, `node:path`, `node:os`, `node:sqlite`, `fetch`, etc.). Do **not** import `@tui-bridge/sdk` in a drop-in plugin.
2. **Erasable TypeScript syntax only** — Node 24's built-in type stripper rejects `enum`, `namespace`, and constructor parameter properties (`constructor(public x: number)`). Use plain `type` / `interface` and `const` objects.
3. **Export cleanly** — use `export default plugin;` (or `export const plugin = ...`).
4. **Never write to `stdout`** — `stdout` is reserved for stdio MCP JSON-RPC framing. Always use `ctx.log("info" | "warn" | "error", msg)`.
5. **Never crash in `detect()` or `collect()`** — return `false` quickly in `detect(ctx)` if a CLI binary, socket, or credential is missing. Return `{}` or set `error` on a lane/section on transient network failures.
6. **Never leak secrets** — keep tokens, raw headers, and credentials out of returned snapshots, `meta`/`detail` strings, logs, and MCP tool payloads.

### Reading Config & Credentials
Any `[<plugin-id>]` table in `~/.config/tui-bridge/config.toml` (`chmod 600`) is automatically passed into `detect(ctx)` and `collect(ctx)` as `ctx.config`:

```toml
# ~/.config/tui-bridge/config.toml
[work-vercel]
token = "vcp_..."
team_id = "team_..."
```

Inside your plugin, support both `ctx.config` and environment variables:
```ts
const token = String(ctx.config.token || process.env.VERCEL_TOKEN || "");
```

### Placing Plugins on Custom Tabs & Customizing Themes (`config.toml`)
Run `tui-bridge docs customization` for the full reference. Users (or agents) can customize where any plugin appears without editing plugin code:
- **1-line plugin placement** inside `[<plugin-id>]` (auto-creates a custom tab if `"ops"` isn't declared in `[[tabs]]`!):
  ```toml
  [http-health]
  urls = ["https://api.example.com/health"]
  tab = "ops"        # "work" | "desk" | any custom tab slug
  priority = 10      # lower = further left / higher up
  hidden = false     # hide from TUI while keeping MCP tools active
  ```
- **Custom tabs (`[[tabs]]`)** — add pages (`OPS`, `BIZ`, etc.) or override built-in tabs (`plugins = [...]`, `layout = "auto"|"columns"|"grid"|"rows"`, `columns = 3`, `exclusive = true`, `hidden = true`).
- **Custom themes (`[themes.<name>]`)** — inherit from `base = "obsidian" | "midnight" | "daylight"` and override any hex keys (`bg`, `panel`, `blue`, `teal`, `green`, `amber`, `red`, `violet`, etc.); activate via `[ui] theme = "<name>"`.

### Scope: `"machine"` vs `"account"`
- Use `scope: "machine"` for local tools/metrics (CLIs, local processes, GPUs, Docker, local agent sessions) so every spoke runs the plugin and pushes its data to the Hub.
- Use `scope: "account"` for cloud APIs (GitHub, Vercel, Linear, Stripe, Devin) so the Hub deduplicates account-wide data instead of polling it redundantly on every spoke.

## 4. Verify Before Activating

Always verify the plugin headlessly before loading it into the live daemon:

```bash
tui-bridge plugin verify ~/.config/tui-bridge/plugins/<plugin-id>/index.ts
```

`plugin verify` validates the manifest (`id`, `name`, `pollIntervalMs`, `collect`), executes `detect()` and `collect()`, checks for slow polls (> 8s), and headlessly renders all 4 TUI tabs across all 4 responsive terminal sizes (`60×18`, `100×30`, `160×40`, `240×28`) using `tui`'s `createTestApp`.

If you edited built-in repo files, also run `pnpm typecheck && pnpm test`.

## 5. Load Into the Running Daemon

TUI Bridge discovers drop-in plugins at **daemon startup** (no filesystem watcher):

1. **If running as a background service (recommended):**
   ```bash
   tui-bridge service restart
   ```
   (Runs `systemctl --user restart tui-bridge.service` on Linux or reloads `dev.tuibridge.daemon` via `launchctl` on macOS.)
2. **If running standalone (embedded daemon):** quit and relaunch `tui-bridge`.
3. **Confirm it's live:**
   ```bash
   tui-bridge status
   ```
   Your plugin should appear under `Plugins` and its output should populate `CMD`, `WORK`, or `DESK` (and the `PLUGINS` tab in the TUI).
4. **If the plugin defines mutating `actions` you want remote AI agents to call via MCP `run_action`:** add `"<plugin-id>:<action-id>"` to `[mcp] allow_actions` in `~/.config/tui-bridge/config.toml`, then run `tui-bridge service restart`. Read-only `mcpTools` are auto-exposed immediately as `<pluginId>__<toolName>`.

## 6. Extending the TUI Itself & Underlying References

Most integrations only need a data plugin above — the TUI renders normalized `agents`, `workLanes`, `hostSections`, `customWidgets`, and `usage` automatically.

When modifying TUI views or interactive controls in `packages/tui/`:
- Every interactive component MUST be authored with `definePrimitive` from `tui` (`vercel-labs/tui`) so humans and `tui/agent` MCP (`snapshot` / `act`) share the exact same actions.
- Never add idle fixed-FPS loops; use `tui`'s on-demand `createSpring` / `createTransition`.
- **Underlying references:**
  - Agent-driven TUI primitives & `tui/agent` MCP guide: https://tui-sdk.dev/docs/guides/agents
  - Upstream `tui` SDK source, primitives & examples: https://github.com/vercel-labs/tui
  - Full TypeScript SDK contract (in repo): `packages/sdk/src/types.ts`
  - Reference TUI primitives (in repo): `packages/tui/src/primitives.ts`
  - Built-in plugin examples (in repo): `packages/plugins/src/`
