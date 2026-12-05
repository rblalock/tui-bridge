# Superlogical Rex Native Integration

TUI Bridge treats [Superlogical Rex](https://www.superlogical.com/rex/docs/what-is-rex) (API rev 31 / v1.0+) as a **first-class runtime**, not just another terminal to scrape.

## What Works Automatically When Rex Is Installed

1. **Event-Driven Collector (`agents-rex`)**
   - Maintains a lightweight `rex events --all --json` stream so TUI Bridge updates immediately when Rex programs change status — with near-zero polling overhead when Rex is quiet.
   - Reads **OSC 7501 (`com.superlogical.terminal.program_status`)** with full fidelity: `state` (`blocked` / `working` / `done` / `error` / `idle`), `kind` (`permission` → `APPROVAL`, `question` → `QUESTION`, `auth` → `AUTH NEEDED`), `msg`, `title`, `progress`, `updated_at`, and slash-separated child records (`id: "parent/child"`) mapped directly into TUI Bridge's sub-agent graph!
   - Reads safe program basenames from `com.superlogical.terminal.program_resume_records` (never logging or storing command arguments or environment variables).
   - Uses `com.superlogical.terminal.format` (`plain`, `trim`, `unwrap`) for clean output capture.
   - Supports **Focus** (`rex block focus`), **Inline Reply** (`rex send` + `rex send-key enter`), and **Interrupt** (`rex send-key ctrl+c`, wired to `[x] Stop`).

2. **TUI Bridge as a First-Class Resident Inside Rex**
   - **Native OSC 7501 Fleet Status:** When you launch `tui-bridge` inside a Rex block (`$REX_BLOCK` set), TUI Bridge emits OSC 7501 status updates back to Rex (`state=blocked` when any agent across your fleet needs approval or a CI check fails, `state=working` when agents are active, `state=idle` when clear). Even when TUI Bridge is in an unfocused Rex tab or another session, Rex's native tab header & session picker light up automatically!
   - **Cross-Machine `rex open`:** Clicking any GitHub PR, Devin URL, Todoist task, or listening `localhost:<port>` dev server inside TUI Bridge running in Rex calls `rex open <url>` — opening the page on **whichever Mac/Linux Rex client you are physically sitting at** (with automatic Rex localhost port forwarding!).

3. **Rex Server, Clients & Listening Dev Ports (`desk-rex`)**
   - Automatically populates a **`REX`** panel on `DESK` (or place it on a dedicated `[[tabs]] id = "rex"` tab) showing:
     - Rex server version & active session count
     - Connected clients (macOS Rex app, CLI clients)
     - Rex built-in Tailscale endpoint status
     - **Live listening TCP ports** (`com.superlogical.terminal.ports`) inside every Rex block — click any port row to open it on your active Rex client via `rex open`!

4. **Domain MCP Tools for Rex**
   - `agents-rex__sessions` — Sessions and blocks across the host
   - `agents-rex__capture` — Clean formatted terminal output
   - `agents-rex__ports` — Live listening dev-server ports across Rex blocks
   - `agents-rex__clients` — Connected Rex clients and server status
   - Allowlist interactive actions via `[mcp] allow_actions = ["agents-rex:focus", "agents-rex:send", "agents-rex:interrupt"]`.

---

## Optional: Launch TUI Bridge From Anywhere in Rex (`init.lua`)

Generate a ready-to-use Rex Lua 5.1 snippet:

```bash
# Print full setup instructions + Lua snippet
tui-bridge rex setup

# Or print raw Lua for ~/.config/rex/init.lua
tui-bridge rex lua
```

This defines a `tui_bridge` custom action in Rex's command palette (`rex.action`) and binds `shift+cmd+b` / `alt+b` (`rex.bind`) to open TUI Bridge in a Rex window.

---

## Multi-Machine & Shared-Server Notes

- **Hub + Spoke fleets:** When two machines both run TUI Bridge (e.g. a Linux Hub + macOS Spoke), `agents-rex` automatically defaults `include_remote_hosts = false` so each machine collects its own local Rex Unix socket at <5ms speed with zero duplicate SSH polling. In `standalone` mode, `include_remote_hosts` defaults to `true` so `rex hosts` are included automatically.
- **Linux shared-server setups (`rex.service` under `rex` user):** Add extra Rex server sockets/labels anytime in `~/.config/tui-bridge/config.toml`:
  ```toml
  [agents-rex]
  servers = ["shared-server-label"]
  include_remote_hosts = false
  ```
- **Dedicated `REX` tab (optional):**
  ```toml
  [[tabs]]
  id = "rex"
  label = "REX"
  plugins = ["desk-rex", "usage"]
  ```
