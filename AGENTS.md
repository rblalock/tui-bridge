# AGENTS.md — Agent Authoring Guide for TUI Bridge

TUI Bridge is built around two technical principles and one **Outcome & VP-View Rubric** that governs every feature, UX change, and architecture decision:

1. **Every human interaction is computer-driveable** — Every custom UI view or control in `packages/tui` is built with `definePrimitive` from `tui` ([`vercel-labs/tui`](https://github.com/vercel-labs/tui)), exposing typed `state`, `items`, and `actions` so human shortcuts/clicks and `tui/agent` MCP calls execute the exact same functions. Never add a keyboard shortcut or click handler that bypasses `BridgeActionsApi` or a primitive's `api`.
2. **Pluggable by default** — Adding support for a new tool (Vercel, Jira, Stripe, Slack, Ollama, Kubernetes, private internal tools, etc.) should never require editing core UI or MCP routing code.

## Outcome & VP-View Rubric (Apply Before Building Anything)

Before designing or adding any Board, Daemon, TUI, or Web feature, check it against all six rules (grounded in [Outcome Engineering](https://www.outcomeengineering.systems/) and executive-altitude agent operations). **If a change fails this rubric, simplify or cut it.**

1. **Human = decision maker on outcomes, not manager of micro-work.** Agents own tasks, retries, handoffs, and routine recovery. The human defines what must remain true, sets authority bounds, and makes consequential judgment calls. An AI system has not reduced work if supervising it becomes the job.
2. **Two views, not one crowded board — and keep chat first-class.** Separate the **Machine Layer** (every task, dependency, claim, retry, trace, and receipt — preserved for agents and on-demand audit) from the **Human Layer** (a calm **Briefing** lens surfacing only **Decisions**, **Exceptions**, and **Verified Recap**). Never trap the human in rigid bespoke forms: every decision and outcome stays a real chat thread with a live composer so the human can click a structured action *or* just talk freely. Never hide the proof, and never make reviewing all the work the default experience.
3. **Invisible machinery — refuse over-architecture.** Never build Jira-for-agents, ceremonial taxonomies, heavyweight workflow DSLs, or retrospective vanity dashboards ("what does this view change about what happens next?"). Solve real failure modes with the smallest mechanism that works; extend existing primitives before inventing new subsystems.
4. **Outcomes carry proof, and "done" is a state.** Never trust a worker's free-text "done" without verifiable evidence (deterministic checks first: tests/SHAs/probes/artifacts). Where practical, outcomes stay checked over time rather than forgotten after one commit.
5. **Authority is explicit and bounded.** Routine, reversible work should run unattended; irreversible, external, or high-blast-radius actions (`blast=prod`, deploys, money, external comms) must stop cleanly for a human decision.
6. **Be brief. Be brilliant. Be gone.** Every human-facing update, Board card, Decision, and Recap must lead with:
   - **What changed?** (answer/result first — never a chronological work log)
   - **Why does it matter?** (real stakes: customer, deadline, cost, risk, or unblocked work)
   - **What do you need from me?** (explicit decision/recommendation/tradeoff, or `"No action needed."`)
   Put proof and background detail *below* the opening or one click away.

Active roadmap & execution checklist: [`docs/autopilot-plan.md`](./docs/autopilot-plan.md).

## Bundled Agent Skills

- **`tui-bridge-board`** in [`.agents/skills/tui-bridge-board/SKILL.md`](./.agents/skills/tui-bridge-board/SKILL.md): load this whenever coordinating across multiple agents on the shared Coordination Board (`board_inbox`, atomic `board_task_claim` leases, `#lounge` proposals, `ifMatch` label handoffs, and `[[board.watchers]]`). Full guide: [`docs/board.md`](./docs/board.md).
- **`tui-bridge-plugin`** in [`.agents/skills/tui-bridge-plugin/SKILL.md`](./.agents/skills/tui-bridge-plugin/SKILL.md) (with full TypeScript contract in [`.agents/skills/tui-bridge-plugin/references/contract.md`](./.agents/skills/tui-bridge-plugin/references/contract.md)): load this whenever building, verifying, configuring, or installing a TUI Bridge plugin.
- Outside this repo, agents can run `tui-bridge board setup --install` for one-shot Board hookup, `tui-bridge plugin docs` (or `--json`) for the live plugin contract, `tui-bridge onboard --json` for machine readiness & MCP config, or install both bundled skills with `npx skills add rblalock/tui-bridge`.
- Humans can generate a ready-to-paste plugin prompt anytime via `tui-bridge plugin prompt "<goal>" --copy`, or install existing drop-in plugins with `tui-bridge plugin install <owner/repo|path|url>`.

## Adding a New Plugin ("Build me a plugin for X")

### Option A: Drop-In User Plugin (zero repo edits — recommended for personal/private tools)
1. Scaffold with the matching `--kind` (`agent-source`, `work-source`, `usage-source`, `host-source`, or `custom-widget`):
   ```bash
   tui-bridge plugin new <plugin-id> --kind work-source
   ```
   Creates `~/.config/tui-bridge/plugins/<plugin-id>/index.ts` (or pass `--dir ~/my-private-plugins` and register it under `[plugins] user_dirs` in `~/.config/tui-bridge/config.toml`).
2. Follow Node 24 drop-in constraints: zero third-party imports (Node built-ins + `fetch` only, no `@tui-bridge/sdk` import), erasable TypeScript syntax only (no `enum` / `namespace`), and `export default plugin;`.
3. Read config from `ctx.config` (automatically populated from `[<plugin-id>]` in `~/.config/tui-bridge/config.toml`) with env var fallbacks.
4. Verify headlessly:
   ```bash
   tui-bridge plugin verify ~/.config/tui-bridge/plugins/<plugin-id>/index.ts
   ```
5. **Load into the running daemon** (plugins are scanned on startup):
   ```bash
   tui-bridge service restart
   tui-bridge status
   ```
   *(If running standalone without a background service, quit and relaunch `tui-bridge`.)*

### Option B: Built-In Public Plugin in This Repo
1. Create `packages/plugins/src/<category>/<name>.ts` exporting a `definePlugin({ ... })` manifest.
2. Register it in `packages/plugins/src/index.ts` inside `builtinPlugins()`.
3. Follow `PluginManifest` in `packages/sdk/src/types.ts` (see built-in examples in `packages/plugins/src/`):
   - `id`: lowercase kebab-case (`work-vercel`, `agents-opencode`, `desk-gpu`, etc.)
   - `scope`: `"machine"` (runs on every node) or `"account"` (deduplicated on hub)
   - `detect(ctx)`: return `false` quickly if the tool/binary/config isn't present — **never crash**
   - `collect(ctx)`: return normalized `agents`, `bots`, `workLanes`, `usage`, `hostSections`, `customWidgets`, or `attention` items
   - `actions`: optional typed actions wired into the TUI and MCP `run_action` (mutating actions require `[mcp] allow_actions` in `config.toml`)
   - `mcpTools`: optional MCP tools auto-exposed as `<pluginId>__<toolName>`
4. Verify before finishing:
   ```bash
   pnpm typecheck
   pnpm test
   node packages/cli/src/cli.ts plugin verify <plugin-id-or-path>
   ```

## Underlying Architecture & Upstream References

- **Agent-driven TUI & `tui/agent` MCP guide**: https://tui-sdk.dev/docs/guides/agents
- **Upstream `tui` SDK (`vercel-labs/tui`)**: https://github.com/vercel-labs/tui
- **Full Plugin SDK contract**: [`packages/sdk/src/types.ts`](./packages/sdk/src/types.ts) & [`.agents/skills/tui-bridge-plugin/references/contract.md`](./.agents/skills/tui-bridge-plugin/references/contract.md)
- **Multi-Agent Coordination Board guide**: [`docs/board.md`](./docs/board.md)
- **Tabs, layouts, plugin placement & custom themes**: [`docs/customization.md`](./docs/customization.md) (`tui-bridge docs customization`)
- **Complete plugin authoring guide**: [`docs/creating-a-plugin.md`](./docs/creating-a-plugin.md)
- **TUI Bridge architecture**: [`docs/architecture.md`](./docs/architecture.md)
- **Interactive TUI primitives**: [`packages/tui/src/primitives.ts`](./packages/tui/src/primitives.ts)

## Guardrails
- Keep `packages/tui` free of heavy runtime dependencies (only `tui` + `@tui-bridge/sdk` + Node built-ins) so it stays fast and event-driven (0% idle CPU).
- Use `tui`'s on-demand motion primitives (`createSpring`, `createTransition`) rather than fixed-FPS idle polling loops.
- Never log to `stdout` in plugins or daemon code (`stdout` is reserved for stdio MCP JSON-RPC framing); use `ctx.log(...)`.
- Never store, commit, or expose secrets, tokens, private hostnames/IPs, or raw prompt contents in snapshots, tests, or MCP responses.
- Keep all built-in collectors cross-platform (Linux + macOS) with graceful fallback when OS-specific files/binaries are absent.
