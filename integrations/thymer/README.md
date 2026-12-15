# Thymer Integration for TUI Bridge

Turn [Thymer](https://thymer.com) into an **agentic notebook** wired live into your TUI Bridge fleet, Coordination Board, Shared Memory, and T3 Code / Herdr / Rex agents:

1. **Native `Board` Collection (Two-Way Sync + Live Actions + Mobile Triage):**
   - `tui-bridge` syncs Coordination Board threads & messages into a native Thymer `Board` collection (`[board.thymer]`), stamps `thymer_guid` back onto Board thread labels so agents can read your handwritten notes, and automatically links `Board.Space` to matching `Spaces` records.
   - Dragging a card to a different `Status` column on Thymer's native Kanban settles it back to `tui-bridge`.
   - `board-collection/` adds per-record top bar buttons (**Reply**, **Complete/Approve**, **Hold**, **Open in T3**, **Sync**), a full split-pane **`Live Board`** view, and a thumb-friendly **`Mobile Triage`** view (combining Held Board tasks, Proposals, Ready tasks, and T3 Code `REVIEW READY` / `BLOCKED` threads).
2. **Global `TUI Bridge` Command Center + Inline Note-to-Agent Dispatch (`command-center/`):**
   - Live WebSocket (`/ws/client`) with automatic fallback polling and actionable Attention Toasters.
   - **Inline Dispatch:** Type `- [ ] @t3 fix dark mode #dispatch` or `- [ ] @grok-bot audit webhooks #dispatch` anywhere in Thymer (or run **TUI Bridge: Dispatch @mention Tasks on Current Page** from the Command Palette). `tui-bridge` creates the Board task, tags the source line item, and automatically updates your notebook checkbox (`started` → `waiting` → `[x] done`) as agents progress!
   - **T3 Code superpowers:** Sub-agent graph pills, expandable last-turn summaries, 1-click **Open in T3**, and **Clip to Journal**.
3. **Bidirectional `Memory` Collection (`memory-collection/`):**
   - Syncs XOR `shared/memory` notes into a native Thymer `Memory` collection grouped by `Space` and `Topic`. Editing or creating a `Memory` page in Thymer pushes it back to XOR `shared/memory` so all agents inherit your edits.
4. **`Spaces` Live Ops View (`spaces-collection/`):**
   - Adds a **`Live Ops`** portfolio view and **`Dispatch Task`** button onto your existing `Spaces` collection, matching each Space to live T3 Code threads, Board tasks, GitHub PRs, and Vercel deploys.

## Daemon Configuration

In `~/.config/tui-bridge/config.toml` on the machine running Thymer Desktop:

```toml
[board.thymer]
enabled = true
mcp_url = "http://127.0.0.1:13100/mcp"
collection = "Board"
spaces_collection = "Spaces"
sync_interval_ms = 15000
sync_completed_limit = 40
memory_enabled = true
memory_collection = "Memory"
memory_limit = 120
```
