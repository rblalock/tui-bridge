# Example Drop-In Plugins

These are real, zero-dependency Node 24 TypeScript drop-in plugins you can install directly or use as references when building your own (or asking an AI coding agent to build one).

## Install an Example Plugin

From a local clone:

```bash
tui-bridge plugin install ./examples/plugins/http-health
tui-bridge plugin install ./examples/plugins/vercel-deploys
```

Or directly from GitHub:

```bash
tui-bridge plugin install rblalock/tui-bridge/examples/plugins/http-health
tui-bridge plugin install rblalock/tui-bridge/examples/plugins/vercel-deploys
```

`tui-bridge plugin install` automatically stages and validates the plugin via `verifyPlugin()` before copying it into `~/.config/tui-bridge/plugins/<id>/` and reloading the background daemon if running.

## Included Examples

| Plugin | Kind | Config (`~/.config/tui-bridge/config.toml`) | MCP Tool |
| :--- | :--- | :--- | :--- |
| [`http-health`](./http-health/index.ts) | `host-source` | `[http-health]` → `urls = ["https://..."]` (or `TUI_BRIDGE_HEALTH_URLS`) | `http-health__check` |
| [`vercel-deploys`](./vercel-deploys/index.ts) | `work-source` | `[vercel-deploys]` → `token = "vcp_..."` (or `VERCEL_TOKEN`) | `vercel-deploys__latest` |

## Build Your Own With One Prompt

```bash
tui-bridge plugin prompt "Monitor Sentry unresolved issues in WORK and expose a summary MCP tool" --copy
```

Paste the generated prompt into Claude Code, Codex, T3 Code, or Cursor — your agent will read `tui-bridge plugin docs`, scaffold, verify across all 4 responsive TUI sizes, and reload the daemon automatically.
