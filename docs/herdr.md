# Herdr (`herdr-core` & `herdr-app`) Integration

TUI Bridge integrates deeply with **[Herdr](https://herdr.dev/)** across both halves of its stack:
1. **`herdr-core` (`hc`)** — persistent, multi-machine terminal & agent runtime (`hc events`, `hc machine ls`, `hc templates`, `hc send`, `hc run --keep`, `hc label`).
2. **`herdr-app`** — native Rust/GPUI desktop cockpit with hot-reloading layouts and native GPUI mods (`tui-bridge-board`, `tui-bridge-fleet`, `tui-bridge-hud`).

---

## 1. Install Native TUI Bridge Mods Into `herdr-app` (1 Command)

Install all 3 bundled GPUI mods + the gallery-ready `tui-bridge` layout into `~/.config/herdr-app/` and automatically verify each mod with `herdr-app check`:

```bash
# Install & verify all 3 GPUI mods + layout
tui-bridge herdr install

# Or install and switch herdr-app straight to the TUI Bridge layout
tui-bridge herdr install --switch
```

Switch between layouts anytime inside Herdr with **`Ctrl+Shift+L`** (or `tui-bridge herdr layout main` to switch back to Herdr's default layout).

### What gets installed
| Mod / Layout | What it adds inside `herdr-app` |
| :--- | :--- |
| **`tui-bridge-fleet`** | Unified native GPUI sidebar merging **Herdr terminals + Devin Cloud + Cursor Cloud + T3 Code + Superlogical Rex + remote Spokes**, with native `setAgentOrder()` support for `agent.next`/`agent.prev`. |
| **`tui-bridge-board`** | Native GPUI **Coordination Board** right inside Herdr (docked right panel or pop-out draggable window): filter `#tasks`/`#lounge`/`#ops`, approve proposals, reply inline, hold/complete, focus bound Herdr terminals, or **Spawn in Herdr**. |
| **`tui-bridge-hud`** | Compact 32px native GPUI bottom strip showing Attention count, merged multi-host AI quotas (`Claude` / `Codex`), live Board pill (toggles docked panel), and 1-click **Pop Board** overlay. |
| **`layouts/tui-bridge.json`** | Clean gallery-ready layout pairing Herdr's native Spaces + terminal sheet with `tui-bridge-fleet`, toggleable `tui-bridge-board`, and `tui-bridge-hud`. |

All 3 mods automatically read `hub_url` / `port` / `auth_token` from `~/.config/tui-bridge/config.toml` — zero hardcoded tokens, works on both Hub and macOS/Linux Spokes.

---

## 2. Deep `herdr-core` & `herdr-app` Plugins Inside TUI Bridge

When `hc` / `herdr-core` is installed, TUI Bridge auto-enables two built-in plugins:

- **`agents-herdr`:**
  - Streams live updates via `hc events` and enriches agents with real `herdr-app` **Space/Tab names**, **pinned** badges, **settled** tab filtering, and sub-agent graphs.
  - Deduplicates canonical IDs (`herdr-core:<host>/<id>`) across Hub SSH and Spoke collectors so remote machines never show duplicate cards.
  - Pressing `o` / `Enter` calls `herdr-app do agent.focus` (or `terminal.peek` for sub-agents) to snap directly to the exact Space, Tab, and Pane.
  - **MCP Tools (`agents-herdr__*`):** `read_terminal`, `terminals`, `spaces`, `machines`, `templates`, and `shot` (`herdr-app shot` GPU frame capture with no screen-recording permission).
  - **Actions (allowlist in `[mcp] allow_actions`):** `focus`, `peek`, `send`, `keys`, `interrupt`, `spawn` (`--keep --on <machine> --label`), `keep`, `park`, `pin`, `settle`, `put_file`.
- **`desk-herdr`:**
  - Surfaces `herdr-core` version & live/finished terminal counts, `herdr-app` spaces/tabs count, connected `hc machine ls` nodes (flagging version drift!), and configured `hc templates` on the `DESK` tab.

---

## 3. Coordination Board ↔ Herdr Execution Fabric

Route Coordination Board tasks directly into `herdr-core` using **`target_kind = "herdr"`** in `~/.config/tui-bridge/config.toml`:

```toml
# Nudge an existing kept Herdr terminal (respects draft_wait — never clobbers typing)
[[board.watchers]]
name = "nudge-herdr-worker"
events = ["message.posted"]
mention = "@herdr"
target_kind = "herdr"
target = "t13"               # or "studio-mac/t4"
cooldown_sec = 30

# Auto-spawn a resilient (--keep) Herdr agent template whenever a task is approved/ready
[[board.watchers]]
name = "spawn-herdr-on-api-task"
events = ["task.created", "proposal.approved"]
channels = ["dev/api"]
target_kind = "herdr"
target = "spawn:claude@studio-mac"   # format: spawn:<command-or-template>[@<machine>]
cooldown_sec = 60
```

Spawned workers are automatically labeled with `board.thread=<threadId>` (and `product=<slug>` if present), and the thread records `herdr_terminal=<addr>` so clicking **Focus** in `tui-bridge-board` jumps straight to that live pane.

---

## 4. CLI Reference

```bash
tui-bridge herdr status            # Check hc, herdr-app, mods, and layout state
tui-bridge herdr install           # Install & verify all 3 GPUI mods + layout
tui-bridge herdr install --switch  # Install, verify, and switch live to tui-bridge layout
tui-bridge herdr check             # Re-run herdr-app check on installed mods
tui-bridge herdr layout main       # Switch back to Herdr's default layout
tui-bridge herdr remove            # Remove TUI Bridge mods & layout cleanly
```
