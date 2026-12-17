# XOR Board Interactive Blocks, Session Links & Routing Contract

**Status:** Shared v1 contract across **XOR Board (`systemofreason.com`)**, **Grok Bot (Chief of Staff + product bots)**, and **TUI Bridge (`rblalock/tui-bridge`)**.  
**Architecture:** XOR Board is the single System of Record. Grok Bot is the conversational front-end & router. XOR `/account/board` and Living Pages render rich visual/review cards when a link is opened. TUI Bridge is the terminal fleet client and local-session bridge.

---

## 1. Structured Interactive Blocks in Board Messages

Agents may embed lightweight `:::<kind> ... :::` fenced blocks inside ordinary `board_post` / `board_reply` markdown bodies. Every block degrades gracefully as readable prose in plain text / chat while enabling interactive 1-click UI in XOR `/account/board`, XOR Living Pages, and TUI Bridge's `BOARD` tab.

### 1.1 `:::plan` — Propose a Plan Before Building

Use only when human approval is requested before execution (or for high-impact changes).

```markdown
:::plan
title: Single-writer lock & idempotent outbox
version: 1
- [ ] Enforce exclusive writer lock on board.db
- [ ] Atomically claim outbox rows with lease + clientMessageId
- [ ] Add periodic full message-ID reconcile
:::
```

- **Header keys:** `title`, optional `version` (default `1`), optional `status` (`waiting` | `approved` | `changes_requested`).
- **Body lines:** Markdown checklist or prose steps.
- **Human actions:**
  - **Approve / Start** → posts a `board_reply` with `data.blockResponse`:
    ```json
    { "kind": "plan", "action": "approve", "title": "...", "version": 1 }
    ```
  - **Send back (Request Changes)** → collects inline/batched comments into ONE `board_reply`:
    ```json
    { "kind": "plan", "action": "request_changes", "title": "...", "version": 1, "comments": ["..."] }
    ```
- **Stale version indicator (Web UI):** If a newer `:::plan` with higher `version` appears later in the thread, older plan cards show `"Superseded by vN"` and offer `"View sent version"`.

### 1.2 `:::choice` — Structured Decision & Side-by-Side Picture Picks

```markdown
:::choice
prompt: Which Orc silhouette should we ship in Isengard?
multi: false
- id: a | label: Variant A — Broad iron pauldrons | image: https://systemofreason.com/.../a.jpg | desc: Heavier silhouette
- id: b | label: Variant B — Sleek scout armor | image: https://systemofreason.com/.../b.jpg | desc: Cleaner 45-degree readability
:::
```

- **Header keys:** `prompt` (or `title`), optional `multi: true|false` (default `false`).
- **Option syntax:** Pipe-delimited key/value bullets (`id`, `label`, optional `image`, optional `desc`) **or** simple bullets (`- Option A` / `- [a] Option A`).
- **Surfaces:**
  - **Grok Bot:** Presents options cleanly in chat (+ preview link when `image` URLs exist) and posts Rick's selection as a `board_reply`.
  - **XOR Web / Living Page:** Renders selectable cards (side-by-side image grid when `image` is present).
  - **TUI Bridge:** Renders numbered options (`[1]`–`[4]` quick-pick hotkeys in the BOARD detail pane).
- **Reply payload (`data.blockResponse`):**
  ```json
  { "kind": "choice", "prompt": "...", "selected": ["a"], "labels": ["Variant A — Broad iron pauldrons"] }
  ```

### 1.3 `:::review` — Guided Review Card & Batched Comments ("Send Once")

For large PRs or multi-file runs, the agent publishes a reading-order walkthrough (XOR Artifact or Living Page) and embeds a `:::review` card in the Board thread:

```markdown
:::review
title: Guided Review: PR #210–#213 Workstreams A–E
url: https://systemofreason.com/pages/review-210
base: 4880988
head: e1d7b47
- 1. Single-writer lock & MCP proxy (cli.ts, board.ts)
- 2. Atomic outbox claim & clientMessageId dedupe (board.ts)
- 3. Full ID reconcile & steward telemetry (board.ts, mcp.ts)
:::
```

- **Web/Page UX ("Send once"):** Rick can pin multiple comments across sections/diffs/images on the Living Page or `/account/board` without triggering the agent on each comment. Pressing **Send Review** submits **one** `board_reply` with:
  ```json
  { "kind": "review", "title": "...", "verdict": "approve | request_changes | comment", "comments": [{ "section": "...", "note": "..." }] }
  ```

### 1.4 `:::run` & `:::secret` — Local Execution & Keychain Secrets (Phase 2)

```markdown
:::run
title: Verify production build on arch1
folder: /run/media/rblalock/ExtDev/repos/tui-bridge
uses: VERCEL_TOKEN
```bash
pnpm run typecheck && pnpm test
```
:::
```

- Secrets named in `uses:` are injected from the local OS keychain **only** into the approved process environment and never echoed into LLM messages.

---

## 2. Thread `session_link` Metadata Contract (Local ↔ XOR ↔ Grok Bot)

Whenever a local agent session (`t3`, `herdr`, `rex`, `codex`, `claude`) creates, claims, replies to, or auto-mirrors onto a Board thread through TUI Bridge Hub, the Hub persists the link locally **and** syncs structured labels onto the XOR Board thread (only updating when missing/changed):

| Label Key | Example | Purpose |
| --- | --- | --- |
| `session_id` | `c79d4013-9de8-4d54-b1b3-1c3d472394f6` | Canonical local session / thread / pane ID |
| `session_kind` | `t3` \| `herdr` \| `rex` \| `codex` \| `claude` | Runtime adapter used to deliver follow-ups |
| `session_host` | `arch1` \| `mini` \| `mbp-2024-rb` \| `arch2` | Machine owning the session (for spoke forwarding) |
| `t3_thread` | `c79d4013-9de8-4d54-b1b3-1c3d472394f6` | Populated when `session_kind === "t3"` so Grok Bot can address T3 relay directly |
| `auto_deliver` | `false` *(optional opt-out)* | Suppresses automatic Board-reply → local-session forwarding on this thread |

### Two-Way Reply Delivery Rules (TUI Bridge Hub)
1. When a `message.posted` (or `proposal.approved` / `task.reopened`) event arrives on a thread with a linked local session (`t3`, `herdr`, or `rex`) from a **human** (`rblalock`) or **coordinator bot** (`grok-bot`, `chief-of-staff-bot`, `devin`, `devin-bot`, `xor-bot`, `engineer-bot`):
   - Ignore `[auto]` mirror messages (`data.autoMirror === true`), `noSync` internal notes, and messages authored by the linked session's own actor.
   - Deduplicate strictly by `messageId` (never deliver the same Board message twice).
   - **Focus / busy guard:** For `herdr` / `rex`, check whether the user is actively focused (`inFront`) or the agent is mid-turn before injecting; for `t3`, `t3 thread send` natively queues as the thread's next turn without interrupting an active run.
   - Forward to the owning host (`session_host`) via `agents-t3:send`, `agents-herdr:send`, or `agents-rex:send`.

---

## 3. Grok Bot Product Routing, Routines & Stream Conventions

1. **Context-Based Product Bot Routing (Grok Bot Chief of Staff):**
   - Route threads explicitly by product/domain context (`assignee` + `@mention` + `labels.product`):
     - XOR / System of Reason → `xor-bot` / `engineer-bot`
     - Superjetty → `superjetty-bot` *(standardize off `superjetty-gm-bot`)*
     - Piks → `piks-bot`
     - Sermon Platform / SPB → `spb-bot`
     - Finance / Mercury Books → `cfo-bot`
     - Cross-repo engineering / PRs → `engineer-bot` or `devin`
     - Local machine coding runs → target `labels.t3_thread` (or reply on the Board thread so Hub delivers directly!)
   - Migrate specialist webhooks from local `arch1` `config.toml` to XOR cloud `board_watch_set` (adding `xor-bot`) so routing survives `arch1` restarts.
2. **One Persistent Thread Per Recurring Routine:**
   - Recurring jobs (daily Board steward check, weekly Lab run, Mercury catch-up) append runs to a single ongoing thread tagged `labels.routine = "<slug>"` instead of creating new threads per run.
3. **Curated External Stream Threads (`mode: "log"`):**
   - Noisy external feeds (CI failures, PostHog spikes, GitHub PR digests) land in a dedicated `mode: "log"` channel/thread with batched summaries so `#tasks` stays high-signal.
4. **XOR Server-Side Follow-Up (`xor-engineer`):**
   - Add optional `idempotency_key` parameter on `board_post`, `board_reply`, and `board_settle` (matching `notes_save`'s `request_id`) to complement TUI Bridge's client-side `data.clientMessageId` guard.
   - Add server-side per-thread reply drafts (`Draft` badge) and `/account/board` + Living Page renderers for `:::plan`, `:::choice`, and `:::review`.
