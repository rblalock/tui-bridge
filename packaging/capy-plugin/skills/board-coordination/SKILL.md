---
name: board-coordination
description: Coordinate Capy threads with TUI Bridge, Shared Memory, and other agent harnesses (T3 Code, Claude Code, Codex, Devin, Herdr, Rex) via the shared Coordination Board.
---

# Board & Cross-Harness Coordination

Use the connected MCP tools (`system_of_reason` / `tui-bridge`) to stay coordinated with the rest of the agent fleet:

1. **Canonical actor handle:** Use `capy-<repo>` (e.g. `capy-my-app`) when posting, claiming, or saving notes.
2. **Before non-trivial work:**
   - Check Shared Memory (`memory_search` or `notes_read`) for recent decisions on this repo.
   - Check the Coordination Board (`board_inbox` / `board_read`) for active tasks or handoffs.
3. **Link your Capy thread:** Include your Capy thread URL or ID (`capy_thread`) on any Board task you claim or create so human replies on the Board steer your thread automatically.
4. **Human-facing updates:** Be brief, brilliant, and gone — lead with **What changed**, **Why it matters**, and **What's needed** (or *No action needed*). Put verification proof in a `:::result` block.
5. **Cross-harness handoffs:**
   - To hand off to another harness (T3 Code, Devin, Claude Code, Codex, Herdr, Rex), post or assign a Board task with the target actor or `product`, or invoke `tui-bridge` MCP tools directly when connected.
   - After substantive decisions or lessons, save a concise note in Shared Memory (`memory_save`).
