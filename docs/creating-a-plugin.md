# Creating a TUI Bridge Plugin

Plugins are self-contained TypeScript modules exporting a `PluginManifest`. Drop-in plugins require **zero external dependencies**, survive `tui-bridge update`, and automatically wire into the responsive TUI, Attention Queue, Tailscale Hub/Spoke mesh, and Domain MCP server.

---

## Option 1: Let Your Coding Agent Build (or Install) It

1. **Generate a ready-to-paste prompt** for Claude Code, Codex, Cursor, or T3 Code:
   ```bash
   tui-bridge plugin prompt "Monitor Vercel deployments in WORK and alert on failed builds" --copy
   ```
2. **Or install the bundled Agent Skill** (follows the open [Agent Skills](https://github.com/vercel-labs/skills) standard):
   ```bash
   npx skills add rblalock/tui-bridge
   ```
3. **Or install an existing community/example plugin directly** (stages & verifies before activating):
   ```bash
   tui-bridge plugin install ./examples/plugins/http-health
   tui-bridge plugin install owner/repo/path/to/plugin
   ```

Any coding agent can also inspect this machine's live environment and complete TypeScript contract on demand via:

```bash
tui-bridge onboard --json
tui-bridge plugin docs --json
```

---

## Option 2: Build It Yourself (Step by Step)

### 1. Scaffold a Kind-Appropriate Starter

```bash
tui-bridge plugin new work-vercel --kind work-source
```

Available `--kind` values:

| Kind | Output Field | Where It Appears |
| :--- | :--- | :--- |
| `agent-source` | `agents`, `recentAgents`, `bots` | `CMD` live cards, topology graph, Inspector/Reply modal |
| `work-source` | `workLanes` | `WORK` tab (click items to open URL or complete checkboxes) |
| `usage-source` | `usage` | `WORK` AI Usage & Quotas (merged across Hub + Spokes) |
| `host-source` | `hostSections`, `machineMeta` | `DESK` tab (meters, sparklines, key-values, rows) |
| `custom-widget` | `customWidgets` | Declarative meters, key-values, sparklines, and lists |

This creates `~/.config/tui-bridge/plugins/<id>/index.ts`. To keep personal or team plugins in a separate private git repo, add it to `~/.config/tui-bridge/config.toml`:

```toml
[plugins]
user_dirs = ["~/my-private-plugins"]
```

You can also override any built-in plugin by exporting a user plugin with the same `id`.

### 2. Configure Your Plugin (`config.toml` → `ctx.config`)

Any `[<plugin-id>]` section in `~/.config/tui-bridge/config.toml` (`chmod 600`) is automatically passed to `detect(ctx)` and `collect(ctx)` via `ctx.config`:

```toml
[work-vercel]
token = "vcp_..."
team_id = "team_..."
```

Inside your plugin, read from `ctx.config` with an environment variable fallback:

```ts
const token = String(ctx.config.token || process.env.VERCEL_TOKEN || "");
```

### 3. Follow Drop-In Runtime Rules (Node 24 Native TypeScript)

Drop-in plugins execute directly via Node 24's built-in TypeScript stripping outside the repo's `node_modules`:

- **Node built-ins & `fetch` only** — do not import `@tui-bridge/sdk` or third-party npm packages in drop-in plugins.
- **Erasable TS syntax only** — avoid `enum`, `namespace`, and constructor parameter properties.
- **Never write to `stdout`** — `stdout` is reserved for stdio MCP JSON-RPC. Use `ctx.log("info" | "warn" | "error", msg)`.
- **Graceful `detect(ctx)`** — return `false` quickly if a tool or token isn't configured on that host; never throw on missing binaries or credentials.
- **Choose the right `scope`:**
  - `scope: "machine"` for local host tools/agents/metrics (runs on every spoke and pushes to the Hub).
  - `scope: "account"` for cloud APIs (deduplicated on the Hub).
- **Export format:** `export default plugin;` (or `export const plugin = ...`).

### 4. Complete Contract Reference

See [`.agents/skills/tui-bridge-plugin/references/contract.md`](../.agents/skills/tui-bridge-plugin/references/contract.md) (or [`packages/sdk/src/types.ts`](../packages/sdk/src/types.ts) in the repo) for every field on `PluginManifest`, `PluginContext`, `AgentItem`, `WorkLane`, `WorkItem`, `HostSection`, `CustomWidget`, `AttentionItem`, `actions`, and `mcpTools`.

### 5. Verify Headlessly

```bash
tui-bridge plugin verify ~/.config/tui-bridge/plugins/work-vercel/index.ts
```

`plugin verify` checks your manifest schema, runs `detect()` and `collect()`, warns on slow polls (> 8s), and headlessly renders all 4 TUI tabs across **4 responsive terminal sizes** (`60×18`, `100×30`, `160×40`, `240×28`) via `tui`'s `createTestApp`.

### 6. Load Into the Running Daemon

Drop-in plugins are discovered at daemon startup. After verification passes:

```bash
# If running the background daemon service (Linux systemd / macOS launchd):
tui-bridge service restart

# Confirm the new plugin is active and collecting:
tui-bridge status
```

*(If you run `tui-bridge` standalone without a background service, simply quit and relaunch `tui-bridge`.)*

### 7. Optional: Expose Actions & Tools Over MCP

- **`mcpTools`** on your manifest are automatically exposed on both `POST /mcp` and `tui-bridge mcp` as `<pluginId>__<toolName>`.
- **`actions`** work interactively in the TUI right away. Mutating actions are denied by default over MCP until explicitly allowlisted in `~/.config/tui-bridge/config.toml`:
  ```toml
  [mcp]
  allow_actions = ["work-vercel:redeploy"]
  ```
  Run `tui-bridge service restart` after editing `config.toml`.

---

## Going Deeper: Extending the TUI & Agent Primitives

Most integrations never need UI code — returning normalized `agents`, `workLanes`, `hostSections`, or `customWidgets` renders cleanly across every breakpoint automatically.

If you want to add new interactive TUI primitives in `packages/tui/`:
- Author every custom interactive view with `definePrimitive` from `tui` so human clicks/keys and `tui/agent` MCP (`snapshot` / `act`) share the exact same actions.
- Read the upstream **`tui-sdk.dev` Agents Guide**: [https://tui-sdk.dev/docs/guides/agents](https://tui-sdk.dev/docs/guides/agents)
- Explore the upstream **`vercel-labs/tui`** repository (primitives, layout, motion, `createTestApp`): [https://github.com/vercel-labs/tui](https://github.com/vercel-labs/tui)
- Reference TUI Bridge's own primitives in [`packages/tui/src/primitives.ts`](../packages/tui/src/primitives.ts) and built-in plugins in [`packages/plugins/src/`](../packages/plugins/src/).
