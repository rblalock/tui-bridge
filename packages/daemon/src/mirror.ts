import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { AgentItem, AgentStatus, BoardMirrorConfig, BoardThread } from "@tui-bridge/sdk";
import type { BoardEngine } from "./board.ts";

const ACTIVE_STATUSES = new Set(["open", "ready", "claimed", "held"]);

const TRIVIAL_PATTERNS: RegExp[] = [
  /^(waiting for your response|working|idle|settled|inactive|returned to parent|ready for review|approval needed|\d+ pending requests?)(?:\s*\([^)]*\))?\.?$/i,
  /^(done|ok|okay|ack|acknowledged|got it|sounds good|will do|on it|sure|thanks|thank you|working on it|completed|finished)\.?$/i,
  // CLI session resume/launch commands surfaced by session scrapers (e.g. `claude --resume <uuid>`)
  /^(?:claude|codex|hermes|gemini|devin)(?:\s+(?:--?resume|resume|--?continue|continue)\b[^\n]*)$/i,
];

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  // PEM private key blocks
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  // Bearer / Authorization headers
  {
    re: /\b(Authorization\s*:\s*Bearer\s+|Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi,
    replacement: "$1[REDACTED]",
  },
  // JWTs (three base64url segments starting with eyJ)
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // Known prefixed provider tokens / webhook secrets / API keys
  {
    re: /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|whsec_[A-Za-z0-9+/=_-]{12,}|crsr_[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{16,}|xor_[A-Za-z0-9_-]{12,}|capy_[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b/g,
    replacement: "[REDACTED]",
  },
  // Inline key=value / key: value assignments for sensitive field names
  {
    re: /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|bearer[_-]?token|client[_-]?secret|webhook[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|token|secret)\s*[:=]\s*["']?)([^\s"',;`\n]{8,})(["']?)/gi,
    replacement: "$1[REDACTED]$3",
  },
];

/** Redacts API keys, tokens, JWTs, webhook secrets, private keys, and inline secret assignments. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** Returns true when a turn summary is empty, too short, or generic status boilerplate. */
export function isTrivialTurnSummary(text: string): boolean {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length < 20) return true;
  return TRIVIAL_PATTERNS.some((re) => re.test(cleaned));
}

/** Formats a turn summary for auto-mirroring: redacts secrets, normalizes spacing, trims to maxChars. */
export function formatMirroredSummary(raw: string, maxChars: number): string {
  const safeMax = Math.max(80, Math.min(4000, Math.floor(maxChars)));
  const redacted = redactSecrets(raw)
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const prefix = "[auto] ";
  const budget = Math.max(40, safeMax - prefix.length);
  const body = redacted.length > budget ? `${redacted.slice(0, budget - 1).trimEnd()}…` : redacted;
  return `${prefix}${body}`;
}

/** Normalizes a workspace title or repo folder name into a lowercase handle slug. */
export function normalizeWorkspaceSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Finds the best live observed agent session (preferring `working`, then `review`, most recent first)
 * whose workspace or repo basename matches a claiming/posting Board actor handle (e.g. `t3-spb-app` -> `spb-app`).
 */
export function matchActorToLiveAgent(actor: string, agents: readonly AgentItem[]): AgentItem | null {
  const actorLower = actor.trim().toLowerCase();
  if (!actorLower) return null;

  let best: { agent: AgentItem; score: number } | null = null;
  for (const agent of agents) {
    const sessionId = agent.jump?.sessionId?.trim();
    if (!sessionId) continue;
    if (agent.status === "offline" || agent.isRecent) continue;

    const slugs = new Set<string>();
    const wsSlug = normalizeWorkspaceSlug(agent.workspace || "");
    if (wsSlug) slugs.add(wsSlug);
    if (agent.jump?.cwd) {
      const cwdSlug = normalizeWorkspaceSlug(basename(agent.jump.cwd));
      if (cwdSlug) slugs.add(cwdSlug);
    }
    if (slugs.size === 0) continue;

    const prefixes = agent.kind === "t3"
      ? ["t3-", "claude-", "codex-", "agent-"]
      : [`${agent.kind}-`, "t3-", "claude-", "codex-", "agent-"];

    let matchBonus = 0;
    for (const slug of slugs) {
      if (actorLower === `${agent.kind}-${slug}`) {
        matchBonus = Math.max(matchBonus, 30);
      } else if (prefixes.some((p) => actorLower === `${p}${slug}`)) {
        matchBonus = Math.max(matchBonus, 22);
      } else if (actorLower === slug) {
        matchBonus = Math.max(matchBonus, 14);
      }
    }
    if (matchBonus === 0) continue;

    const statusBonus =
      agent.status === "working" ? 20 : agent.status === "review" ? 10 : agent.status === "blocked" ? 8 : 0;
    const kindBonus = agent.kind === "t3" ? 5 : 0;
    const score = matchBonus + statusBonus + kindBonus;
    if (!best || score > best.score || (score === best.score && agent.sinceMs > best.agent.sinceMs)) {
      best = { agent, score };
    }
  }
  return best?.agent ?? null;
}

/** Extracts T3 / agent session IDs referenced via externalRef, labels, or message text. */
export function extractSessionRefs(input: {
  externalRef?: string;
  labels?: Record<string, string>;
  body?: string;
}): string[] {
  const found = new Set<string>();
  const add = (val?: string) => {
    const clean = (val ?? "").trim();
    if (clean && clean.length >= 6 && clean.length <= 160) found.add(clean);
  };

  const labels = input.labels ?? {};
  for (const key of ["t3_thread", "t3Thread", "capy_thread", "capyThread", "session_id", "sessionId", "thread_ref"]) {
    if (typeof labels[key] === "string") add(labels[key]);
  }

  const scanText = [input.externalRef ?? "", input.body ?? ""].join("\n");
  // Match t3code://app/<env>/<threadId> or https://app.t3.codes/.../<threadId>
  const urlRe = /(?:t3code:\/\/app\/[^/\s"'`)]+\/|app\.t3\.codes\/(?:app|threads)\/[^/\s"'`)]+\/)([A-Za-z0-9:._-]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(scanText)) !== null) {
    if (m[1]) add(m[1]);
  }

  // Match capy://threads/<id>, capy://captains/<id>, or https://capy.ai/(threads|captains)/<id>
  const capyUrlRe = /(?:capy:\/\/(?:threads|captains)\/|https?:\/\/capy\.ai\/(?:threads|captains)\/)([A-Za-z0-9:._-]+)/gi;
  while ((m = capyUrlRe.exec(scanText)) !== null) {
    if (m[1]) add(m[1]);
  }

  // Match bare t3:<host>:<threadId> or capy:<kind>:<threadId> refs if supplied in externalRef
  const ref = (input.externalRef ?? "").trim();
  const bareRef = ref.match(/^(?:t3|capy):[^:]+:(.+)$/);
  if (bareRef?.[1]) add(bareRef[1]);

  return [...found];
}

function isMirrorOptedOut(thread: BoardThread): boolean {
  const v = (thread.labels["auto_mirror"] ?? thread.labels["autoMirror"] ?? "").trim().toLowerCase();
  return v === "false" || v === "off" || v === "0" || v === "no";
}

function threadMatchesWorkspaceSlug(
  thread: BoardThread,
  slugs: Set<string>,
  agentKind: string,
): { score: number; actor: string } | null {
  if (!ACTIVE_STATUSES.has(thread.status) || isMirrorOptedOut(thread)) return null;

  const ownerCandidates: Array<{ handle: string; weight: number }> = [];
  if (thread.claimedBy.trim()) {
    ownerCandidates.push({ handle: thread.claimedBy.trim(), weight: 30 });
  }
  if (thread.assignee.trim()) {
    ownerCandidates.push({ handle: thread.assignee.trim(), weight: 20 });
  }
  if (thread.author.trim()) {
    ownerCandidates.push({ handle: thread.author.trim(), weight: 10 });
  }

  const prefixes = agentKind === "t3"
    ? ["t3-", "claude-", "codex-", "agent-"]
    : [`${agentKind}-`, "t3-", "claude-", "codex-", "agent-"];

  let best: { score: number; actor: string } | null = null;
  for (const cand of ownerCandidates) {
    const lower = cand.handle.toLowerCase();
    for (const slug of slugs) {
      if (!slug) continue;
      let matchBonus = 0;
      if (lower === `${agentKind}-${slug}`) {
        matchBonus = 25;
      } else if (prefixes.some((p) => lower === `${p}${slug}`)) {
        matchBonus = 20;
      } else if (lower === slug) {
        matchBonus = 12;
      }
      if (matchBonus > 0) {
        const statusBonus = thread.status === "claimed" ? 15 : thread.status === "open" ? 5 : 0;
        const score = cand.weight + matchBonus + statusBonus;
        if (!best || score > best.score) {
          best = { score, actor: cand.handle };
        }
      }
    }
  }
  return best;
}

interface PersistedMirrorState {
  lastPostedAt: number;
  lastHash: string;
  recentTurnKeys: string[];
}

interface MirrorThreadState {
  lastPostedAt: number;
  lastHash: string;
  pending?: {
    actor: string;
    formattedBody: string;
    hash: string;
    turnKey: string;
    agentId: string;
    sessionId?: string;
    timer: NodeJS.Timeout;
  };
}

export interface MirrorObserveResult {
  posted: boolean;
  coalesced?: boolean;
  skippedReason?: string;
  threadId?: string;
  actor?: string;
}

export class BoardProgressMirror {
  private readonly board: BoardEngine;
  private readonly config: BoardMirrorConfig;
  private readonly nowFn: () => number;
  private readonly stateByThread = new Map<string, MirrorThreadState>();
  private stopped = false;

  constructor(board: BoardEngine, config?: Partial<BoardMirrorConfig>, nowFn: () => number = Date.now) {
    this.board = board;
    this.config = {
      enabled: config?.enabled !== false,
      minIntervalSec: Math.max(0, config?.minIntervalSec ?? 600),
      maxChars: Math.max(80, Math.min(4000, config?.maxChars ?? 600)),
    };
    this.nowFn = nowFn;
  }

  /**
   * Resolves which active Board thread & actor handle an observed agent session maps to:
   * 1) Explicit session link stored in `board_sync_meta` (`session_link:<sessionId>`).
   * 2) Active Board thread whose `externalRef` or labels explicitly reference `sessionId`.
   * 3) Workspace-slug fallback matching `t3-<workspace>` / `<provider>-<workspace>` / `<workspace>`
   *    against active Board threads (preferring claimed threads, then most recently updated).
   */
  resolveTarget(agent: AgentItem): { boardThreadId: string; actor: string } | null {
    const sessionId = agent.jump?.sessionId?.trim() || "";

    // 1. Explicit persisted link
    if (sessionId) {
      const link = this.board.getSessionLink(sessionId);
      if (link) {
        const full = this.board.getThread(link.boardThreadId);
        if (full && ACTIVE_STATUSES.has(full.thread.status) && !isMirrorOptedOut(full.thread)) {
          return { boardThreadId: full.thread.id, actor: link.actor };
        }
      }
    }

    const activeThreads = this.board.listThreads({ status: "active", limit: 80 });
    if (activeThreads.length === 0) return null;

    // 2. Active thread explicitly referencing this session ID in externalRef or labels
    if (sessionId) {
      for (const t of activeThreads) {
        if (!ACTIVE_STATUSES.has(t.status) || isMirrorOptedOut(t)) continue;
        const refs = extractSessionRefs({ externalRef: t.externalRef, labels: t.labels });
        if (refs.includes(sessionId) || (t.externalRef && t.externalRef.includes(sessionId))) {
          const actor = t.claimedBy.trim() || t.assignee.trim() || t.author.trim();
          if (actor) return { boardThreadId: t.id, actor };
        }
      }
    }

    // 3. Workspace-slug fallback (e.g. workspace "spb-app" -> actor "t3-spb-app")
    const slugs = new Set<string>();
    const wsSlug = normalizeWorkspaceSlug(agent.workspace || "");
    if (wsSlug) slugs.add(wsSlug);
    if (agent.jump?.cwd) {
      const cwdSlug = normalizeWorkspaceSlug(basename(agent.jump.cwd));
      if (cwdSlug) slugs.add(cwdSlug);
    }
    if (slugs.size === 0) return null;

    let best: { boardThreadId: string; actor: string; score: number; updatedAt: number } | null = null;
    for (const t of activeThreads) {
      const match = threadMatchesWorkspaceSlug(t, slugs, agent.kind);
      if (!match) continue;
      if (
        !best ||
        match.score > best.score ||
        (match.score === best.score && t.updatedAt > best.updatedAt)
      ) {
        best = {
          boardThreadId: t.id,
          actor: match.actor,
          score: match.score,
          updatedAt: t.updatedAt,
        };
      }
    }
    return best ? { boardThreadId: best.boardThreadId, actor: best.actor } : null;
  }

  private loadPersistedState(canonicalThreadId: string): PersistedMirrorState {
    const raw = this.board.getSyncMeta(`mirror_state:${canonicalThreadId}`);
    if (!raw) return { lastPostedAt: 0, lastHash: "", recentTurnKeys: [] };
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedMirrorState>;
      return {
        lastPostedAt: typeof parsed.lastPostedAt === "number" && Number.isFinite(parsed.lastPostedAt) ? parsed.lastPostedAt : 0,
        lastHash: typeof parsed.lastHash === "string" ? parsed.lastHash : "",
        recentTurnKeys: Array.isArray(parsed.recentTurnKeys)
          ? parsed.recentTurnKeys.filter((k): k is string => typeof k === "string").slice(-16)
          : [],
      };
    } catch {
      return { lastPostedAt: 0, lastHash: "", recentTurnKeys: [] };
    }
  }

  private savePersistedState(canonicalThreadId: string, lastPostedAt: number, lastHash: string, turnKey: string): void {
    const prev = this.loadPersistedState(canonicalThreadId);
    const nextKeys = [...prev.recentTurnKeys.filter((k) => k !== turnKey), turnKey].slice(-16);
    const next: PersistedMirrorState = {
      lastPostedAt: Math.max(prev.lastPostedAt, lastPostedAt),
      lastHash,
      recentTurnKeys: nextKeys,
    };
    this.board.setSyncMeta(`mirror_state:${canonicalThreadId}`, JSON.stringify(next));
  }

  /**
   * Evaluates a live agent transition / turn completion and posts (or coalesces) a redacted
   * `[auto]` progress reply to the agent's linked active Board thread.
   */
  observeAgent(
    agent: AgentItem,
    prevStatus?: AgentStatus,
    prevLastTurnAt?: number,
  ): MirrorObserveResult {
    if (this.stopped || !this.config.enabled) {
      return { posted: false, skippedReason: "disabled" };
    }
    if (!this.board.hasWriterLock()) {
      return { posted: false, skippedReason: "not_writer" };
    }

    const transitionedToDone =
      prevStatus === "working" &&
      (agent.status === "review" || (agent.status === "done" && !agent.parentId));
    const newTurnCompleted =
      agent.status === "review" &&
      typeof agent.lastTurnAt === "number" &&
      typeof prevLastTurnAt === "number" &&
      agent.lastTurnAt > prevLastTurnAt;

    if (!transitionedToDone && !newTurnCompleted) {
      return { posted: false, skippedReason: "not_turn_end" };
    }

    // Only mirror genuine assistant turn summaries (`lastTurnSummary`).
    // Never fall back to `agent.latest`, which holds status labels or CLI resume commands (e.g. `claude --resume ...`).
    const rawSummary = (agent.lastTurnSummary ?? "").trim();
    if (!rawSummary || isTrivialTurnSummary(rawSummary)) {
      return { posted: false, skippedReason: "trivial_summary" };
    }

    const target = this.resolveTarget(agent);
    if (!target) {
      return { posted: false, skippedReason: "no_linked_thread" };
    }

    const canonicalThreadId = this.board.resolveThreadId(target.boardThreadId);
    const formattedBody = formatMirroredSummary(rawSummary, this.config.maxChars);
    const hash = createHash("sha256").update(formattedBody).digest("hex").slice(0, 16);
    const turnKey = `${agent.id}:${agent.lastTurnAt ?? 0}:${hash}`;

    const now = this.nowFn();
    const minIntervalMs = this.config.minIntervalSec * 1000;
    const persisted = this.loadPersistedState(canonicalThreadId);
    const st = this.stateByThread.get(canonicalThreadId) ?? {
      lastPostedAt: persisted.lastPostedAt,
      lastHash: persisted.lastHash,
    };
    if (persisted.lastPostedAt > st.lastPostedAt) {
      st.lastPostedAt = persisted.lastPostedAt;
    }
    if (persisted.lastHash && !st.lastHash) {
      st.lastHash = persisted.lastHash;
    }

    if (
      st.lastHash === hash ||
      persisted.lastHash === hash ||
      st.pending?.hash === hash ||
      persisted.recentTurnKeys.includes(turnKey) ||
      this.board.hasRecentMessageWithBody(canonicalThreadId, target.actor, formattedBody, Math.max(minIntervalMs, 600_000), now)
    ) {
      return { posted: false, skippedReason: "duplicate", threadId: canonicalThreadId, actor: target.actor };
    }

    const elapsed = now - st.lastPostedAt;

    if (st.lastPostedAt > 0 && minIntervalMs > 0 && elapsed < minIntervalMs) {
      // Coalesce into a single delayed flush at the end of the rate-limit window
      const delayMs = Math.max(50, minIntervalMs - elapsed);
      if (st.pending) clearTimeout(st.pending.timer);
      const timer = setTimeout(() => {
        this.flushPending(canonicalThreadId);
      }, delayMs);
      timer.unref?.();
      st.pending = {
        actor: target.actor,
        formattedBody,
        hash,
        turnKey,
        agentId: agent.id,
        sessionId: agent.jump?.sessionId,
        timer,
      };
      this.stateByThread.set(canonicalThreadId, st);
      return { posted: false, coalesced: true, threadId: canonicalThreadId, actor: target.actor };
    }

    if (st.pending) {
      clearTimeout(st.pending.timer);
      st.pending = undefined;
    }
    const ok = this.postMirrorReply(canonicalThreadId, target.actor, formattedBody, agent.id, agent.jump?.sessionId);
    if (!ok) {
      return { posted: false, skippedReason: "reply_failed", threadId: canonicalThreadId, actor: target.actor };
    }
    st.lastPostedAt = now;
    st.lastHash = hash;
    this.stateByThread.set(canonicalThreadId, st);
    this.savePersistedState(canonicalThreadId, now, hash, turnKey);
    const sid = agent.jump?.sessionId?.trim();
    if (sid) {
      this.board.setSessionLink(sid, canonicalThreadId, target.actor, {
        kind: agent.kind,
        host: agent.host,
        target: agent.jump?.target,
      });
      this.board.syncSessionLabelsToThread(canonicalThreadId, {
        sessionId: sid,
        kind: agent.kind,
        host: agent.host,
        actor: target.actor,
      });
    }
    return { posted: true, threadId: canonicalThreadId, actor: target.actor };
  }

  /** Flushes a coalesced pending update immediately if one exists (also useful in tests). */
  flushPending(rawThreadId: string): boolean {
    if (this.stopped || !this.board.hasWriterLock()) return false;
    const canonicalThreadId = this.board.resolveThreadId(rawThreadId);
    const st = this.stateByThread.get(canonicalThreadId);
    if (!st?.pending) return false;
    const pending = st.pending;
    clearTimeout(pending.timer);
    st.pending = undefined;

    const full = this.board.getThread(canonicalThreadId);
    if (!full || !ACTIVE_STATUSES.has(full.thread.status) || isMirrorOptedOut(full.thread)) {
      return false;
    }
    const now = this.nowFn();
    const persisted = this.loadPersistedState(canonicalThreadId);
    if (
      st.lastHash === pending.hash ||
      persisted.lastHash === pending.hash ||
      persisted.recentTurnKeys.includes(pending.turnKey) ||
      this.board.hasRecentMessageWithBody(
        canonicalThreadId,
        pending.actor,
        pending.formattedBody,
        Math.max(this.config.minIntervalSec * 1000, 600_000),
        now,
      )
    ) {
      return false;
    }

    const ok = this.postMirrorReply(
      canonicalThreadId,
      pending.actor,
      pending.formattedBody,
      pending.agentId,
      pending.sessionId,
    );
    if (ok) {
      st.lastPostedAt = now;
      st.lastHash = pending.hash;
      this.stateByThread.set(canonicalThreadId, st);
      this.savePersistedState(canonicalThreadId, now, pending.hash, pending.turnKey);
    }
    return ok;
  }

  private postMirrorReply(
    boardThreadId: string,
    actor: string,
    body: string,
    agentId: string,
    sessionId?: string,
  ): boolean {
    const res = this.board.reply(boardThreadId, {
      author: actor,
      body,
      data: {
        autoMirror: true,
        agentId,
        ...(sessionId ? { sessionId } : {}),
      },
    });
    return res.ok;
  }

  stop(): void {
    this.stopped = true;
    for (const st of this.stateByThread.values()) {
      if (st.pending) clearTimeout(st.pending.timer);
    }
    this.stateByThread.clear();
  }
}
