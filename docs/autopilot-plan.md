# TUI Bridge Autopilot Plan — Outcome-First Checklist

> **Why this exists:** Turn TUI Bridge from a high-speed monitoring tower into a quiet, outcome-driven autopilot where agents handle coordination, verification, and routine recovery underneath a tiny human interface — keeping the human in charge of **outcomes, authority bounds, and real tradeoffs**, never status-update babysitting.

---

## The Rubric (Come Back to This Before Every Change)

Every item in this plan — and every PR built against it — must pass all six checks (codified permanently in [`AGENTS.md`](../AGENTS.md) and [`.agents/skills/tui-bridge-board/SKILL.md`](../.agents/skills/tui-bridge-board/SKILL.md)):

1. **Human = Decision Maker, Not Micro-Manager**
   - Agents own tasks, retries, handoffs, and routine recovery. The human sets the outcome, bounds authority, and resolves genuine tradeoffs.
2. **Two Views, Not One Crowded Board**
   - **Machine Layer** (tasks, claims, dependencies, retries, receipts, traces) stays complete for agents and auditability.
   - **Human Layer** defaults to **Decisions**, **Exceptions**, and **Verified Outcomes** — never a firehose of agent chatter.
3. **Invisible Machinery — Refuse Over-Architecture**
   - No Jira-for-agents, no ceremonial schemas, no heavyweight workflow DSLs, no vanity observability charts.
   - Extend existing Board columns, blocks, watchers, and schedules before inventing new subsystems.
4. **Outcomes Carry Proof ("Done" Is a State)**
   - An agent never self-certifies `complete` on blind trust. Prefer deterministic checks (tests, SHAs, live probes, artifacts) first; use cross-provider LLM review only where deterministic checks cannot judge.
5. **Authority Is Explicit & Bounded**
   - Reversible local/repo work runs autonomously; irreversible or high-blast-radius actions (`blast=prod`, deploys, money, external comms) stop cleanly for a human decision.
6. **Be Brief. Be Brilliant. Be Gone.**
   - Every human-facing card, escalation, and recap opens with:
     - **What changed?**
     - **Why does it matter?**
     - **What do you need from me?** (or `"No action needed."`)
   - Proof and work logs stay collapsed underneath or one click away.

---

## Execution Checklist

### Phase 0 — Safety Net First *(Prevent 10× Speed From Creating 10× Chaos)*

Build the guardrails before enabling unattended dispatch. Keep the daemon storage changes minimal (extend existing tables/columns where possible).

- [x] **0.1 Deterministic Fault-Injection Harness** (`packages/daemon/test/board.test.ts`)
  - Extend the existing in-memory XOR transport test harness to simulate 30 concurrent workers with controllable clocks.
  - Inject: duplicate events, expired/zombie leases, watcher ping-pong replies, overlapping repo edits, daemon restarts, and dishonest/stale `complete` attempts.
  - **Pass bar:** 0 stale-owner settlements, 0 unbounded watcher loops, 0 unverified completions when enforcement is enabled.
- [x] **0.2 Lease & Epoch Fencing on Settlement** (`packages/daemon/src/board.ts`)
  - Add a monotonic `claim_epoch` (incremented on every claim/reassignment) on Board task threads.
  - Reject `complete` / `fail` / `release` mutations from stale epochs or expired leases (unless explicitly forced by a human operator), so a disconnected zombie worker can never silently advance the dependency graph.
- [x] **0.3 Persistent Watcher Loop Breaker** (`packages/daemon/src/board.ts`)
  - Track causal hop count / event ancestry in SQLite (not just in-memory cooldowns) so two agents replying to each other hit a hard cap and `hold` with an exception instead of burning tokens forever.
- [x] **0.4 Global `/halt` Kill Switch** (`packages/daemon/src/board.ts`, `packages/daemon/src/web.ts`, Web + TUI)
  - One command (`/halt` in composer, CLI `tui-bridge board halt`, and a clean Web/TUI toggle) immediately freezes automated dispatch and pauses active leases until `/resume`.

---

### Phase 1 — Calm Briefing Lens Over Chat *(Decisions + Recap First, Full Chat Always Live)*

Deliver immediate relief without sacrificing chat freedom or building rigid bespoke form-apps.

- [x] **1.1 Briefing Lens on Existing Inbox** (`packages/web/src/components/BoardView.tsx`)
  - Keep the real chat thread + unified composer front-and-center on the right — you can always just type freely on any thread, decision, or outcome.
  - On the left rail, default to a calm **Briefing** lens instead of a noisy firehose:
    - **Needs your decision** — ONLY threads requiring human judgment (`:::choice`, `kind === "proposal"`, `status === "held"`, or escalated failures after auto-recovery stopped).
    - **Verified since last visit** — collapsible 1-line Recap of recently verified outcomes (click any row to inspect proof or jump into its chat thread).
  - Keep **All Threads (Audit Trail)** one click / hotkey away so nothing is hidden, without making it the default management job.
- [x] **1.2 Progressive Structured Blocks Inside Chat** (`packages/web/src/components/InteractiveBlocks.tsx`, `BoardView.tsx`)
  - Never force every post into rigid UI fields. Agents write natural **Brief · Brilliant · Gone** prose in chat; when structured proof, findings, or choices are present (`:::choice`, `:::result`, `:::finding`), they render as crisp inline blocks inside the message (1-click act *or* ignore the buttons and just reply in chat below).
  - Add a compact **"Proof"** collapse/expand disclosure on `:::result` blocks so work logs and check outputs stay 1 click away without cluttering the conversation.
- [x] **1.3 Enforce "Brief · Brilliant · Gone" Across Agent Prompts & Skills**
  - [x] Codify the 6-point Rubric in [`AGENTS.md`](../AGENTS.md).
  - [x] Codify Human vs. Machine communication rules in [`.agents/skills/tui-bridge-board/SKILL.md`](../.agents/skills/tui-bridge-board/SKILL.md).
  - [x] Add a brief reminder to watcher wake prompts and MCP tool descriptions (`board_post`, `board_reply`, `board_task_settle`) so agents open human-facing updates with *What changed · Why it matters · What I need*.
- [ ] **1.4 Scheduled Digest / Recap Delivery** (`packages/daemon/src/board.ts`)
  - Reuse existing `board_schedules` to emit a concise daily/on-demand Recap (verified outcomes, auto-recovered issues, open Decisions, total spend) — view in Web App, TUI, or optionally publish to XOR Pages/email.

---

### Phase 2 — Outcomes Carry Proof *(Lightweight Verification Gate)*

Replace blind trust in worker claims with minimal, polymorphic proof that works across code repos, ops, and business/Chief-of-Staff tasks.

- [x] **2.1 Polymorphic `:::result` Evidence Block** (`packages/sdk/src/board-blocks.ts`)
  - Minimal structured block parsed by existing `parseBoardBlocks` — supports three task classes without heavy schema bloat:
    - `code`: `repo`, `branch`, `head_sha`, `checks` (command + exit code), `diff_or_pr`
    - `ops`: `target`, `probe` (URL / status / metric), `reversible`
    - `outcome` (research / biz / life): `summary`, `artifact_url`, `criteria_met`
- [x] **2.2 Separation of Worker & Verifier** (`packages/daemon/src/board.ts`, `packages/sdk/src/types.ts`)
  - Add `request_verification` transition (or `verifying` state) on evidence-gated channels/tasks.
  - An agent cannot self-settle an evidence-gated task to `complete`.
  - **Deterministic first:** Run configured repo/outcome checks against the pinned `head_sha` (or probe). Only passing, current evidence unlocks `complete` and downstream dependents.
  - **Cross-provider review second:** For `blast=repo|prod` or non-deterministic outcomes, allow an independent verifier agent to emit a compact `:::finding` (`severity`, `blocking: true|false`, `evidence`). Any `blocking: true` finding auto-bounces the task back to the worker without waking the human.
- [x] **2.3 Written "Good" Criteria on Tasks** (`packages/sdk/src/board-blocks.ts`, `packages/daemon/src/board.ts`)
  - Allow tasks to declare checkable acceptance lines in `:::plan` (or `verify_cmd` / `verify_url` labels) plus `blast=local|repo|prod`.
  - Autopilot dispatcher refuses to burn tokens on vague tasks with zero acceptance criteria — it asks for clarity once up front.

---

### Phase 3 — Invisible Machinery *(Auto-Dispatch, Bounded Authority, Self-Healing)*

Make ready work move end-to-end across machines and cloud bots without human nudging, while staying strictly inside explicit authority limits.

- [ ] **3.1 Opt-In `spawn` Watcher & Simple Policy Dispatcher** (`packages/daemon/src/board.ts`, `packages/daemon/src/store.ts`, `packages/sdk/src/config.ts`)
  - Gated behind `[autopilot] enabled = false, mode = "propose" | "supervised" | "auto"`.
  - Add `target_kind = "spawn"` to `[[board.watchers]]` (reusing existing spoke/T3/Devin/Herdr launch actions): when `task.ready` fires, atomically claim (incrementing `claim_epoch`), start the worker on the matching healthy spoke, and stamp session metadata on the thread.
  - Enforce authority bounds at the execution boundary (`BridgeStore.runAction`):
    - `blast=local` → dispatch, verify, complete silently → lands in **Recap**.
    - `blast=repo` → dispatch in isolated branch/worktree, open PR, independently verify → lands in **Recap** (or **Decisions** if blocked after retries).
    - `blast=prod` → always pauses at a human **Decision** (`:::choice`) before external/irreversible execution.
- [ ] **3.2 Explainable Routing Strip (`Agent Router` pattern)** (`packages/web/src/components/FleetView.tsx`)
  - Compact inline panel showing *why* a ready task was dispatched, queued, or held (matched host/capability/policy) with 1-click Override / Pause — no separate dashboard tab.
- [ ] **3.3 Stall, Loop & Collision Self-Healing** (`packages/daemon/src/board.ts`, `packages/plugins/src/agents/t3.ts`)
  - Act on telemetry we already collect from T3 `turn_items` and `checkpoints` (expose full changed-file list beyond the current 14-checkpoint / 8-file UI cap):
    - **Stall / error loop:** Same tool error 3× in a row or no turn progress for `N` minutes → auto-send one corrective steer or release-and-retry once; escalate to **Decisions** only after `K` failures.
    - **Active-only collision broker (`Agent Overlap` pattern):** Surface an alert *only* when two live runs touch overlapping files/lockfiles, with 1-click `Serialize` / `Hold one` / `Reassign`. Hidden when 0 overlaps.
- [ ] **3.4 Mid-Run Steering & Real Checkpoint Rewind** (`packages/web/src/components/FleetView.tsx`, `packages/plugins/src/agents/t3.ts`)
  - Upgrade the existing Flows Inspector (no new screen):
    - Durable `:::steer` directive queued to the agent's next safe point and logged in the audit trail.
    - Upgrade existing **Checkpoints** tab from read-only timeline to **1-click Rewind worktree to checkpoint N & retry with steer** (strictly for isolated git worktrees; never assume external side effects are reversible).
- [ ] **3.5 Per-Run Budgets & Circuit Breakers** (`packages/daemon/src/board.ts`)
  - Honor `budget.minutes` / `budget.usd` (or turn caps where provider metering isn't available) via existing `usage_summary` + Devin ACUs. Exceeding budget cleanly holds the run and escalates.

---

### Phase 4 — Perpetual Outcomes & 7-Day Pilot *(Prove It Works, or Cut It)*

- [ ] **4.1 Perpetual Outcome Checks ("Done Is a State")** (`packages/daemon/src/board.ts`)
  - Allow a completed outcome to attach a lightweight recurring check via `board_schedules` (e.g., CI health, endpoint 200, error-rate threshold, parity check).
  - Silent while green. If drift breaks the outcome, automatically opens a linked recovery task (or a **Decision** if `blast=prod`).
- [ ] **4.2 Four-Number Pilot Scorecard & Auto-Downgrade** (`packages/daemon/src/board.ts`, `packages/web/src/components/BoardView.tsx`)
  - Track four real numbers (not an analytics suite):
    1. **Verified outcomes per human decision** (primary north star)
    2. **Auto-recovery rate** (stalls/failures solved without waking the human)
    3. **Rework / revert rate** (our slop detector)
    4. **Cost per verified outcome**
  - **Automatic circuit breaker:** If rework rate > 30%, cost spikes > 2× baseline, or the verifier is offline, automatically drop `[autopilot]` to `propose` mode and notify the human.
- [ ] **4.3 7-Day Real-World Pilot & Kill Criteria**
  - Run `supervised` mode for 7 days on reversible repo + ops tasks.
  - **Keep criterion:** ≥ 3× more verified outcomes per human intervention vs. manual baseline, with zero increase in reverts/escaped defects.
  - **Kill / redesign criterion:** If supervision overhead rises or revert rate climbs, simplify or cut the offending machinery immediately.

---

## Explicitly Out of Scope (Anti-Bloat Guardrail)

To keep TUI Bridge fast, calm, and lean, we are **deliberately NOT building**:
- Jira / Linear / Kanban clones (sprints, story points, burndown charts, multi-column swimlanes for humans to drag around).
- Retrospective vanity visuals: Flame Graphs, Time Splits, Metro Maps, Org Charts, Trail viewers, or duplicate Monitor/Workbench screens.
- Mandatory multi-LLM consensus voting on every task (deterministic checks first; cross-provider review only for high-blast / judgment-heavy changes).
- Further investment in `Agent Island` beyond its current minimal status pill.
- Heavy custom workflow DSLs or multi-table enterprise RBAC when simple labels (`blast=`, `budget.`), `claim_epoch`, and existing `[[board.watchers]]` solve the problem.
