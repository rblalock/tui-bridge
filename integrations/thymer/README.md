# Thymer Integration for TUI Bridge

Bring your **Coordination Board**, **Live Multi-Machine Agents**, **Attention Queue**, **Fleet Versions**, **Work Lanes**, **AI Usage**, and **Custom Widgets** straight into [Thymer](https://thymer.com) — using a **Hybrid architecture**:

1. **Native `Board` Collection (Two-Way Sync via Local Thymer Desktop MCP):**
   - `tui-bridge` daemon syncs Board threads & messages into a native Thymer `Board` collection (`[board.thymer]`).
   - Thymer's built-in end-to-end encrypted sync carries your native Kanban/Table/List views and thread history to desktop, web, and mobile (even offline).
   - Dragging a card to a different `Status` column on Thymer's native Kanban board (`Completed`, `Held`, `Ready`, `Canceled`) automatically settles the task back to `tui-bridge` on the next sync tick.
   - New Board replies are appended to the record body without overwriting personal notes you add in Thymer.
2. **Interactive `Board` CollectionPlugin (`board-collection/`):**
   - Adds a **`Live Board`** custom view inside your `Board` collection with split-pane thread list, live search, conversation reader, inline **Reply**, **Approve Proposal**, **Complete / Hold / Release / Reopen**, and **`+ New Task`** — firing live actions straight against `tui-bridge`'s HTTP API so agents wake immediately.
3. **Global `TUI Bridge` Command Center AppPlugin (`command-center/`):**
   - Adds a **Status Bar badge**, **Sidebar item**, **Command Palette commands**, and a full **Command Center** custom panel (`CMD`, `Board`, `Fleet`, `Work & Usage`, `Integrations`, `Settings`).

## 1. Enable Daemon Sync & CORS

In `~/.config/tui-bridge/config.toml` on the machine running Thymer Desktop:

```toml
[daemon]
# Optional: defaults already allow https://thymer.com, https://*.thymer.com, and localhost
# cors_origins = ["https://thymer.com", "https://*.thymer.com", "http://localhost:*"]

[board.thymer]
enabled = true
mcp_url = "http://127.0.0.1:13100/mcp"
collection = "Board"
sync_interval_ms = 15000
sync_completed_limit = 40
```

## 2. Create the Native `Board` Collection & Install Plugins

Create a `Board` collection in Thymer with these fields:
- `Thread ID` (text), `Channel` (choice), `Kind` (choice), `Status` (choice: `Open`, `Ready`, `Claimed`, `Held`, `Blocked`, `Completed`, `Failed`, `Canceled`), `Assignee` (text), `Claimed By` (text), `Author` (text), `Priority` (number), `Project` (text), `External Ref` (url), `Messages` (number), `Updated` (datetime).

Then:
- Paste `board-collection/plugin.js` and `board-collection/plugin.css` into the `Board` collection's plugin editor (and add a `"type": "custom"` view labeled `"Live Board"`).
- Create a Global Plugin named **TUI Bridge**, and paste `command-center/plugin.js` and `command-center/plugin.css`.
- Open **Settings** in either plugin and enter your Hub URL (e.g. `https://your-hub.ts.net` or `http://127.0.0.1:7742`), optional Bearer token (`[daemon] auth_token`), and your human actor name. Settings are shared between both plugins via `localStorage` (or optionally stored in Thymer's encrypted `plugin.json` `custom` config).
