import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import {
  parseBoardBlocks,
  stateDir,
  type AttentionItem,
  type BoardAutopilotScorecard,
  type BoardBackendKind,
  type BoardChannel,
  type BoardChannelMode,
  type BoardConfig,
  type BoardDeliveryReceipt,
  type BoardDeliveryReceiptStatus,
  type BoardDispatchDecision,
  type BoardEvent,
  type BoardFileOverlap,
  type BoardInboxItem,
  type BoardInboxResult,
  type BoardMessage,
  type BoardResultBlock,
  type BoardSchedule,
  type BoardSnapshot,
  type BoardThread,
  type BoardThreadKind,
  type BoardThreadStatus,
  type BoardWatcherConfig,
} from "@tui-bridge/sdk";

export interface XorBoardOpResult {
  ok: boolean;
  code?: string;
  error?: string;
  data?: Record<string, unknown>;
  fields?: Record<string, unknown>;
}

export interface XorBoardStreamEvent {
  cursor: number;
  event_type: string;
  channel?: string;
  thread_id?: string;
  message_id?: string;
  actor?: string;
  payload?: Record<string, unknown>;
  created_at?: number;
}

export interface XorBoardStreamOptions {
  project: string;
  db: string;
  since: number;
  channels?: string[];
  products?: string[];
  onHello?: (msg: { cursor: number; project?: string; database?: string; bound_actor?: string }) => void;
  onEvent?: (ev: XorBoardStreamEvent) => void;
  onResync?: (msg: { cursor: number }) => void;
  onClose?: (info: { code?: number; reason?: string; error?: string }) => void;
}

export interface XorBoardStreamHandle {
  close(): void;
  isOpen(): boolean;
}

export interface XorSqlTransport {
  ensureDatabase(project: string, db: string, purpose: string): Promise<{ ok: boolean; error?: string }>;
  sqlRead(
    project: string,
    db: string,
    sql: string,
    params?: unknown[],
  ): Promise<{ ok: boolean; rows: Record<string, unknown>[]; error?: string }>;
  sqlWriteBatch(
    project: string,
    db: string,
    statements: Array<{ sql: string; params?: unknown[] }>,
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * Optional blessed Board write op (`POST /v1/sql_write` with `op: "board_post"`, `"board_reply"`, etc.)
   * so XOR's cloud wake/webhook rules evaluate on writes mirrored from TUI/CLI/Herdr/Hub MCP.
   */
  boardOp?(
    project: string,
    db: string,
    op: string,
    params: Record<string, unknown>,
  ): Promise<XorBoardOpResult>;
  /**
   * Optional blessed Board read op (`POST /v1/sql_read` with `op: "board_owners_list"`, etc.).
   */
  boardReadOp?(
    project: string,
    db: string,
    op: string,
    params?: Record<string, unknown>,
  ): Promise<XorBoardOpResult>;
  /**
   * Optional hibernating Board WebSocket event stream (`GET /v1/board/stream`).
   */
  openBoardStream?(opts: XorBoardStreamOptions): XorBoardStreamHandle;
}

function unwrapXorData(payload: Record<string, unknown>): unknown {
  const uc = payload["untrusted_content"];
  if (uc !== undefined) {
    if (uc && typeof uc === "object" && !Array.isArray(uc) && "data" in uc) {
      return (uc as Record<string, unknown>)["data"];
    }
    return uc;
  }
  return payload["data"];
}

function parseXorSqlRows(payload: Record<string, unknown>): Record<string, unknown>[] {
  const data = unwrapXorData(payload);
  const first = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : undefined;
  const cols = Array.isArray(first?.["columns"]) ? (first!["columns"] as string[]) : null;
  const rows = Array.isArray(first?.["rows"]) ? (first!["rows"] as unknown[][]) : null;
  if (!cols || !rows) return [];
  return rows.map((r) => {
    const obj: Record<string, unknown> = {};
    cols.forEach((c, i) => {
      obj[c] = r[i];
    });
    return obj;
  });
}

export function mentionsHandle(text: string, handle: string): boolean {
  const clean = handle.trim().replace(/^@+/, "");
  if (!clean || !text) return false;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[^A-Za-z0-9_.-])@${escaped}(?=$|[^A-Za-z0-9_.-])`, "i");
  return re.test(text);
}

export function createHttpXorSqlTransport(baseUrl: string, apiKey: string): XorSqlTransport {
  const cleanBase = baseUrl.replace(/\/$/, "");
  const call = async (
    tool: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; error?: string }> => {
    try {
      const resp = await fetch(`${cleanBase}/v1/${tool}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const text = await resp.text();
      let json: Record<string, unknown> = {};
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        // non-JSON error body
      }
      if (!resp.ok) {
        const err = json["error"] as { message?: string } | undefined;
        return { ok: false, status: resp.status, json, error: err?.message || `XOR ${tool} HTTP ${resp.status}` };
      }
      return { ok: true, status: resp.status, json };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        json: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    async ensureDatabase(project, db, purpose) {
      const probe = await call("sql_read", {
        project,
        database: db,
        op: "query",
        sql: "SELECT 1 AS ok",
      });
      if (probe.ok) return { ok: true };
      // Don't attempt database creation on auth/quota/billing errors — surface the real probe error directly
      if (probe.status === 401 || probe.status === 402 || probe.status === 403) {
        return { ok: false, error: probe.error || `XOR sql_read HTTP ${probe.status}` };
      }
      const created = await call("create", {
        kind: "database",
        project,
        name: db,
        purpose,
      });
      if (created.ok) return { ok: true };
      // Might already exist or key may be read-only
      const probe2 = await call("sql_read", {
        project,
        database: db,
        op: "query",
        sql: "SELECT 1 AS ok",
      });
      if (probe2.ok) return { ok: true };
      return { ok: false, error: probe2.error || probe.error || created.error || "Could not access XOR database" };
    },
    async sqlRead(project, db, sql, params = []) {
      const res = await call("sql_read", {
        project,
        database: db,
        op: "query",
        sql,
        params,
      });
      if (!res.ok) return { ok: false, rows: [], error: res.error };
      return { ok: true, rows: parseXorSqlRows(res.json) };
    },
    async sqlWriteBatch(project, db, statements) {
      const res = await call("sql_write", {
        project,
        database: db,
        op: "batch",
        statements: statements.map((s) => ({ sql: s.sql, params: s.params ?? [] })),
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true };
    },
    async boardOp(project, db, op, params) {
      const res = await call("sql_write", {
        project,
        database: db,
        op,
        ...params,
      });
      if (!res.ok) {
        const err = res.json["error"] as { code?: string; message?: string } | undefined;
        return { ok: false, code: err?.code, error: res.error };
      }
      const rawData = unwrapXorData(res.json);
      const data =
        rawData && typeof rawData === "object" && !Array.isArray(rawData)
          ? (rawData as Record<string, unknown>)
          : undefined;
      const rawFields = res.json["fields"];
      const fields =
        rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)
          ? (rawFields as Record<string, unknown>)
          : undefined;
      return { ok: true, data, fields };
    },
    async boardReadOp(project, db, op, params = {}) {
      const res = await call("sql_read", {
        project,
        database: db,
        op,
        ...params,
      });
      if (!res.ok) {
        const err = res.json["error"] as { code?: string; message?: string } | undefined;
        return { ok: false, code: err?.code, error: res.error };
      }
      const rawData = unwrapXorData(res.json);
      const data =
        rawData && typeof rawData === "object" && !Array.isArray(rawData)
          ? (rawData as Record<string, unknown>)
          : undefined;
      const rawFields = res.json["fields"];
      const fields =
        rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)
          ? (rawFields as Record<string, unknown>)
          : undefined;
      return { ok: true, data, fields };
    },
    openBoardStream(opts) {
      const wsBase = cleanBase.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
      const sp = new URLSearchParams();
      sp.set("project", opts.project);
      sp.set("database", opts.db);
      if (opts.since > 0) sp.set("since", String(Math.floor(opts.since)));
      if (opts.channels && opts.channels.length > 0) sp.set("channel", opts.channels.join(","));
      if (opts.products && opts.products.length > 0) sp.set("product", opts.products.join(","));
      const url = `${wsBase}/v1/board/stream?${sp.toString()}`;

      // Deliberately omit any Origin header (server-to-server Bearer WebSocket auth)
      const ws = new WebSocket(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        handshakeTimeout: 10_000,
      });

      let closedManually = false;
      let closedNotified = false;
      let lastError: string | undefined;
      let lastPongAt = Date.now();
      let pingTimer: NodeJS.Timeout | undefined;

      const clearPing = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
      };

      ws.on("open", () => {
        lastPongAt = Date.now();
        // Plain-text "ping" -> "pong" handled at Cloudflare edge without waking the Durable Object
        pingTimer = setInterval(() => {
          if (closedManually || ws.readyState !== WebSocket.OPEN) return;
          if (Date.now() - lastPongAt > 75_000) {
            try {
              ws.terminate();
            } catch {
              // ignore terminate errors
            }
            return;
          }
          try {
            ws.send("ping");
          } catch {
            // close event will handle reconnect
          }
        }, 30_000);
        pingTimer.unref?.();
      });

      ws.on("message", (raw) => {
        lastPongAt = Date.now();
        if (closedManually) return;
        const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
        if (text === "pong") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(msg["type"] ?? "");
        if (type === "pong") return;
        if (type === "hello") {
          opts.onHello?.({
            cursor: Number(msg["cursor"] ?? 0),
            project: typeof msg["project"] === "string" ? msg["project"] : undefined,
            database: typeof msg["database"] === "string" ? msg["database"] : undefined,
            bound_actor: typeof msg["bound_actor"] === "string" ? msg["bound_actor"] : undefined,
          });
          return;
        }
        if (type === "event") {
          const payload =
            msg["payload"] && typeof msg["payload"] === "object" && !Array.isArray(msg["payload"])
              ? (msg["payload"] as Record<string, unknown>)
              : undefined;
          opts.onEvent?.({
            cursor: Number(msg["cursor"] ?? 0),
            event_type: String(msg["event_type"] ?? msg["type"] ?? ""),
            channel: typeof msg["channel"] === "string" ? msg["channel"] : undefined,
            thread_id: typeof msg["thread_id"] === "string" ? msg["thread_id"] : undefined,
            message_id: typeof msg["message_id"] === "string" ? msg["message_id"] : undefined,
            actor: typeof msg["actor"] === "string" ? msg["actor"] : undefined,
            payload,
            created_at: typeof msg["created_at"] === "number" ? msg["created_at"] : undefined,
          });
          return;
        }
        if (type === "resync") {
          opts.onResync?.({ cursor: Number(msg["cursor"] ?? 0) });
        }
      });

      ws.on("error", (err) => {
        lastError = err instanceof Error ? err.message : String(err);
      });

      ws.on("close", (code, reasonBuf) => {
        clearPing();
        if (closedManually || closedNotified) return;
        closedNotified = true;
        const reason = reasonBuf ? reasonBuf.toString("utf8") : undefined;
        opts.onClose?.({ code, reason: reason || undefined, error: lastError });
      });

      return {
        close() {
          closedManually = true;
          clearPing();
          try {
            if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
              ws.close(1000, "client shutdown");
            }
          } catch {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }
        },
        isOpen() {
          return !closedManually && ws.readyState === WebSocket.OPEN;
        },
      };
    },
  };
}

const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS board_channels (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'queue',
    auto_dispatch INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS board_threads (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'discussion',
    status TEXT NOT NULL DEFAULT 'open',
    author TEXT NOT NULL,
    assignee TEXT NOT NULL DEFAULT '',
    claimed_by TEXT NOT NULL DEFAULT '',
    lease_until_ms INTEGER,
    priority INTEGER NOT NULL DEFAULT 50,
    labels_json TEXT NOT NULL DEFAULT '{}',
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    external_ref TEXT NOT NULL DEFAULT '',
    result_summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS board_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT '{}',
    no_sync INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS board_events (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread_id TEXT NOT NULL DEFAULT '',
    message_id TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS board_schedules (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    actor TEXT NOT NULL,
    prompt TEXT NOT NULL,
    wake_target TEXT NOT NULL DEFAULT '',
    run_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_board_threads_channel_status ON board_threads (channel, status, priority ASC, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_board_messages_thread ON board_messages (thread_id, created_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_board_events_channel_cursor ON board_events (channel, cursor ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_board_schedules_due ON board_schedules (status, run_at_ms ASC)`,
];

const DEFAULT_CHANNELS: Array<{ name: string; description: string; mode: BoardChannelMode; autoDispatch: boolean }> = [
  {
    name: "tasks",
    description: "Actionable engineering & ops tasks with atomic claim leases",
    mode: "queue",
    autoDispatch: false,
  },
  {
    name: "lounge",
    description: "Shared agent commons for cross-project observations, riffs, and proposals",
    mode: "lounge",
    autoDispatch: false,
  },
  {
    name: "ops",
    description: "Deployments, alerts, incidents, and follow-up checks",
    mode: "queue",
    autoDispatch: false,
  },
  {
    name: "general",
    description: "General coordination, announcements, and handoffs",
    mode: "lounge",
    autoDispatch: false,
  },
];

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function cleanChannelName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^\/|\/$/g, "");
  return cleaned || "general";
}

function makeShortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

/**
 * Returns true ONLY for Hub-generated temporary pre-rekey local message IDs (`msg_` + 10 hex chars = length 14).
 * Canonical XOR message IDs are `msg_` + 16 hex chars (length 20) and must NEVER match `findLocalDup`.
 */
export function isLocalTempMessageId(id: string): boolean {
  return /^msg_[0-9a-f]{10}$/i.test(id);
}

const activeBoardLockOwners = new Map<string, string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function resolveBoardDbPath(dbPath?: string): string {
  return dbPath || join(stateDir(), "board.db");
}

export interface BoardWriterLockInfo {
  locked: boolean;
  pid?: number;
  instanceId?: string;
  lockPath: string;
}

/**
 * Checks whether an active live process currently holds the exclusive single-writer lock for `board.db`.
 */
export function checkBoardWriterLock(dbPath?: string): BoardWriterLockInfo {
  const targetPath = resolveBoardDbPath(dbPath);
  if (targetPath === ":memory:") {
    return { locked: false, lockPath: "" };
  }
  const lockPath = `${targetPath}.writer.lock`;
  const inProcOwner = activeBoardLockOwners.get(lockPath);
  if (inProcOwner) {
    return { locked: true, pid: process.pid, instanceId: inProcOwner, lockPath };
  }
  if (!existsSync(lockPath)) {
    return { locked: false, lockPath };
  }
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = safeJsonParse<{ pid?: number; instanceId?: string; acquiredAt?: number }>(raw, {});
    const pid = typeof parsed.pid === "number" ? parsed.pid : 0;
    if (pid > 0 && isProcessAlive(pid)) {
      return {
        locked: true,
        pid,
        instanceId: typeof parsed.instanceId === "string" ? parsed.instanceId : undefined,
        lockPath,
      };
    }
  } catch {
    // unreadable lockfile treated as stale
  }
  return { locked: false, lockPath };
}

/**
 * Vercel Board-style label filter matching:
 * - `"*"` or `""` matches any thread that has the key present (any non-empty value)
 * - `"open|draft"` matches if the actual value equals any `|`-separated candidate
 * - `"bug"` matches exact value `"bug"`
 */
export function matchesLabelFilter(
  actual: Record<string, string>,
  required?: Record<string, string>,
): boolean {
  if (!required) return true;
  for (const [k, expr] of Object.entries(required)) {
    const val = actual[k];
    if (val === undefined || val === "") return false;
    const trimmed = expr.trim();
    if (trimmed === "" || trimmed === "*") continue;
    const choices = trimmed.split("|").map((s) => s.trim());
    if (!choices.includes(val)) return false;
  }
  return true;
}

function normalizeOwnerMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    const val = typeof v === "string" ? v.trim().replace(/^@+/, "") : "";
    if (key && val) out[key] = val;
  }
  return out;
}

function mergeProductIntoLabelFilter(
  label?: Record<string, string>,
  product?: string,
  products?: string[],
): Record<string, string> | undefined {
  const vals: string[] = [];
  if (product?.trim()) {
    for (const part of product.split(",")) {
      const clean = part.trim();
      if (clean) vals.push(clean);
    }
  }
  if (products && products.length > 0) {
    for (const p of products) {
      const clean = p.trim();
      if (clean) vals.push(clean);
    }
  }
  if (vals.length === 0) return label;
  const deduped = [...new Set(vals)];
  return { ...(label ?? {}), product: deduped.join("|") };
}

/** Matches a channel against a list of exact names or trailing-slash subtree prefixes (e.g. `"dev/"`). */
export function matchesChannelPatterns(channel: string, patterns?: readonly string[]): boolean {
  if (!patterns || patterns.length === 0) return true;
  const clean = channel.trim().toLowerCase().replace(/^#+/, "");
  return patterns.some((raw) => {
    const p = raw.trim().toLowerCase().replace(/^#+/, "");
    if (!p || p === "*" || p === "all") return true;
    if (p.endsWith("/")) {
      const prefix = p.replace(/\/+$/, "");
      return clean === prefix || clean.startsWith(`${prefix}/`);
    }
    return clean === p;
  });
}

export interface BoardEngineOptions {
  config?: Partial<BoardConfig>;
  xorTransport?: XorSqlTransport;
  onChange?: (event?: BoardEvent) => void;
  onScheduleFired?: (schedule: BoardSchedule, channel: BoardChannel | null) => void;
  /** Acquire exclusive single-writer lock on file-backed board.db (default true; false for :memory:). */
  acquireWriterLock?: boolean;
  /** Throw in constructor if another live writer already holds the board.db lock (default false). */
  strictWriterLock?: boolean;
  /** Outbox row claim lease duration in ms (default 30_000). */
  outboxLeaseMs?: number;
  /** Periodic full message-ID reconcile interval in ms (default 30 minutes). */
  reconcileIntervalMs?: number;
  /** Optional controllable clock for deterministic testing (default Date.now). */
  nowFn?: () => number;
}

export interface BoardReconcileResult {
  ok: boolean;
  repairedThreads: number;
  repairedMessages: number;
  diffCount: number;
  remoteThreadCount: number;
  remoteMessageCount: number;
  localThreadCount: number;
  localMessageCount: number;
  error?: string;
}

export interface BoardSyncStatus {
  backendActive: "sqlite" | "xor";
  backendConfigured: BoardBackendKind;
  xorProject?: string;
  xorDb?: string;
  xorStreamConnected: boolean;
  /** Local SQLite board_events AUTOINCREMENT cursor (independent from XOR's cursor; never compare directly). */
  localCursor: number;
  /** Persisted XOR board_events watermark (`xor_last_cursor`); directly comparable to XOR `latestCursor`. */
  xorLastCursor: number;
  outboxPending: number;
  localThreadCount: number;
  localMessageCount: number;
  reconcileDiffCount: number | null;
  reconcileRepaired: number;
  reconcileAt: number | null;
  reconcileError: string | null;
  xorSyncedAt: number | null;
  xorError: string | null;
  writerLocked: boolean;
  writerPid: number | null;
}

export interface CreateThreadInput {
  channel: string;
  title: string;
  body?: string;
  kind?: BoardThreadKind;
  status?: BoardThreadStatus;
  author: string;
  assignee?: string;
  priority?: number;
  product?: string;
  labels?: Record<string, string>;
  dependsOn?: string[];
  externalRef?: string;
  data?: Record<string, unknown>;
}

export interface ClaimTaskInput {
  threadId?: string;
  channel?: string;
  product?: string;
  products?: string[];
  labels?: Record<string, string>;
  actor: string;
  leaseSec?: number;
}

export interface ClaimTaskResult {
  ok: boolean;
  reason?: "claimed" | "task_claimed" | "nothing_ready" | "not_found" | "not_claimable" | "board_halted";
  claimedBy?: string;
  claimEpoch?: number;
  thread?: BoardThread;
}

export type SettleAction = "complete" | "fail" | "release" | "hold" | "cancel" | "reopen" | "request_verification";

export type SettleRejectReason =
  | "not_found"
  | "board_halted"
  | "stale_epoch"
  | "not_lease_holder"
  | "lease_expired"
  | "invalid_status"
  | "proof_required"
  | "self_verification_forbidden"
  | "prod_requires_human";

const PROTECTED_POLICY_LABELS = new Set(["verify_url", "verify_cmd", "blast", "require_proof", "verify"]);

export function isSafeVerifyUrl(rawUrl: string): { ok: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid verify_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Disallowed verify_url scheme (${parsed.protocol})` };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".ts.net") ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return { ok: false, reason: `verify_url host "${host}" is blocked (loopback/private/internal)` };
  }
  return { ok: true };
}

export interface BoardHaltState {
  halted: boolean;
  haltedAt?: number;
  haltedBy?: string;
  reason?: string;
}

export interface BoardSearchOptions {
  q?: string;
  channel?: string;
  kind?: BoardThreadKind;
  status?: BoardThreadStatus | "active";
  author?: string;
  assignee?: string;
  claimedBy?: string;
  participant?: string;
  product?: string;
  products?: string[];
  label?: Record<string, string>;
  limit?: number;
  offset?: number;
}

export interface BoardSearchResult {
  threads: BoardThread[];
  total: number;
  offset: number;
  hasMore: boolean;
}

function buildFtsMatchExpr(rawQuery: string): string {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length > 0 && /[\p{L}\p{N}]/u.test(t));
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" AND ");
}

export class BoardEngine {
  readonly config: BoardConfig;
  private readonly db: DatabaseSync;
  private readonly dbTargetPath: string;
  private readonly instanceId: string;
  private readonly outboxLeaseMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly lockPath: string;
  private ownsWriterLock = false;
  private writerLocked = true;
  private writerLockHolderPid: number | null = process.pid;
  private exitUnlockHandler?: () => void;
  private readonly xorTransport?: XorSqlTransport;
  private readonly onChange?: (event?: BoardEvent) => void;
  private readonly onScheduleFired?: (schedule: BoardSchedule, channel: BoardChannel | null) => void;
  private readonly nowFn: () => number;
  private backendActive: "sqlite" | "xor" = "sqlite";
  private xorPermanentReadOnly = false;
  private xorReconnectAttempts = 0;
  private ftsAvailable = false;
  private xorSyncedAt?: number;
  private xorError?: string;
  private xorLastCursor = 0;
  private xorLastActivityMs = Date.now();
  private xorStream: XorBoardStreamHandle | null = null;
  private xorStreamConnected = false;
  private xorStreamReconnectTimer?: NodeJS.Timeout;
  private xorStreamPullTimer?: NodeJS.Timeout;
  private xorStreamReconnectAttempts = 0;
  private xorPullInFlight: Promise<{ merged: number; error?: string }> | null = null;
  private xorPullQueued = false;
  private xorPullReconcileQueued = false;
  private boardOwners: Record<string, string> = {};
  private reconcileAt?: number;
  private reconcileDiffCount?: number;
  private reconcileRepaired = 0;
  private reconcileError?: string;
  private reconcileInFlight: Promise<BoardReconcileResult> | null = null;
  private xorWriteQueue: Promise<void> = Promise.resolve();
  private readonly outboxCallbacks = new Map<number, (res: XorBoardOpResult) => void>();
  private readonly idAliases = new Map<string, string>();
  private readonly ownXorCursors = new Set<number>();
  private readonly pendingMsgReconcile = new Map<string, { threadId: string; author: string; body: string }>();
  private readonly watcherCooldowns = new Map<string, number>();
  private readonly watcherTargetCooldowns = new Map<string, number>();
  private readonly dispatchDecisions: BoardDispatchDecision[] = [];
  private scorecardCache: { at: number; value: BoardAutopilotScorecard } | null = null;
  private sweepTimer?: NodeJS.Timeout;
  private xorSyncTimer?: NodeJS.Timeout;
  private reconcileTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(opts: BoardEngineOptions = {}) {
    const c = opts.config ?? {};
    this.config = {
      enabled: c.enabled !== false,
      backend: c.backend ?? "auto",
      dbPath: c.dbPath,
      xorBaseUrl: c.xorBaseUrl || "https://systemofreason.com",
      xorApiKey: c.xorApiKey,
      xorProject: c.xorProject || "board",
      xorDb: c.xorDb || "default",
      syncIntervalMs: Math.max(5_000, c.syncIntervalMs ?? 20_000),
      reconcileIntervalMs: c.reconcileIntervalMs,
      defaultLeaseSec: Math.max(30, c.defaultLeaseSec ?? 900),
      humanActor: c.humanActor || process.env["USER"] || "human",
      channels: c.channels,
      watchers: c.watchers,
      autopilot: c.autopilot ?? { enabled: false, mode: "propose", maxReworkRate: 0.3, defaultBudgetMin: 30 },
    };
    this.onChange = opts.onChange;
    this.onScheduleFired = opts.onScheduleFired;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.instanceId = `${process.pid}:${randomUUID().slice(0, 8)}`;
    this.outboxLeaseMs = Math.max(250, opts.outboxLeaseMs ?? 30_000);
    this.reconcileIntervalMs = Math.max(1_000, opts.reconcileIntervalMs ?? c.reconcileIntervalMs ?? 30 * 60_000);

    const targetPath = resolveBoardDbPath(this.config.dbPath);
    this.dbTargetPath = targetPath;
    this.lockPath = targetPath === ":memory:" ? "" : `${targetPath}.writer.lock`;
    if (targetPath !== ":memory:") {
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    }

    const shouldAcquireLock = targetPath !== ":memory:" && opts.acquireWriterLock !== false;
    if (shouldAcquireLock) {
      this.acquireSingleWriterLock(Boolean(opts.strictWriterLock));
    } else {
      this.writerLocked = true;
      this.writerLockHolderPid = process.pid;
    }

    this.db = new DatabaseSync(targetPath);
    if (targetPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    }
    for (const stmt of SCHEMA_STATEMENTS) {
      this.db.exec(stmt);
    }
    this.initLocalSyncTables();
    this.boardOwners = normalizeOwnerMap(safeJsonParse<Record<string, unknown>>(this.getSyncMeta("board_owners"), {}));
    this.initFtsIndex();
    this.seedDefaultChannels();

    if (opts.xorTransport) {
      this.xorTransport = opts.xorTransport;
    } else if (this.config.backend !== "sqlite" && this.config.xorApiKey) {
      this.xorTransport = createHttpXorSqlTransport(
        this.config.xorBaseUrl || "https://systemofreason.com",
        this.config.xorApiKey,
      );
    }
  }

  private acquireSingleWriterLock(strict: boolean): void {
    if (!this.lockPath) {
      this.writerLocked = true;
      return;
    }
    const payload = JSON.stringify({
      pid: process.pid,
      instanceId: this.instanceId,
      acquiredAt: Date.now(),
    });

    const tryCreate = (): boolean => {
      if (activeBoardLockOwners.has(this.lockPath)) {
        this.writerLocked = false;
        this.writerLockHolderPid = process.pid;
        return false;
      }
      try {
        const fd = openSync(this.lockPath, "wx", 0o600);
        try {
          writeSync(fd, payload);
        } finally {
          closeSync(fd);
        }
        activeBoardLockOwners.set(this.lockPath, this.instanceId);
        this.ownsWriterLock = true;
        this.writerLocked = true;
        this.writerLockHolderPid = process.pid;
        this.exitUnlockHandler = () => {
          this.releaseSingleWriterLock();
        };
        process.once("exit", this.exitUnlockHandler);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
          this.writerLocked = false;
          this.writerLockHolderPid = null;
          return false;
        }
        return false;
      }
    };

    if (tryCreate()) return;

    // Lockfile exists: check if its PID is still alive; clean up if stale.
    const existing = checkBoardWriterLock(this.dbTargetPath);
    if (!existing.locked && !activeBoardLockOwners.has(this.lockPath)) {
      try {
        unlinkSync(this.lockPath);
      } catch {
        // ignore race
      }
      if (tryCreate()) return;
    }

    const holder = checkBoardWriterLock(this.dbTargetPath);
    this.writerLocked = false;
    this.writerLockHolderPid = holder.pid ?? null;
    if (strict) {
      throw new Error(
        `Board single-writer lock (${this.lockPath}) is already held by live PID ${holder.pid ?? "unknown"}. Refusing to start a second writer on ${this.dbTargetPath}.`,
      );
    }
  }

  private releaseSingleWriterLock(): void {
    if (!this.ownsWriterLock || !this.lockPath) return;
    this.ownsWriterLock = false;
    if (activeBoardLockOwners.get(this.lockPath) === this.instanceId) {
      activeBoardLockOwners.delete(this.lockPath);
    }
    try {
      if (existsSync(this.lockPath)) {
        const parsed = safeJsonParse<{ instanceId?: string }>(readFileSync(this.lockPath, "utf8"), {});
        if (parsed.instanceId === this.instanceId) {
          unlinkSync(this.lockPath);
        }
      }
    } catch {
      // ignore unlock errors
    }
    if (this.exitUnlockHandler) {
      process.off("exit", this.exitUnlockHandler);
      this.exitUnlockHandler = undefined;
    }
  }

  hasWriterLock(): boolean {
    return this.writerLocked && !this.stopped;
  }

  getWriterLockPid(): number | null {
    return this.writerLockHolderPid;
  }

  private initLocalSyncTables(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_xor_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      op TEXT NOT NULL DEFAULT '',
      local_thread_id TEXT NOT NULL DEFAULT '',
      local_msg_id TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT NOT NULL DEFAULT '',
      claimed_by TEXT NOT NULL DEFAULT '',
      lease_until_ms INTEGER NOT NULL DEFAULT 0,
      params_json TEXT NOT NULL DEFAULT '{}',
      fallback_sql_json TEXT NOT NULL DEFAULT '[]',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    )`);
    // Idempotent schema upgrade for existing board.db files
    try {
      const cols = new Set(
        (this.db.prepare(`PRAGMA table_info(board_xor_outbox)`).all() as Array<{ name?: string }>)
          .map((c) => String(c.name ?? "")),
      );
      if (!cols.has("idempotency_key")) {
        this.db.exec(`ALTER TABLE board_xor_outbox ADD COLUMN idempotency_key TEXT NOT NULL DEFAULT ''`);
      }
      if (!cols.has("claimed_by")) {
        this.db.exec(`ALTER TABLE board_xor_outbox ADD COLUMN claimed_by TEXT NOT NULL DEFAULT ''`);
      }
      if (!cols.has("lease_until_ms")) {
        this.db.exec(`ALTER TABLE board_xor_outbox ADD COLUMN lease_until_ms INTEGER NOT NULL DEFAULT 0`);
      }
    } catch {
      // ignore if already migrated
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_board_xor_outbox_retry ON board_xor_outbox(next_retry_at, id)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_board_xor_outbox_claim ON board_xor_outbox(claimed_by, lease_until_ms, next_retry_at, id)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_delivery_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      target_name TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_board_delivery_receipts_thread ON board_delivery_receipts (thread_id, updated_at DESC)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_watcher_hops (
      thread_id TEXT NOT NULL,
      watcher_name TEXT NOT NULL,
      window_start_ms INTEGER NOT NULL,
      hop_count INTEGER NOT NULL DEFAULT 0,
      last_actor TEXT NOT NULL DEFAULT '',
      tripped INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, watcher_name)
    )`);
    // Idempotent schema upgrades on existing board.db files (do not swallow real SQL errors)
    const thCols = new Set(
      (this.db.prepare(`PRAGMA table_info(board_threads)`).all() as Array<{ name?: string }>)
        .map((c) => String(c.name ?? "")),
    );
    if (!thCols.has("claim_epoch")) {
      this.db.exec(`ALTER TABLE board_threads ADD COLUMN claim_epoch INTEGER NOT NULL DEFAULT 0`);
    }
    const schCols = new Set(
      (this.db.prepare(`PRAGMA table_info(board_schedules)`).all() as Array<{ name?: string }>)
        .map((c) => String(c.name ?? "")),
    );
    if (!schCols.has("interval_sec")) {
      this.db.exec(`ALTER TABLE board_schedules ADD COLUMN interval_sec INTEGER NOT NULL DEFAULT 0`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_board_events_type_created ON board_events (type, created_at DESC)`);
    try {
      const curRow = this.db.prepare(`SELECT value FROM board_sync_meta WHERE key = 'xor_last_cursor'`).get() as
        | { value?: string }
        | undefined;
      const saved = Number(curRow?.value ?? 0);
      if (Number.isFinite(saved) && saved > 0) this.xorLastCursor = saved;
      const aliasRows = this.db
        .prepare(`SELECT key, value FROM board_sync_meta WHERE key LIKE 'alias:%'`)
        .all() as Array<{ key?: string; value?: string }>;
      for (const r of aliasRows) {
        if (r.key && r.value) this.idAliases.set(r.key.slice(6), r.value);
      }
    } catch {
      // ignore meta load errors
    }
  }

  private now(): number {
    return this.nowFn();
  }

  getHaltState(): BoardHaltState {
    const raw = this.getSyncMeta("board_halted");
    if (raw !== "1") return { halted: false };
    const atRaw = Number(this.getSyncMeta("board_halted_at") ?? 0);
    return {
      halted: true,
      haltedAt: Number.isFinite(atRaw) && atRaw > 0 ? atRaw : undefined,
      haltedBy: this.getSyncMeta("board_halted_by") || undefined,
      reason: this.getSyncMeta("board_halt_reason") || undefined,
    };
  }

  isHalted(): boolean {
    return this.getSyncMeta("board_halted") === "1";
  }

  halt(actor: string, reason = ""): BoardHaltState {
    const now = this.now();
    const cleanActor = actor.trim() || this.config.humanActor;
    const cleanReason = reason.trim();
    this.setSyncMeta("board_halted", "1");
    this.setSyncMeta("board_halted_at", String(now));
    this.setSyncMeta("board_halted_by", cleanActor);
    this.setSyncMeta("board_halt_reason", cleanReason);
    const ev = this.appendEvent(
      "board.halted",
      "ops",
      "",
      "",
      cleanActor,
      { reason: cleanReason || "Emergency halt activated" },
      now,
    );
    this.onChange?.(ev.event);
    return this.getHaltState();
  }

  resume(actor: string): BoardHaltState {
    const now = this.now();
    const cleanActor = actor.trim() || this.config.humanActor;
    const prevHaltedAt = Number(this.getSyncMeta("board_halted_at") ?? 0);
    const haltDurationMs =
      this.isHalted() && Number.isFinite(prevHaltedAt) && prevHaltedAt > 0
        ? Math.max(0, now - prevHaltedAt)
        : 0;
    if (haltDurationMs > 0) {
      // Extend active leases by the halt duration so in-flight work is not expired by an emergency pause
      this.db
        .prepare(
          `UPDATE board_threads SET lease_until_ms = lease_until_ms + ? WHERE status = 'claimed' AND lease_until_ms IS NOT NULL`,
        )
        .run(haltDurationMs);
    }
    this.setSyncMeta("board_halted", "0");
    this.setSyncMeta("board_halted_at", "");
    this.setSyncMeta("board_halted_by", "");
    this.setSyncMeta("board_halt_reason", "");
    const ev = this.appendEvent("board.resumed", "ops", "", "", cleanActor, { extendedLeaseMs: haltDurationMs }, now);
    this.onChange?.(ev.event);
    return { halted: false };
  }

  resetWatcherHops(rawThreadId: string): void {
    if (this.stopped) return;
    const threadId = this.resolveThreadId(rawThreadId);
    try {
      this.db.prepare(`DELETE FROM board_watcher_hops WHERE thread_id = ?`).run(threadId);
    } catch {
      // ignore
    }
  }

  getWatcherHopCount(rawThreadId: string, watcherName: string): { hopCount: number; tripped: boolean } {
    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db
      .prepare(`SELECT hop_count, tripped FROM board_watcher_hops WHERE thread_id = ? AND watcher_name = ?`)
      .get(threadId, watcherName) as { hop_count?: number; tripped?: number } | undefined;
    return {
      hopCount: Number(row?.hop_count ?? 0),
      tripped: Boolean(row?.tripped),
    };
  }

  recordDispatchDecision(decision: Omit<BoardDispatchDecision, "at">): void {
    this.dispatchDecisions.unshift({ ...decision, at: this.now() });
    if (this.dispatchDecisions.length > 12) this.dispatchDecisions.length = 12;
  }

  getDispatchDecisions(): BoardDispatchDecision[] {
    return [...this.dispatchDecisions];
  }

  /**
   * Active-only file collision detector: inspects currently claimed/verifying threads that declare
   * touched files in `labels.files` (comma/semicolon separated) and returns ONLY paths touched by >= 2 active runs.
   */
  detectActiveOverlaps(): BoardFileOverlap[] {
    const rows = this.db
      .prepare(
        `SELECT id, claimed_by, assignee, labels_json FROM board_threads WHERE status IN ('claimed', 'verifying')`,
      )
      .all() as Array<{ id?: string; claimed_by?: string; assignee?: string; labels_json?: string }>;
    const byFile = new Map<string, { threadIds: Set<string>; actors: Set<string> }>();
    for (const r of rows) {
      const id = String(r.id ?? "");
      const labels = safeJsonParse<Record<string, string>>(r.labels_json, {});
      const rawFiles = (labels["files"] || "").trim();
      if (!rawFiles) continue;
      const actor = String(r.claimed_by || r.assignee || "agent");
      for (const raw of rawFiles.split(/[,;\n]+/)) {
        const file = raw.trim().replace(/^\.\//, "");
        if (!file) continue;
        const entry = byFile.get(file) ?? { threadIds: new Set<string>(), actors: new Set<string>() };
        entry.threadIds.add(id);
        entry.actors.add(actor);
        byFile.set(file, entry);
      }
    }
    const overlaps: BoardFileOverlap[] = [];
    for (const [file, entry] of byFile) {
      if (entry.threadIds.size >= 2) {
        overlaps.push({
          file,
          threadIds: [...entry.threadIds],
          actors: [...entry.actors],
        });
      }
    }
    return overlaps;
  }

  /**
   * Four-number Autopilot Pilot Scorecard over a rolling 7-day window (cached 10s, invalidated on events).
   * Automatically flags `downgradedToPropose` if rework rate exceeds configured threshold (default 30% with >=5 samples).
   */
  getAutopilotScorecard(): BoardAutopilotScorecard {
    const now = this.now();
    if (this.scorecardCache && now - this.scorecardCache.at < 10_000) {
      return this.scorecardCache.value;
    }
    const sinceMs = now - 7 * 86_400_000;
    const completedRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM board_threads WHERE status = 'completed' AND updated_at >= ?`)
      .get(sinceMs) as { cnt?: number } | undefined;
    const verifiedOutcomes = Number(completedRow?.cnt ?? 0);

    const humanLower = this.config.humanActor.toLowerCase();
    const humanDecRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM board_events
         WHERE created_at >= ? AND lower(actor) = ? AND type IN ('proposal.approved', 'task.completed', 'task.held', 'task.canceled')`,
      )
      .get(sinceMs, humanLower) as { cnt?: number } | undefined;
    const humanDecisions = Number(humanDecRow?.cnt ?? 0);

    const bounceRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM board_events
         WHERE type IN ('task.verification_bounced', 'task.failed', 'watcher.loop_broken') AND created_at >= ?`,
      )
      .get(sinceMs) as { cnt?: number } | undefined;
    const reworkEvents = Number(bounceRow?.cnt ?? 0);

    const recoveredRow = this.db
      .prepare(
        `SELECT COUNT(DISTINCT e.thread_id) AS cnt FROM board_events e
         JOIN board_threads t ON t.id = e.thread_id
         WHERE t.status = 'completed' AND e.created_at >= ? AND e.type IN ('task.expired', 'task.verification_bounced')`,
      )
      .get(sinceMs) as { cnt?: number } | undefined;
    const autoRecovered = Number(recoveredRow?.cnt ?? 0);

    const denom = verifiedOutcomes + reworkEvents;
    const reworkRate = denom > 0 ? Number((reworkEvents / denom).toFixed(3)) : 0;
    const maxReworkRate = this.config.autopilot?.maxReworkRate ?? 0.3;
    const downgradedToPropose = denom >= 5 && reworkRate > maxReworkRate;

    const value: BoardAutopilotScorecard = {
      verifiedOutcomes,
      humanDecisions,
      outcomesPerDecision: humanDecisions > 0 ? Number((verifiedOutcomes / humanDecisions).toFixed(2)) : null,
      autoRecovered,
      reworkRate,
      downgradedToPropose,
      ...(downgradedToPropose
        ? {
            downgradeReason: `7d rework rate ${Math.round(reworkRate * 100)}% exceeded ${Math.round(maxReworkRate * 100)}% cap — autopilot downgraded to propose mode`,
          }
        : {}),
    };
    this.scorecardCache = { at: now, value };
    return value;
  }

  getSyncMeta(key: string): string | null {
    if (this.stopped) return null;
    try {
      const row = this.db.prepare(`SELECT value FROM board_sync_meta WHERE key = ?`).get(key) as
        | { value?: string }
        | undefined;
      return typeof row?.value === "string" ? row.value : null;
    } catch {
      return null;
    }
  }

  setSyncMeta(key: string, value: string): void {
    if (this.stopped) return;
    try {
      this.db
        .prepare(`INSERT INTO board_sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(key, value);
    } catch {
      // ignore meta write errors
    }
  }

  deleteSyncMeta(key: string): void {
    if (this.stopped) return;
    try {
      this.db.prepare(`DELETE FROM board_sync_meta WHERE key = ?`).run(key);
    } catch {
      // ignore meta delete errors
    }
  }

  private draftMetaKey(actor: string, threadId: string): string {
    const cleanActor = (actor || "human").trim().toLowerCase() || "human";
    const canonical = this.resolveThreadId(threadId.trim());
    return `web_draft:${cleanActor}:${canonical}`;
  }

  getDraft(actor: string, threadId: string): { body: string; updatedAt: number } | null {
    if (!threadId.trim()) return null;
    const raw = this.getSyncMeta(this.draftMetaKey(actor, threadId));
    if (!raw) return null;
    const parsed = safeJsonParse<{ body?: string; updatedAt?: number }>(raw, {});
    if (typeof parsed.body !== "string" || !parsed.body) return null;
    return { body: parsed.body, updatedAt: Number(parsed.updatedAt ?? 0) };
  }

  setDraft(actor: string, threadId: string, body: string): { body: string; updatedAt: number } {
    const key = this.draftMetaKey(actor, threadId);
    const trimmed = body ?? "";
    if (!trimmed.trim()) {
      this.deleteSyncMeta(key);
      return { body: "", updatedAt: Date.now() };
    }
    const payload = { body: trimmed.slice(0, 32_000), updatedAt: Date.now() };
    this.setSyncMeta(key, JSON.stringify(payload));
    return payload;
  }

  deleteDraft(actor: string, threadId: string): void {
    if (!threadId.trim()) return;
    this.deleteSyncMeta(this.draftMetaKey(actor, threadId));
  }

  private isXorConfigured(): boolean {
    return Boolean(
      this.xorTransport &&
        (this.config.backend === "xor" || this.config.backend === "auto") &&
        !this.xorPermanentReadOnly,
    );
  }

  private initFtsIndex(): void {
    try {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS board_fts USING fts5(
        thread_id UNINDEXED,
        title,
        summary,
        labels,
        body,
        tokenize='unicode61 remove_diacritics 2'
      )`);
      this.ftsAvailable = true;
      const missing = this.db
        .prepare(
          `SELECT id FROM board_threads WHERE id NOT IN (SELECT thread_id FROM board_fts)`,
        )
        .all() as Array<{ id: string }>;
      for (const row of missing) {
        this.reindexThreadFts(String(row.id));
      }
    } catch {
      this.ftsAvailable = false;
    }
  }

  private reindexThreadFts(threadId: string, deleteOldId?: string): void {
    if (!this.ftsAvailable || this.stopped) return;
    try {
      if (deleteOldId && deleteOldId !== threadId) {
        this.db.prepare(`DELETE FROM board_fts WHERE thread_id = ?`).run(deleteOldId);
      }
      if (!threadId) return;
      this.db.prepare(`DELETE FROM board_fts WHERE thread_id = ?`).run(threadId);
      const th = this.db
        .prepare(`SELECT id, title, result_summary, labels_json, author, assignee, claimed_by FROM board_threads WHERE id = ?`)
        .get(threadId) as Record<string, unknown> | undefined;
      if (!th) return;
      const msgRow = this.db
        .prepare(`SELECT COALESCE(GROUP_CONCAT(body, ' '), '') AS bodies FROM board_messages WHERE thread_id = ?`)
        .get(threadId) as { bodies?: string } | undefined;
      const labelsObj = safeJsonParse<Record<string, string>>(th["labels_json"], {});
      const labelsText = Object.entries(labelsObj)
        .map(([k, v]) => `${k}=${v} ${k} ${v}`)
        .join(" ");
      const actorsText = [th["author"], th["assignee"], th["claimed_by"]].filter(Boolean).join(" ");
      const aliasesText = this.getAliasesForThread(threadId).join(" ");
      this.db
        .prepare(`INSERT INTO board_fts (thread_id, title, summary, labels, body) VALUES (?, ?, ?, ?, ?)`)
        .run(
          threadId,
          String(th["title"] ?? ""),
          `${String(th["result_summary"] ?? "")} ${actorsText} ${aliasesText}`.trim(),
          labelsText,
          String(msgRow?.bodies ?? ""),
        );
    } catch {
      // keep writes resilient even if FTS5 update fails
    }
  }

  private allSeedChannels(): Array<{ name: string; description: string; mode: BoardChannelMode; autoDispatch: boolean }> {
    const map = new Map<string, { name: string; description: string; mode: BoardChannelMode; autoDispatch: boolean }>();
    for (const ch of DEFAULT_CHANNELS) map.set(ch.name, ch);
    for (const ch of this.config.channels ?? []) {
      const name = cleanChannelName(ch.name);
      const prev = map.get(name);
      map.set(name, {
        name,
        description: ch.description ?? prev?.description ?? "",
        mode: ch.mode ?? prev?.mode ?? (name === "lounge" || name === "ideas" ? "lounge" : "queue"),
        autoDispatch: ch.autoDispatch ?? prev?.autoDispatch ?? false,
      });
    }
    return [...map.values()];
  }

  private seedDefaultChannels(): void {
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO board_channels (name, description, mode, auto_dispatch, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         description = CASE WHEN excluded.description != '' THEN excluded.description ELSE board_channels.description END,
         mode = excluded.mode,
         auto_dispatch = excluded.auto_dispatch`,
    );
    for (const ch of this.allSeedChannels()) {
      stmt.run(ch.name, ch.description, ch.mode, ch.autoDispatch ? 1 : 0, now);
    }
  }

  async start(): Promise<void> {
    if (!this.config.enabled || !this.writerLocked) return;
    if (this.xorTransport && (this.config.backend === "xor" || this.config.backend === "auto")) {
      await this.initXorBackend();
    }
    // Sweep expired leases & due schedules every 5 seconds
    this.sweepTimer = setInterval(() => {
      if (this.stopped) return;
      this.expireStaleLeases();
      this.fireDueSchedules();
    }, 5_000);
    this.sweepTimer.unref?.();

    // Always schedule XOR sync/reconnect loop when XOR is configured (never permanently latch offline after a boot-time fetch failure!)
    if (this.isXorConfigured()) {
      this.scheduleNextXorSync();
      this.reconcileTimer = setInterval(() => {
        if (this.stopped || this.backendActive !== "xor") return;
        void this.reconcileWithXor();
      }, this.reconcileIntervalMs);
      this.reconcileTimer.unref?.();
    }
  }

  private scheduleNextXorSync(): void {
    if (this.stopped || !this.isXorConfigured()) return;
    if (this.xorSyncTimer) clearTimeout(this.xorSyncTimer);
    let delayMs: number;
    if (this.backendActive !== "xor") {
      // Fast capped exponential backoff while reconnecting after boot/network outage: 5s -> 10s -> 20s -> 30s
      delayMs = Math.min(30_000, 5_000 * Math.pow(2, Math.min(this.xorReconnectAttempts, 3)));
    } else {
      // When the hibernating /v1/board/stream WebSocket is connected and no outbox writes are pending,
      // drop HTTP polling to a 5-minute safety net; otherwise use fast adaptive polling.
      const hasPending = this.getPendingOutboxCount() > 0;
      const idleMs = Date.now() - this.xorLastActivityMs;
      delayMs = hasPending
        ? Math.min(3_000, this.config.syncIntervalMs)
        : this.xorStreamConnected
          ? Math.max(this.config.syncIntervalMs, 300_000)
          : idleMs < 60_000
            ? Math.min(4_000, this.config.syncIntervalMs)
            : idleMs < 300_000
              ? this.config.syncIntervalMs
              : Math.max(this.config.syncIntervalMs, 30_000);
    }
    this.xorSyncTimer = setTimeout(() => {
      if (this.stopped) return;
      void this.syncFromXor().finally(() => this.scheduleNextXorSync());
    }, delayMs);
    this.xorSyncTimer.unref?.();
  }

  private disconnectXorStream(): void {
    if (this.xorStreamReconnectTimer) {
      clearTimeout(this.xorStreamReconnectTimer);
      this.xorStreamReconnectTimer = undefined;
    }
    if (this.xorStreamPullTimer) {
      clearTimeout(this.xorStreamPullTimer);
      this.xorStreamPullTimer = undefined;
    }
    this.xorStreamConnected = false;
    if (this.xorStream) {
      try {
        this.xorStream.close();
      } catch {
        // ignore close errors
      }
      this.xorStream = null;
    }
  }

  private scheduleXorStreamReconnect(): void {
    if (this.stopped || this.backendActive !== "xor" || !this.xorTransport?.openBoardStream) return;
    if (this.xorStreamReconnectTimer) clearTimeout(this.xorStreamReconnectTimer);
    const delayMs = Math.min(30_000, 2_000 * Math.pow(2, Math.min(this.xorStreamReconnectAttempts, 4)));
    this.xorStreamReconnectAttempts += 1;
    this.xorStreamReconnectTimer = setTimeout(() => {
      this.xorStreamReconnectTimer = undefined;
      if (this.stopped || this.backendActive !== "xor") return;
      this.connectXorStream();
    }, delayMs);
    this.xorStreamReconnectTimer.unref?.();
  }

  private triggerStreamPull(delayMs = 80, runReconcile = false): void {
    if (this.stopped || this.backendActive !== "xor") return;
    if (runReconcile) this.xorPullReconcileQueued = true;
    const kick = () => {
      if (this.stopped || this.backendActive !== "xor") return;
      if (this.xorPullInFlight) {
        this.xorPullQueued = true;
        return;
      }
      const shouldReconcile = this.xorPullReconcileQueued;
      this.xorPullReconcileQueued = false;
      this.xorPullInFlight = this.pullRemoteXorEvents()
        .then(async (res) => {
          if (shouldReconcile && !this.stopped) {
            await this.reconcileWithXor();
          }
          return res;
        })
        .finally(() => {
          this.xorPullInFlight = null;
          if ((this.xorPullQueued || this.xorPullReconcileQueued) && !this.stopped && this.backendActive === "xor") {
            const nextReconcile = this.xorPullReconcileQueued;
            this.xorPullQueued = false;
            this.xorPullReconcileQueued = false;
            this.triggerStreamPull(0, nextReconcile);
          }
        });
    };

    if (delayMs <= 0) {
      if (this.xorStreamPullTimer) {
        clearTimeout(this.xorStreamPullTimer);
        this.xorStreamPullTimer = undefined;
      }
      kick();
      return;
    }
    if (this.xorStreamPullTimer) return;
    this.xorStreamPullTimer = setTimeout(() => {
      this.xorStreamPullTimer = undefined;
      kick();
    }, delayMs);
    this.xorStreamPullTimer.unref?.();
  }

  private connectXorStream(): void {
    if (this.stopped || this.backendActive !== "xor" || !this.xorTransport?.openBoardStream) return;
    if (this.xorStream) {
      try {
        this.xorStream.close();
      } catch {
        // ignore
      }
      this.xorStream = null;
    }
    if (this.xorStreamReconnectTimer) {
      clearTimeout(this.xorStreamReconnectTimer);
      this.xorStreamReconnectTimer = undefined;
    }

    const handle = this.xorTransport.openBoardStream({
      project: this.config.xorProject,
      db: this.config.xorDb,
      since: this.xorLastCursor,
      onHello: (msg) => {
        if (this.stopped || this.xorStream !== handle) return;
        this.xorStreamConnected = true;
        this.xorStreamReconnectAttempts = 0;
        this.xorSyncedAt = Date.now();
        if (this.getPendingOutboxCount() === 0) this.xorError = undefined;
        this.scheduleNextXorSync();
        if (msg.cursor > this.xorLastCursor) {
          this.triggerStreamPull(0);
        }
        this.onChange?.();
      },
      onEvent: (ev) => {
        if (this.stopped || this.xorStream !== handle) return;
        this.xorSyncedAt = Date.now();
        this.xorLastActivityMs = Date.now();
        if (ev.event_type === "owners.updated") {
          void this.refreshOwnersFromXor();
        }
        if (ev.cursor > this.xorLastCursor && !this.ownXorCursors.has(ev.cursor)) {
          this.triggerStreamPull(80);
        }
      },
      onResync: () => {
        if (this.stopped || this.xorStream !== handle) return;
        this.xorSyncedAt = Date.now();
        this.triggerStreamPull(0, true);
      },
      onClose: () => {
        if (this.stopped || this.xorStream !== handle) return;
        const wasConnected = this.xorStreamConnected;
        this.xorStreamConnected = false;
        this.xorStream = null;
        this.scheduleNextXorSync();
        this.scheduleXorStreamReconnect();
        if (wasConnected) this.onChange?.();
      },
    });
    this.xorStream = handle;
  }

  getOwners(): Record<string, string> {
    return { ...this.boardOwners };
  }

  private persistOwners(owners: Record<string, string>): void {
    this.boardOwners = normalizeOwnerMap(owners);
    this.setSyncMeta("board_owners", JSON.stringify(this.boardOwners));
  }

  private lookupOwnerForProduct(product: string): string {
    const clean = product.trim().toLowerCase();
    if (!clean) return "";
    for (const [k, v] of Object.entries(this.boardOwners)) {
      if (k.toLowerCase() === clean && v) return v;
    }
    return "";
  }

  async refreshOwnersFromXor(): Promise<Record<string, string>> {
    if (this.stopped || this.backendActive !== "xor" || !this.xorTransport?.boardReadOp) {
      return this.getOwners();
    }
    try {
      const res = await this.xorTransport.boardReadOp(this.config.xorProject, this.config.xorDb, "board_owners_list", {});
      if (res.ok && res.data && typeof res.data["owners"] === "object" && res.data["owners"] !== null) {
        this.persistOwners(normalizeOwnerMap(res.data["owners"]));
        this.onChange?.();
      }
    } catch {
      // keep cached local owners on transient read failure
    }
    return this.getOwners();
  }

  async setOwners(input: {
    owners?: Record<string, string>;
    set?: Record<string, string>;
    unset?: string[];
    actor?: string;
  }): Promise<{ ok: boolean; owners: Record<string, string>; error?: string }> {
    const next: Record<string, string> = input.owners ? normalizeOwnerMap(input.owners) : { ...this.boardOwners };
    if (input.set) {
      for (const [rawK, rawV] of Object.entries(input.set)) {
        const k = rawK.trim();
        const v = String(rawV ?? "").trim().replace(/^@+/, "");
        if (!k) continue;
        if (v) next[k] = v;
        else delete next[k];
      }
    }
    if (input.unset) {
      const drop = new Set(input.unset.map((u) => u.trim().toLowerCase()).filter(Boolean));
      for (const k of Object.keys(next)) {
        if (drop.has(k.toLowerCase())) delete next[k];
      }
    }

    if (this.backendActive === "xor" && this.xorTransport?.boardOp) {
      const params: Record<string, unknown> = {
        actor: input.actor?.trim() || this.config.humanActor,
      };
      if (input.owners !== undefined) params["owners"] = next;
      if (input.set !== undefined) params["set"] = input.set;
      if (input.unset !== undefined) params["unset"] = input.unset;
      const res = await this.xorTransport.boardOp(this.config.xorProject, this.config.xorDb, "board_owners_set", params);
      if (!res.ok) {
        return { ok: false, owners: this.getOwners(), error: res.error || "Failed to update XOR owner map" };
      }
      if (res.data && typeof res.data["owners"] === "object" && res.data["owners"] !== null) {
        this.persistOwners(normalizeOwnerMap(res.data["owners"]));
        this.onChange?.();
        return { ok: true, owners: this.getOwners() };
      }
    }

    this.persistOwners(next);
    this.onChange?.();
    return { ok: true, owners: this.getOwners() };
  }

  getPendingOutboxCount(): number {
    if (this.stopped) return 0;
    try {
      const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM board_xor_outbox`).get() as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    } catch {
      return 0;
    }
  }

  stop(): void {
    this.stopped = true;
    this.disconnectXorStream();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.xorSyncTimer) clearTimeout(this.xorSyncTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    try {
      this.db.close();
    } catch {
      // ignore double close
    }
    this.releaseSingleWriterLock();
  }

  private async initXorBackend(): Promise<boolean> {
    if (!this.xorTransport || this.xorPermanentReadOnly || !this.writerLocked) return false;
    const ensure = await this.xorTransport.ensureDatabase(
      this.config.xorProject,
      this.config.xorDb,
      "Shared multi-agent coordination board (channels, tasks, leases, proposals, event log) synced with tui-bridge",
    );
    if (!ensure.ok) {
      this.backendActive = "sqlite";
      this.xorReconnectAttempts += 1;
      const errText = ensure.error || "init failed";
      if (/read-only|unauthorized|forbidden|invalid.?key|http 40[13]/i.test(errText)) {
        this.xorPermanentReadOnly = true;
      }
      this.xorError = `XOR unavailable (${errText}); using local sqlite`;
      return false;
    }
    const ddl = await this.xorTransport.sqlWriteBatch(
      this.config.xorProject,
      this.config.xorDb,
      [
        ...SCHEMA_STATEMENTS.map((sql) => ({ sql })),
        ...this.allSeedChannels().map((ch) => ({
          sql: `INSERT OR IGNORE INTO board_channels (name, description, mode, auto_dispatch, created_at) VALUES (?, ?, ?, ?, ?)`,
          params: [ch.name, ch.description, ch.mode, ch.autoDispatch ? 1 : 0, Date.now()],
        })),
      ],
    );
    if (!ddl.ok) {
      // Read-only XOR key or write denied: permanently fall back to local sqlite; transient failures retry automatically.
      this.backendActive = "sqlite";
      this.xorReconnectAttempts += 1;
      const errText = ddl.error || "read-only key";
      if (/read-only|permission|denied|unauthorized|forbidden|http 40[13]/i.test(errText)) {
        this.xorPermanentReadOnly = true;
      }
      this.xorError = `XOR write unavailable (${errText}); using local sqlite`;
      return false;
    }
    this.backendActive = "xor";
    this.xorReconnectAttempts = 0;
    this.xorError = undefined;
    await this.enqueueDrainXorOutbox();
    await this.reconcileRemoteXorDeletes();
    await this.pullRemoteXorEvents();
    await this.reconcileWithXor();
    await this.refreshOwnersFromXor();
    this.connectXorStream();
    return true;
  }

  private applyRemoteDeletes(deletedThreadIds: Iterable<string>, deletedChannels: Iterable<string>): number {
    if (this.stopped) return 0;
    let removed = 0;
    const delMsgs = this.db.prepare(`DELETE FROM board_messages WHERE thread_id = ?`);
    const delSch = this.db.prepare(`DELETE FROM board_schedules WHERE thread_id = ?`);
    const delTh = this.db.prepare(`DELETE FROM board_threads WHERE id = ?`);
    const delFts = this.ftsAvailable ? this.db.prepare(`DELETE FROM board_fts WHERE thread_id = ?`) : null;
    const delCh = this.db.prepare(
      `DELETE FROM board_channels WHERE name = ? AND NOT EXISTS (SELECT 1 FROM board_threads WHERE channel = ?)`,
    );

    for (const rawId of deletedThreadIds) {
      const tid = this.resolveThreadId(rawId);
      if (!tid) continue;
      try {
        delMsgs.run(tid);
        delSch.run(tid);
        const info = delTh.run(tid);
        delFts?.run(tid);
        if (Number(info.changes) > 0) removed++;
      } catch {
        // ignore individual delete errors
      }
    }

    for (const rawCh of deletedChannels) {
      const ch = cleanChannelName(rawCh);
      if (!ch) continue;
      try {
        const info = delCh.run(ch, ch);
        if (Number(info.changes) > 0) removed++;
      } catch {
        // ignore channel delete errors
      }
    }
    return removed;
  }

  private async reconcileRemoteXorDeletes(): Promise<void> {
    if (this.stopped || this.backendActive !== "xor" || !this.xorTransport) return;
    try {
      const res = await this.xorTransport.sqlRead(
        this.config.xorProject,
        this.config.xorDb,
        `SELECT type, channel, thread_id FROM board_events WHERE type IN ('thread.deleted', 'channel.deleted') ORDER BY cursor ASC LIMIT 200`,
      );
      if (!res.ok || res.rows.length === 0) return;
      const delThreads = new Set<string>();
      const delChannels = new Set<string>();
      for (const r of res.rows) {
        const t = String(r["type"] ?? "");
        if (t === "thread.deleted" && typeof r["thread_id"] === "string" && r["thread_id"]) {
          delThreads.add(r["thread_id"]);
        } else if (t === "channel.deleted" && typeof r["channel"] === "string" && r["channel"]) {
          delChannels.add(r["channel"]);
        }
      }
      if (delThreads.size > 0 || delChannels.size > 0) {
        const removed = this.applyRemoteDeletes(delThreads, delChannels);
        if (removed > 0) this.onChange?.();
      }
    } catch {
      // best-effort startup reconciliation
    }
  }

  isXorActive(): boolean {
    return this.backendActive === "xor" && Boolean(this.xorTransport) && !this.stopped;
  }

  resolveThreadId(id: string): string {
    let cur = id.trim();
    for (let i = 0; i < 4; i++) {
      const next = this.idAliases.get(cur);
      if (!next || next === cur) break;
      cur = next;
    }
    return cur;
  }

  getAliasesForThread(canonicalId: string): string[] {
    const target = this.resolveThreadId(canonicalId);
    const out: string[] = [];
    for (const [alias] of this.idAliases.entries()) {
      if (alias !== target && this.resolveThreadId(alias) === target) {
        out.push(alias);
      }
    }
    return out;
  }

  registerIdAlias(localId: string, remoteId: string): void {
    this.rememberIdAlias(localId, remoteId);
    this.reindexThreadFts(this.resolveThreadId(remoteId), localId);
  }

  getSessionLink(sessionId: string): {
    boardThreadId: string;
    actor: string;
    kind?: string;
    host?: string;
    target?: string;
    updatedAt: number;
  } | null {
    if (this.stopped || !sessionId.trim()) return null;
    try {
      const row = this.db
        .prepare(`SELECT value FROM board_sync_meta WHERE key = ?`)
        .get(`session_link:${sessionId.trim()}`) as { value?: string } | undefined;
      if (!row?.value) return null;
      const parsed = safeJsonParse<{
        boardThreadId?: string;
        actor?: string;
        kind?: string;
        host?: string;
        target?: string;
        updatedAt?: number;
      }>(row.value, {});
      if (!parsed.boardThreadId || !parsed.actor) return null;
      return {
        boardThreadId: this.resolveThreadId(parsed.boardThreadId),
        actor: parsed.actor,
        ...(typeof parsed.kind === "string" && parsed.kind ? { kind: parsed.kind } : {}),
        ...(typeof parsed.host === "string" && parsed.host ? { host: parsed.host } : {}),
        ...(typeof parsed.target === "string" && parsed.target ? { target: parsed.target } : {}),
        updatedAt: Number(parsed.updatedAt ?? 0),
      };
    } catch {
      return null;
    }
  }

  getSessionLinkForThread(rawThreadId: string): {
    sessionId: string;
    boardThreadId: string;
    actor: string;
    kind?: string;
    host?: string;
    target?: string;
    updatedAt: number;
  } | null {
    if (this.stopped || !rawThreadId.trim()) return null;
    const canonical = this.resolveThreadId(rawThreadId);
    try {
      const rows = this.db
        .prepare(`SELECT key, value FROM board_sync_meta WHERE key LIKE 'session_link:%'`)
        .all() as Array<{ key?: string; value?: string }>;
      let best: {
        sessionId: string;
        boardThreadId: string;
        actor: string;
        kind?: string;
        host?: string;
        target?: string;
        updatedAt: number;
      } | null = null;
      for (const r of rows) {
        if (!r.key || !r.value) continue;
        const parsed = safeJsonParse<{
          boardThreadId?: string;
          actor?: string;
          kind?: string;
          host?: string;
          target?: string;
          updatedAt?: number;
        }>(r.value, {});
        if (!parsed.boardThreadId || !parsed.actor) continue;
        if (this.resolveThreadId(parsed.boardThreadId) !== canonical) continue;
        const updatedAt = Number(parsed.updatedAt ?? 0);
        if (!best || updatedAt >= best.updatedAt) {
          best = {
            sessionId: r.key.slice("session_link:".length),
            boardThreadId: canonical,
            actor: parsed.actor,
            ...(typeof parsed.kind === "string" && parsed.kind ? { kind: parsed.kind } : {}),
            ...(typeof parsed.host === "string" && parsed.host ? { host: parsed.host } : {}),
            ...(typeof parsed.target === "string" && parsed.target ? { target: parsed.target } : {}),
            updatedAt,
          };
        }
      }
      return best;
    } catch {
      return null;
    }
  }

  setSessionLink(
    sessionId: string,
    boardThreadId: string,
    actor: string,
    meta?: { kind?: string; host?: string; target?: string },
  ): void {
    const cleanSession = sessionId.trim();
    const cleanActor = actor.trim();
    if (!cleanSession || !boardThreadId.trim() || !cleanActor) return;
    const canonical = this.resolveThreadId(boardThreadId);
    const prev = this.getSessionLink(cleanSession);
    const kind = meta?.kind?.trim() || prev?.kind;
    const host = meta?.host?.trim() || prev?.host;
    const target = meta?.target?.trim() || prev?.target;
    this.setSyncMeta(
      `session_link:${cleanSession}`,
      JSON.stringify({
        boardThreadId: canonical,
        actor: cleanActor,
        ...(kind ? { kind } : {}),
        ...(host ? { host } : {}),
        ...(target ? { target } : {}),
        updatedAt: Date.now(),
      }),
    );
  }

  /**
   * Syncs local session linkage metadata (`session_id`, `session_kind`, `session_host`, `t3_thread`)
   * onto the Board thread's labels so XOR and cloud coordinators (Grok Bot / Devin) know the exact
   * owning local session without guessing. No-op when labels already match (zero idle write churn).
   */
  syncSessionLabelsToThread(
    rawThreadId: string,
    link: { sessionId: string; kind?: string; host?: string; actor?: string },
  ): boolean {
    if (this.stopped || !this.writerLocked) return false;
    const cleanSession = link.sessionId.trim();
    if (!cleanSession) return false;
    const canonical = this.resolveThreadId(rawThreadId);
    const full = this.getThread(canonical);
    if (!full) return false;

    const desired: Record<string, string> = {
      session_id: cleanSession,
    };
    const kind = link.kind?.trim().toLowerCase();
    const host = link.host?.trim();
    if (kind) desired["session_kind"] = kind;
    if (host) desired["session_host"] = host;
    if (kind === "t3") desired["t3_thread"] = cleanSession;
    if (kind === "capy") desired["capy_thread"] = cleanSession;

    const changed: Record<string, string> = {};
    for (const [k, v] of Object.entries(desired)) {
      if (full.thread.labels[k] !== v) {
        changed[k] = v;
      }
    }
    if (Object.keys(changed).length === 0) return false;

    const res = this.updateLabels(canonical, {
      set: changed,
      actor: link.actor?.trim() || "system",
    });
    return res.ok;
  }

  private rememberIdAlias(localId: string, remoteId: string): void {
    if (!localId || !remoteId || localId === remoteId) return;
    this.idAliases.set(localId, remoteId);
    this.setSyncMeta(`alias:${localId}`, remoteId);
    if (this.idAliases.size > 500) {
      const firstKey = this.idAliases.keys().next().value;
      if (firstKey !== undefined) this.idAliases.delete(firstKey);
    }
    for (const entry of this.pendingMsgReconcile.values()) {
      if (entry.threadId === localId) entry.threadId = remoteId;
    }
    // Rewrite any queued outbox entries still pointing at the pre-rekey local thread ID
    if (!this.stopped) {
      try {
        const queued = this.db
          .prepare(`SELECT id, local_thread_id, params_json, fallback_sql_json FROM board_xor_outbox WHERE local_thread_id = ? OR params_json LIKE ? OR fallback_sql_json LIKE ?`)
          .all(localId, `%${localId}%`, `%${localId}%`) as Array<{
            id: number;
            local_thread_id: string;
            params_json: string;
            fallback_sql_json: string;
          }>;
        const upd = this.db.prepare(
          `UPDATE board_xor_outbox SET local_thread_id = ?, params_json = ?, fallback_sql_json = ? WHERE id = ?`,
        );
        for (const r of queued) {
          upd.run(
            r.local_thread_id === localId ? remoteId : r.local_thread_id,
            r.params_json.replaceAll(localId, remoteId),
            r.fallback_sql_json.replaceAll(localId, remoteId),
            r.id,
          );
        }
      } catch {
        // ignore outbox rewrite errors
      }
    }
  }

  private rememberOwnXorCursor(cursor: unknown): void {
    if (typeof cursor !== "number" || !Number.isFinite(cursor) || cursor <= 0) return;
    this.ownXorCursors.add(cursor);
    if (this.ownXorCursors.size > 1000) {
      const first = this.ownXorCursors.values().next().value;
      if (first !== undefined) this.ownXorCursors.delete(first);
    }
  }

  private rekeyLocalThread(localId: string, remoteId: string, localMsgId?: string, remoteMsgId?: string): void {
    if (this.stopped) return;
    let changed = false;
    try {
      this.db.exec("BEGIN");
      if (remoteId && localId !== remoteId) {
        const conflict = this.db.prepare(`SELECT 1 FROM board_threads WHERE id = ?`).get(remoteId);
        if (!conflict) {
          this.db.prepare(`UPDATE board_threads SET id = ? WHERE id = ?`).run(remoteId, localId);
        } else {
          this.db.prepare(`DELETE FROM board_threads WHERE id = ?`).run(localId);
        }
        this.db.prepare(`UPDATE board_messages SET thread_id = ? WHERE thread_id = ?`).run(remoteId, localId);
        this.db.prepare(`UPDATE board_events SET thread_id = ? WHERE thread_id = ?`).run(remoteId, localId);
        this.db.prepare(`UPDATE board_schedules SET thread_id = ? WHERE thread_id = ?`).run(remoteId, localId);
        this.db.prepare(`UPDATE board_delivery_receipts SET thread_id = ? WHERE thread_id = ?`).run(remoteId, localId);
        this.rememberIdAlias(localId, remoteId);
        changed = true;
      }
      if (localMsgId && remoteMsgId && localMsgId !== remoteMsgId) {
        const msgConflict = this.db.prepare(`SELECT 1 FROM board_messages WHERE id = ?`).get(remoteMsgId);
        if (!msgConflict) {
          this.db.prepare(`UPDATE board_messages SET id = ? WHERE id = ?`).run(remoteMsgId, localMsgId);
        } else {
          this.db.prepare(`DELETE FROM board_messages WHERE id = ?`).run(localMsgId);
        }
        this.db.prepare(`UPDATE board_events SET message_id = ? WHERE message_id = ?`).run(remoteMsgId, localMsgId);
        this.db.prepare(`UPDATE board_delivery_receipts SET message_id = ? WHERE message_id = ?`).run(remoteMsgId, localMsgId);
        this.pendingMsgReconcile.delete(localMsgId);
        changed = true;
      }
      this.db.exec("COMMIT");
    } catch {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
    }
    if (changed) {
      if (remoteId && localId !== remoteId) {
        this.reindexThreadFts(remoteId, localId);
      }
      this.onChange?.();
    }
  }

  private rekeyLocalMessage(localMsgId: string, remoteMsgId: string): void {
    if (this.stopped || !localMsgId || !remoteMsgId || localMsgId === remoteMsgId) return;
    try {
      this.db.exec("BEGIN");
      const msgConflict = this.db.prepare(`SELECT 1 FROM board_messages WHERE id = ?`).get(remoteMsgId);
      if (!msgConflict) {
        this.db.prepare(`UPDATE board_messages SET id = ? WHERE id = ?`).run(remoteMsgId, localMsgId);
      } else {
        this.db.prepare(`DELETE FROM board_messages WHERE id = ?`).run(localMsgId);
      }
      this.db.prepare(`UPDATE board_events SET message_id = ? WHERE message_id = ?`).run(remoteMsgId, localMsgId);
      this.db.prepare(`UPDATE board_delivery_receipts SET message_id = ? WHERE message_id = ?`).run(remoteMsgId, localMsgId);
      this.pendingMsgReconcile.delete(localMsgId);
      this.db.exec("COMMIT");
    } catch {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
    }
  }

  private mirrorToXor(statements: Array<{ sql: string; params?: unknown[] }>): void {
    if (!this.isXorConfigured() || statements.length === 0) return;
    this.xorLastActivityMs = Date.now();
    const idempotencyKey = `sql_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    try {
      this.db
        .prepare(
          `INSERT INTO board_xor_outbox (kind, op, local_thread_id, local_msg_id, idempotency_key, claimed_by, lease_until_ms, params_json, fallback_sql_json, attempts, next_retry_at, last_error, created_at)
           VALUES ('sql_batch', '', '', '', ?, '', 0, '{}', ?, 0, 0, '', ?)`,
        )
        .run(idempotencyKey, JSON.stringify(statements), Date.now());
    } catch {
      // ignore outbox enqueue failure
    }
    if (this.backendActive === "xor" && this.writerLocked) {
      void this.enqueueDrainXorOutbox();
    }
  }

  private mirrorBoardOpToXor(
    op: string,
    buildParams: () => Record<string, unknown>,
    fallbackStatements: () => Array<{ sql: string; params?: unknown[] }>,
    onSuccess?: (res: XorBoardOpResult) => void,
    meta?: { localThreadId?: string; localMsgId?: string; idempotencyKey?: string },
  ): void {
    if (!this.isXorConfigured()) return;
    this.xorLastActivityMs = Date.now();
    const kind = this.xorTransport?.boardOp ? "board_op" : "sql_batch";
    const params = kind === "board_op" ? buildParams() : {};
    const fallbackSql = fallbackStatements();
    const localThreadId =
      meta?.localThreadId ||
      (typeof params["thread_id"] === "string" ? params["thread_id"] : "");
    const localMsgId = meta?.localMsgId || "";
    const idempotencyKey = meta?.idempotencyKey || localMsgId || `op_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    try {
      const info = this.db
        .prepare(
          `INSERT INTO board_xor_outbox (kind, op, local_thread_id, local_msg_id, idempotency_key, claimed_by, lease_until_ms, params_json, fallback_sql_json, attempts, next_retry_at, last_error, created_at)
           VALUES (?, ?, ?, ?, ?, '', 0, ?, ?, 0, 0, '', ?)`,
        )
        .run(
          kind,
          op,
          localThreadId,
          localMsgId,
          idempotencyKey,
          JSON.stringify(params),
          JSON.stringify(fallbackSql),
          Date.now(),
        );
      const rowId = Number(info.lastInsertRowid);
      if (onSuccess && rowId > 0) {
        this.outboxCallbacks.set(rowId, onSuccess);
      }
    } catch {
      // ignore outbox enqueue failure
    }
    if (this.backendActive === "xor" && this.writerLocked) {
      void this.enqueueDrainXorOutbox();
    }
  }

  private isTransientXorError(code?: string, err?: string): boolean {
    if (code === "unknown_action" || code === "not_found") return false;
    if (
      code &&
      /^(already_claimed|not_claimed|invalid_state|invalid_inputs|label_mismatch|validation_error|forbidden|unauthorized)$/i.test(
        code,
      )
    ) {
      return false;
    }
    if (!code) return true;
    return /fetch failed|timeout|abort|network|econn|enotfound|http 5\d\d|http 429|rate.?limit|unavailable|temporar/i.test(
      err || "",
    );
  }

  private enqueueDrainXorOutbox(forceDue = false): Promise<void> {
    if (!this.isXorConfigured() || this.backendActive !== "xor" || !this.xorTransport || !this.writerLocked) {
      return Promise.resolve();
    }
    this.xorWriteQueue = this.xorWriteQueue
      .then(() => this.drainXorOutboxInternal(forceDue))
      .catch((err) => {
        this.xorError = err instanceof Error ? err.message : String(err);
      });
    return this.xorWriteQueue;
  }

  /**
   * Atomically claims the next eligible outbox row inside a SQLite `BEGIN IMMEDIATE` transaction
   * with a time-bounded lease so concurrent processes can never dispatch the same row in parallel.
   */
  private claimNextOutboxRow(
    forceDue: boolean,
  ): { row: Record<string, unknown>; recoveredLease: boolean } | null {
    if (this.stopped) return null;
    const now = Date.now();
    const leaseUntil = now + this.outboxLeaseMs;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const row = this.db
        .prepare(
          forceDue
            ? `SELECT * FROM board_xor_outbox
               WHERE (claimed_by = '' OR claimed_by = ? OR lease_until_ms <= ?)
               ORDER BY id ASC LIMIT 1`
            : `SELECT * FROM board_xor_outbox
               WHERE next_retry_at <= ?
                 AND (claimed_by = '' OR claimed_by = ? OR lease_until_ms <= ?)
               ORDER BY id ASC LIMIT 1`,
        )
        .get(...(forceDue ? [this.instanceId, now] : [now, this.instanceId, now])) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      const prevClaimedBy = String(row["claimed_by"] ?? "");
      const prevLeaseUntil = Number(row["lease_until_ms"] ?? 0);
      const recoveredLease = Boolean(prevClaimedBy && prevClaimedBy !== this.instanceId && prevLeaseUntil <= now);
      this.db
        .prepare(`UPDATE board_xor_outbox SET claimed_by = ?, lease_until_ms = ? WHERE id = ?`)
        .run(this.instanceId, leaseUntil, Number(row["id"]));
      this.db.exec("COMMIT");
      return { row, recoveredLease };
    } catch {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      return null;
    }
  }

  /**
   * Client-side idempotency guard for retried or lease-recovered outbox sends:
   * checks whether XOR already committed this exact message/thread (by `clientMessageId` in `data_json`
   * or matching settle summary) before re-sending, preventing duplicate rows on retry/timeout.
   */
  private async findAlreadyCommittedXorWrite(
    op: string,
    params: Record<string, unknown>,
    idempotencyKey: string,
    createdAt: number,
  ): Promise<{ remoteThreadId?: string; remoteMsgId?: string } | null> {
    if (!this.xorTransport || this.stopped) return null;
    const project = this.config.xorProject;
    const dbName = this.config.xorDb;
    try {
      if (op === "board_post" && idempotencyKey) {
        const res = await this.xorTransport.sqlRead(
          project,
          dbName,
          `SELECT id, thread_id FROM board_messages
           WHERE json_extract(data_json, '$.clientMessageId') = ?
           ORDER BY created_at ASC LIMIT 1`,
          [idempotencyKey],
        );
        const hit = res.ok ? res.rows[0] : undefined;
        if (hit && typeof hit["thread_id"] === "string" && typeof hit["id"] === "string") {
          return { remoteThreadId: hit["thread_id"], remoteMsgId: hit["id"] };
        }
      } else if (op === "board_reply") {
        const threadId = typeof params["thread_id"] === "string" ? params["thread_id"] : "";
        if (threadId && idempotencyKey) {
          const res = await this.xorTransport.sqlRead(
            project,
            dbName,
            `SELECT id FROM board_messages
             WHERE thread_id = ? AND json_extract(data_json, '$.clientMessageId') = ?
             ORDER BY created_at ASC LIMIT 1`,
            [threadId, idempotencyKey],
          );
          const hit = res.ok ? res.rows[0] : undefined;
          if (hit && typeof hit["id"] === "string") {
            return { remoteThreadId: threadId, remoteMsgId: hit["id"] };
          }
        }
      } else if (op === "board_settle") {
        const threadId = typeof params["thread_id"] === "string" ? params["thread_id"] : "";
        const actor = typeof params["actor"] === "string" ? params["actor"] : "";
        const body = typeof params["body"] === "string" ? params["body"] : typeof params["summary"] === "string" ? params["summary"] : "";
        if (threadId && actor && body) {
          const res = await this.xorTransport.sqlRead(
            project,
            dbName,
            `SELECT id FROM board_messages
             WHERE thread_id = ? AND author = ? AND body = ? AND created_at >= ?
             ORDER BY created_at DESC LIMIT 1`,
            [threadId, actor, body, Math.max(0, createdAt - 5_000)],
          );
          const hit = res.ok ? res.rows[0] : undefined;
          if (hit && typeof hit["id"] === "string") {
            return { remoteThreadId: threadId, remoteMsgId: hit["id"] };
          }
        }
      }
    } catch {
      // fall through to normal dispatch if pre-flight lookup fails
    }
    return null;
  }

  private async drainXorOutboxInternal(forceDue = false): Promise<void> {
    if (this.stopped || this.backendActive !== "xor" || !this.xorTransport || !this.writerLocked) return;
    const transport = this.xorTransport;
    const project = this.config.xorProject;
    const dbName = this.config.xorDb;

    for (let step = 0; step < 200; step++) {
      if (this.stopped) return;
      const claimed = this.claimNextOutboxRow(forceDue);
      if (!claimed) return;
      const { row, recoveredLease } = claimed;

      const rowId = Number(row["id"]);
      const kind = String(row["kind"]);
      const op = String(row["op"] ?? "");
      const localThreadId = String(row["local_thread_id"] ?? "");
      const localMsgId = String(row["local_msg_id"] ?? "");
      const idempotencyKey = String(row["idempotency_key"] ?? "") || localMsgId;
      const attempts = Number(row["attempts"] ?? 0);
      const rowCreatedAt = Number(row["created_at"] ?? 0);
      const params = safeJsonParse<Record<string, unknown>>(row["params_json"], {});
      const fallbackSql = safeJsonParse<Array<{ sql: string; params?: unknown[] }>>(row["fallback_sql_json"], []);

      // Re-resolve any thread_id / depends_on aliases just before dispatch
      if (typeof params["thread_id"] === "string" && params["thread_id"]) {
        params["thread_id"] = this.resolveThreadId(params["thread_id"]);
      }
      if (Array.isArray(params["depends_on"])) {
        params["depends_on"] = params["depends_on"].map((d) => this.resolveThreadId(String(d)));
      }

      const completeRow = () => {
        this.outboxCallbacks.delete(rowId);
        if (!this.stopped) {
          this.db
            .prepare(`DELETE FROM board_xor_outbox WHERE id = ? AND claimed_by = ?`)
            .run(rowId, this.instanceId);
        }
        this.xorSyncedAt = Date.now();
        this.xorError = undefined;
      };

      const failRow = (errText: string, code?: string) => {
        if (this.isTransientXorError(code, errText)) {
          const nextAttempts = attempts + 1;
          const backoffMs = Math.min(60_000, 2_000 * Math.pow(2, Math.min(nextAttempts - 1, 5)));
          if (!this.stopped) {
            this.db
              .prepare(
                `UPDATE board_xor_outbox
                 SET attempts = ?, next_retry_at = ?, last_error = ?, claimed_by = '', lease_until_ms = 0
                 WHERE id = ? AND claimed_by = ?`,
              )
              .run(nextAttempts, Date.now() + backoffMs, errText.slice(0, 400), rowId, this.instanceId);
          }
          this.xorError = errText;
          return "stop" as const;
        }
        // Non-retriable conflict (e.g. stale offline claim rejected by remote): drop so later queued ops aren't blocked.
        this.outboxCallbacks.delete(rowId);
        if (!this.stopped) {
          this.db
            .prepare(`DELETE FROM board_xor_outbox WHERE id = ? AND claimed_by = ?`)
            .run(rowId, this.instanceId);
        }
        this.xorError = errText;
        return "continue" as const;
      };

      try {
        if (kind === "board_op" && transport.boardOp) {
          // On retry or recovered lease, verify XOR did not already commit this clientMessageId before re-sending!
          if (attempts > 0 || recoveredLease) {
            const existing = await this.findAlreadyCommittedXorWrite(op, params, idempotencyKey, rowCreatedAt);
            if (existing) {
              if (op === "board_post" && localThreadId && existing.remoteThreadId) {
                this.rekeyLocalThread(localThreadId, existing.remoteThreadId, localMsgId || undefined, existing.remoteMsgId);
              } else if (localMsgId && existing.remoteMsgId) {
                this.rekeyLocalMessage(localMsgId, existing.remoteMsgId);
              }
              completeRow();
              continue;
            }
          }

          const res = await transport.boardOp(project, dbName, op, params);
          if (res.ok) {
            this.rememberOwnXorCursor(res.fields?.["cursor"]);
            const threadRec = res.data?.["thread"] as Record<string, unknown> | undefined;
            const msgRec = res.data?.["message"] as Record<string, unknown> | undefined;
            const remoteThreadId =
              typeof res.fields?.["thread_id"] === "string"
                ? res.fields["thread_id"]
                : typeof threadRec?.["id"] === "string"
                  ? threadRec["id"]
                  : undefined;
            const remoteMsgId =
              typeof res.fields?.["message_id"] === "string"
                ? res.fields["message_id"]
                : typeof msgRec?.["id"] === "string"
                  ? msgRec["id"]
                  : undefined;

            const cb = this.outboxCallbacks.get(rowId);
            if (cb) {
              cb(res);
            } else if (op === "board_post" && localThreadId && remoteThreadId) {
              this.rekeyLocalThread(localThreadId, remoteThreadId, localMsgId || undefined, remoteMsgId);
            } else if ((op === "board_reply" || op === "board_settle" || op === "board_approve") && localMsgId && remoteMsgId) {
              this.rekeyLocalMessage(localMsgId, remoteMsgId);
            }
            completeRow();
            continue;
          }

          if ((res.code === "unknown_action" || res.code === "not_found") && fallbackSql.length > 0) {
            const fb = await transport.sqlWriteBatch(project, dbName, fallbackSql);
            if (fb.ok) {
              completeRow();
              continue;
            }
            if (failRow(fb.error || res.error || `XOR ${op} fallback failed`) === "stop") return;
            continue;
          }

          if (failRow(res.error || `XOR ${op} failed`, res.code) === "stop") return;
          continue;
        }

        // sql_batch path
        if (fallbackSql.length === 0) {
          completeRow();
          continue;
        }
        const fb = await transport.sqlWriteBatch(project, dbName, fallbackSql);
        if (fb.ok) {
          completeRow();
          continue;
        }
        if (failRow(fb.error || "XOR mirror failed") === "stop") return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (failRow(msg) === "stop") return;
      }
    }
  }

  /** Wait for any pending XOR background mirror writes (useful in tests & graceful shutdown). */
  async flushXor(): Promise<void> {
    if (this.backendActive === "xor") {
      await this.enqueueDrainXorOutbox(true);
    }
    await this.xorWriteQueue;
  }

  /** Pull remote rows created by cloud/mobile agents in XOR SQLite and merge into local hot cache. */
  async syncFromXor(): Promise<{ merged: number; error?: string }> {
    if (!this.isXorConfigured() || !this.xorTransport) return { merged: 0 };
    if (this.backendActive !== "xor") {
      const ok = await this.initXorBackend();
      if (!ok) return { merged: 0, error: this.xorError };
      // initXorBackend already drained outbox and pulled remote events
      return { merged: 0 };
    }
    await this.enqueueDrainXorOutbox();
    return this.pullRemoteXorEvents();
  }

  private async pullRemoteXorEvents(): Promise<{ merged: number; error?: string }> {
    if (this.stopped || this.backendActive !== "xor" || !this.xorTransport) return { merged: 0 };
    const isInitialCatchup = this.xorLastCursor === 0;
    let totalMerged = 0;
    const allNewLocalEvents: BoardEvent[] = [];
    const allTouchedThreadIds = new Set<string>();

    // Paginate through all remote events (>200) so large backlogs or restarts never stall!
    for (let page = 0; page < 25; page++) {
      if (this.stopped) break;
      const evRes = await this.xorTransport.sqlRead(
        this.config.xorProject,
        this.config.xorDb,
        `SELECT cursor, type, channel, thread_id, message_id, actor, payload_json, created_at
         FROM board_events WHERE cursor > ? ORDER BY cursor ASC LIMIT 200`,
        [this.xorLastCursor],
      );
      if (!evRes.ok) {
        this.xorError = evRes.error;
        return { merged: totalMerged, error: evRes.error };
      }
      this.xorSyncedAt = Date.now();
      if (this.getPendingOutboxCount() === 0) this.xorError = undefined;
      if (evRes.rows.length === 0) break;

      const threadIds = new Set<string>();
      const channelNames = new Set<string>();
      const deletedThreadIds = new Set<string>();
      const deletedChannels = new Set<string>();
      let maxCursor = this.xorLastCursor;
      for (const r of evRes.rows) {
        const c = Number(r["cursor"] ?? 0);
        if (c > maxCursor) maxCursor = c;
        const evType = String(r["type"] ?? "");
        const tid = typeof r["thread_id"] === "string" ? r["thread_id"] : "";
        const ch = typeof r["channel"] === "string" ? r["channel"] : "";
        if (evType === "thread.deleted" && tid) {
          deletedThreadIds.add(tid);
          threadIds.delete(tid);
          allTouchedThreadIds.delete(tid);
          continue;
        }
        if (evType === "channel.deleted" && ch) {
          deletedChannels.add(ch);
          channelNames.delete(ch);
          continue;
        }
        if (tid) {
          deletedThreadIds.delete(tid);
          threadIds.add(tid);
          allTouchedThreadIds.add(tid);
        }
        if (ch) {
          deletedChannels.delete(ch);
          channelNames.add(ch);
        }
      }

      if (channelNames.size > 0) {
        const names = [...channelNames];
        const placeholders = names.map(() => "?").join(",");
        const chRes = await this.xorTransport.sqlRead(
          this.config.xorProject,
          this.config.xorDb,
          `SELECT name, description, mode, auto_dispatch, created_at FROM board_channels WHERE name IN (${placeholders})`,
          names,
        );
        if (chRes.ok) {
          const upCh = this.db.prepare(
            `INSERT INTO board_channels (name, description, mode, auto_dispatch, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET description=excluded.description, mode=excluded.mode, auto_dispatch=excluded.auto_dispatch`,
          );
          for (const ch of chRes.rows) {
            upCh.run(
              String(ch["name"]),
              String(ch["description"] ?? ""),
              String(ch["mode"] ?? "queue"),
              Number(ch["auto_dispatch"] ?? 0),
              Number(ch["created_at"] ?? Date.now()),
            );
          }
        }
      }

      if (threadIds.size > 0) {
        const ids = [...threadIds];
        const placeholders = ids.map(() => "?").join(",");
        const thRes = await this.xorTransport.sqlRead(
          this.config.xorProject,
          this.config.xorDb,
          `SELECT * FROM board_threads WHERE id IN (${placeholders})`,
          ids,
        );

        if (thRes.ok) {
          const upTh = this.db.prepare(
            `INSERT INTO board_threads
             (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               channel=excluded.channel, title=excluded.title, kind=excluded.kind,
               status=CASE WHEN board_threads.status = 'verifying' AND excluded.status = 'claimed' THEN 'verifying' ELSE excluded.status END,
               assignee=excluded.assignee,
               claimed_by=CASE WHEN board_threads.status = 'verifying' AND excluded.status = 'claimed' THEN '' ELSE excluded.claimed_by END,
               claim_epoch=CASE WHEN board_threads.claimed_by != excluded.claimed_by OR board_threads.status != excluded.status THEN board_threads.claim_epoch + 1 ELSE board_threads.claim_epoch END,
               lease_until_ms=CASE WHEN board_threads.status = 'verifying' AND excluded.status = 'claimed' THEN NULL ELSE excluded.lease_until_ms END,
               priority=excluded.priority, labels_json=excluded.labels_json, depends_on_json=excluded.depends_on_json,
               external_ref=excluded.external_ref, result_summary=excluded.result_summary, updated_at=excluded.updated_at
             WHERE excluded.updated_at >= board_threads.updated_at`,
          );
          for (const t of thRes.rows) {
            upTh.run(
              String(t["id"]),
              String(t["channel"]),
              String(t["title"]),
              String(t["kind"] ?? "discussion"),
              String(t["status"] ?? "open"),
              String(t["author"] ?? "remote"),
              String(t["assignee"] ?? ""),
              String(t["claimed_by"] ?? ""),
              t["lease_until_ms"] === null || t["lease_until_ms"] === undefined ? null : Number(t["lease_until_ms"]),
              Number(t["priority"] ?? 50),
              String(t["labels_json"] ?? "{}"),
              String(t["depends_on_json"] ?? "[]"),
              String(t["external_ref"] ?? ""),
              String(t["result_summary"] ?? ""),
              Number(t["created_at"] ?? Date.now()),
              Number(t["updated_at"] ?? Date.now()),
            );
            totalMerged++;
          }
        }

        // Fetch messages in small thread chunks (5 at a time) so XOR's 500-row sql_read cap never truncates messages!
        const hasMsg = this.db.prepare(`SELECT 1 FROM board_messages WHERE id = ? LIMIT 1`);
        const findLocalDup = this.db.prepare(
          `SELECT id FROM board_messages
           WHERE thread_id = ? AND author = ? AND body = ?
             AND ABS(created_at - ?) <= 120000
             AND LENGTH(id) = 14 AND id LIKE 'msg_%'
           LIMIT 1`,
        );
        const upMsg = this.db.prepare(
          `INSERT OR IGNORE INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 0; i < ids.length; i += 5) {
          const chunk = ids.slice(i, i + 5);
          const chunkPh = chunk.map(() => "?").join(",");
          const msgRes = await this.xorTransport.sqlRead(
            this.config.xorProject,
            this.config.xorDb,
            `SELECT * FROM board_messages WHERE thread_id IN (${chunkPh}) ORDER BY created_at ASC`,
            chunk,
          );
          if (!msgRes.ok) continue;
          for (const m of msgRes.rows) {
            const remoteId = String(m["id"]);
            const remoteThreadId = String(m["thread_id"]);
            const remoteAuthor = String(m["author"] ?? "remote");
            const remoteBody = String(m["body"] ?? "");
            const remoteDataJson = String(m["data_json"] ?? "{}");
            const remoteCreatedAt = Number(m["created_at"] ?? Date.now());
            if (hasMsg.get(remoteId)) continue;

            // 1. Deterministic clientMessageId match for Hub-originated pre-rekey 10-char temp IDs
            const remoteData = safeJsonParse<Record<string, unknown>>(remoteDataJson, {});
            const clientMsgId = typeof remoteData["clientMessageId"] === "string" ? remoteData["clientMessageId"] : "";
            if (clientMsgId && isLocalTempMessageId(clientMsgId) && hasMsg.get(clientMsgId)) {
              this.rekeyLocalMessage(clientMsgId, remoteId);
              continue;
            }

            // 2. In-memory pending rekey map (pre-rekey local temp IDs only)
            if (this.pendingMsgReconcile.size > 0) {
              let matchedLocalId: string | undefined;
              for (const [localMsgId, pending] of this.pendingMsgReconcile.entries()) {
                if (
                  isLocalTempMessageId(localMsgId) &&
                  this.resolveThreadId(pending.threadId) === remoteThreadId &&
                  pending.author === remoteAuthor &&
                  pending.body === remoteBody
                ) {
                  matchedLocalId = localMsgId;
                  break;
                }
              }
              if (matchedLocalId) {
                this.rekeyLocalMessage(matchedLocalId, remoteId);
                continue;
              }
            }

            // 3. Restart-safe content+timestamp dedupe STRICTLY for un-rekeyed local temp msg_ rows (10-char hex).
            // Canonical 16-char XOR message IDs are NEVER overwritten or rekeyed by content matching!
            const dup = findLocalDup.get(remoteThreadId, remoteAuthor, remoteBody, remoteCreatedAt) as
              | { id?: string }
              | undefined;
            if (dup?.id && dup.id !== remoteId && isLocalTempMessageId(dup.id)) {
              this.rekeyLocalMessage(dup.id, remoteId);
              continue;
            }

            upMsg.run(
              remoteId,
              remoteThreadId,
              remoteAuthor,
              remoteBody,
              remoteDataJson,
              Number(m["no_sync"] ?? 0),
              remoteCreatedAt,
            );
          }
        }
      }

      if (deletedThreadIds.size > 0 || deletedChannels.size > 0) {
        totalMerged += this.applyRemoteDeletes(deletedThreadIds, deletedChannels);
      }

      // Record any remote events we haven't already stored locally
      const checkEvExact = this.db.prepare(
        `SELECT 1 FROM board_events WHERE type = ? AND thread_id = ? AND message_id = ? AND created_at = ? LIMIT 1`,
      );
      const checkEvByMsg = this.db.prepare(
        `SELECT 1 FROM board_events WHERE type = ? AND thread_id = ? AND message_id = ? LIMIT 1`,
      );
      const insEv = this.db.prepare(
        `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of evRes.rows) {
        const remoteCursor = Number(r["cursor"] ?? 0);
        if (this.ownXorCursors.delete(remoteCursor)) continue;
        const type = String(r["type"]);
        const channel = String(r["channel"]);
        const threadId = String(r["thread_id"] ?? "");
        const messageId = String(r["message_id"] ?? "");
        const actor = String(r["actor"] ?? "remote");
        const payloadJson = String(r["payload_json"] ?? "{}");
        const createdAt = Number(r["created_at"] ?? Date.now());
        const alreadyStored = messageId
          ? Boolean(checkEvByMsg.get(type, threadId, messageId))
          : Boolean(checkEvExact.get(type, threadId, messageId, createdAt));
        if (!alreadyStored) {
          const info = insEv.run(type, channel, threadId, messageId, actor, payloadJson, createdAt);
          allNewLocalEvents.push({
            cursor: Number(info.lastInsertRowid),
            type,
            channel,
            threadId,
            messageId,
            actor,
            payload: safeJsonParse(payloadJson, {}),
            createdAt,
          });
        }
      }

      this.xorLastCursor = maxCursor;
      this.setSyncMeta("xor_last_cursor", String(maxCursor));
      if (evRes.rows.length < 200) break;
    }

    for (const tid of allTouchedThreadIds) {
      this.reindexThreadFts(tid);
    }
    if (totalMerged > 0 || allNewLocalEvents.length > 0) {
      this.xorLastActivityMs = Date.now();
      if (isInitialCatchup || allNewLocalEvents.length === 0) {
        this.onChange?.();
      } else {
        for (const ev of allNewLocalEvents) {
          this.onChange?.(ev);
        }
      }
    }
    return { merged: totalMerged };
  }

  /**
   * Periodic & startup additive-only full message-ID reconcile against XOR.
   * Paginates all existing XOR thread IDs and message IDs, inserts any missing rows via `INSERT OR IGNORE`
   * without touching `board_xor_outbox`, deleting anything, or firing duplicate watcher events.
   */
  async reconcileWithXor(): Promise<BoardReconcileResult> {
    if (this.reconcileInFlight) return this.reconcileInFlight;
    const run = this.reconcileWithXorInternal().finally(() => {
      this.reconcileInFlight = null;
    });
    this.reconcileInFlight = run;
    return run;
  }

  private async reconcileWithXorInternal(): Promise<BoardReconcileResult> {
    const localCounts = this.getLocalCounts();
    if (this.stopped || this.backendActive !== "xor" || !this.xorTransport || !this.writerLocked) {
      return {
        ok: false,
        repairedThreads: 0,
        repairedMessages: 0,
        diffCount: this.reconcileDiffCount ?? 0,
        remoteThreadCount: 0,
        remoteMessageCount: 0,
        localThreadCount: localCounts.threads,
        localMessageCount: localCounts.messages,
        error: "XOR backend not active",
      };
    }

    try {
      // 1. Paginate all existing remote thread IDs + updated_at
      const remoteThreads = new Map<string, number>();
      for (let offset = 0; offset < 50_000; offset += 500) {
        if (this.stopped) break;
        const res = await this.xorTransport.sqlRead(
          this.config.xorProject,
          this.config.xorDb,
          `SELECT id, updated_at FROM board_threads ORDER BY id ASC LIMIT 500 OFFSET ?`,
          [offset],
        );
        if (!res.ok) {
          this.reconcileError = res.error || "reconcile thread list failed";
          this.reconcileAt = Date.now();
          return {
            ok: false,
            repairedThreads: 0,
            repairedMessages: 0,
            diffCount: this.reconcileDiffCount ?? 0,
            remoteThreadCount: remoteThreads.size,
            remoteMessageCount: 0,
            localThreadCount: localCounts.threads,
            localMessageCount: localCounts.messages,
            error: this.reconcileError,
          };
        }
        for (const r of res.rows) {
          const tid = String(r["id"] ?? "");
          if (tid) remoteThreads.set(tid, Number(r["updated_at"] ?? 0));
        }
        if (res.rows.length < 500) break;
      }

      // 2. Paginate all remote message IDs belonging to existing remote threads (skips deleted-thread orphans)
      const remoteMsgIds = new Map<string, string>();
      for (let offset = 0; offset < 200_000; offset += 500) {
        if (this.stopped) break;
        const res = await this.xorTransport.sqlRead(
          this.config.xorProject,
          this.config.xorDb,
          `SELECT id, thread_id FROM board_messages ORDER BY created_at ASC, id ASC LIMIT 500 OFFSET ?`,
          [offset],
        );
        if (!res.ok) {
          this.reconcileError = res.error || "reconcile message list failed";
          this.reconcileAt = Date.now();
          return {
            ok: false,
            repairedThreads: 0,
            repairedMessages: 0,
            diffCount: this.reconcileDiffCount ?? 0,
            remoteThreadCount: remoteThreads.size,
            remoteMessageCount: remoteMsgIds.size,
            localThreadCount: localCounts.threads,
            localMessageCount: localCounts.messages,
            error: this.reconcileError,
          };
        }
        for (const r of res.rows) {
          const mid = String(r["id"] ?? "");
          const tid = String(r["thread_id"] ?? "");
          if (mid && tid && remoteThreads.has(tid)) {
            remoteMsgIds.set(mid, tid);
          }
        }
        if (res.rows.length < 500) break;
      }

      if (this.stopped) {
        return {
          ok: false,
          repairedThreads: 0,
          repairedMessages: 0,
          diffCount: 0,
          remoteThreadCount: remoteThreads.size,
          remoteMessageCount: remoteMsgIds.size,
          localThreadCount: localCounts.threads,
          localMessageCount: localCounts.messages,
          error: "stopped",
        };
      }

      // 3. Diff threads (additive upsert of missing or newer remote threads)
      const localThreadMap = new Map<string, number>();
      for (const r of this.db.prepare(`SELECT id, updated_at FROM board_threads`).all() as Array<{
        id: string;
        updated_at: number;
      }>) {
        localThreadMap.set(String(r.id), Number(r.updated_at ?? 0));
      }
      const missingOrNewerThreadIds: string[] = [];
      for (const [tid, remoteUpdatedAt] of remoteThreads.entries()) {
        const localUpdatedAt = localThreadMap.get(tid);
        if (localUpdatedAt === undefined || remoteUpdatedAt > localUpdatedAt) {
          missingOrNewerThreadIds.push(tid);
        }
      }

      const touchedThreads = new Set<string>();
      let repairedThreads = 0;
      if (missingOrNewerThreadIds.length > 0) {
        const upTh = this.db.prepare(
          `INSERT INTO board_threads
           (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             channel=excluded.channel, title=excluded.title, kind=excluded.kind, status=excluded.status,
             assignee=excluded.assignee, claimed_by=excluded.claimed_by, lease_until_ms=excluded.lease_until_ms,
             priority=excluded.priority, labels_json=excluded.labels_json, depends_on_json=excluded.depends_on_json,
             external_ref=excluded.external_ref, result_summary=excluded.result_summary, updated_at=excluded.updated_at
           WHERE excluded.updated_at >= board_threads.updated_at`,
        );
        for (let i = 0; i < missingOrNewerThreadIds.length; i += 40) {
          const chunk = missingOrNewerThreadIds.slice(i, i + 40);
          const ph = chunk.map(() => "?").join(",");
          const res = await this.xorTransport.sqlRead(
            this.config.xorProject,
            this.config.xorDb,
            `SELECT * FROM board_threads WHERE id IN (${ph})`,
            chunk,
          );
          if (!res.ok) continue;
          for (const t of res.rows) {
            const tid = String(t["id"]);
            const wasMissing = !localThreadMap.has(tid);
            upTh.run(
              tid,
              String(t["channel"]),
              String(t["title"]),
              String(t["kind"] ?? "discussion"),
              String(t["status"] ?? "open"),
              String(t["author"] ?? "remote"),
              String(t["assignee"] ?? ""),
              String(t["claimed_by"] ?? ""),
              t["lease_until_ms"] === null || t["lease_until_ms"] === undefined ? null : Number(t["lease_until_ms"]),
              Number(t["priority"] ?? 50),
              String(t["labels_json"] ?? "{}"),
              String(t["depends_on_json"] ?? "[]"),
              String(t["external_ref"] ?? ""),
              String(t["result_summary"] ?? ""),
              Number(t["created_at"] ?? Date.now()),
              Number(t["updated_at"] ?? Date.now()),
            );
            if (wasMissing) repairedThreads++;
            touchedThreads.add(tid);
          }
        }
      }

      // 4. Diff messages (strict additive INSERT OR IGNORE by exact ID — never overwrites canonical IDs)
      const localMsgSet = new Set<string>(
        (this.db.prepare(`SELECT id FROM board_messages`).all() as Array<{ id: string }>).map((r) => String(r.id)),
      );
      const missingMsgIds: string[] = [];
      for (const mid of remoteMsgIds.keys()) {
        if (!localMsgSet.has(mid)) missingMsgIds.push(mid);
      }

      let repairedMessages = 0;
      if (missingMsgIds.length > 0) {
        const insMsg = this.db.prepare(
          `INSERT OR IGNORE INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (let i = 0; i < missingMsgIds.length; i += 40) {
          const chunk = missingMsgIds.slice(i, i + 40);
          const ph = chunk.map(() => "?").join(",");
          const res = await this.xorTransport.sqlRead(
            this.config.xorProject,
            this.config.xorDb,
            `SELECT * FROM board_messages WHERE id IN (${ph}) ORDER BY created_at ASC`,
            chunk,
          );
          if (!res.ok) continue;
          for (const m of res.rows) {
            const mid = String(m["id"]);
            const tid = String(m["thread_id"]);
            const info = insMsg.run(
              mid,
              tid,
              String(m["author"] ?? "remote"),
              String(m["body"] ?? ""),
              String(m["data_json"] ?? "{}"),
              Number(m["no_sync"] ?? 0),
              Number(m["created_at"] ?? Date.now()),
            );
            if (Number(info.changes) > 0) {
              repairedMessages++;
              localMsgSet.add(mid);
              touchedThreads.add(tid);
            }
          }
        }
      }

      for (const tid of touchedThreads) {
        this.reindexThreadFts(tid);
      }

      // 5. Compute exact remaining ID diff after additive repair (excluding unsent local temp msg_ rows)
      let remainingDiff = 0;
      for (const mid of remoteMsgIds.keys()) {
        if (!localMsgSet.has(mid)) remainingDiff++;
      }
      for (const mid of localMsgSet) {
        if (!isLocalTempMessageId(mid) && !remoteMsgIds.has(mid)) remainingDiff++;
      }

      const afterCounts = this.getLocalCounts();
      this.reconcileAt = Date.now();
      this.reconcileDiffCount = remainingDiff;
      this.reconcileRepaired = repairedThreads + repairedMessages;
      this.reconcileError = undefined;
      if (repairedThreads > 0 || repairedMessages > 0) {
        this.onChange?.();
      }
      return {
        ok: true,
        repairedThreads,
        repairedMessages,
        diffCount: remainingDiff,
        remoteThreadCount: remoteThreads.size,
        remoteMessageCount: remoteMsgIds.size,
        localThreadCount: afterCounts.threads,
        localMessageCount: afterCounts.messages,
      };
    } catch (err) {
      this.reconcileAt = Date.now();
      this.reconcileError = err instanceof Error ? err.message : String(err);
      const afterCounts = this.getLocalCounts();
      return {
        ok: false,
        repairedThreads: 0,
        repairedMessages: 0,
        diffCount: this.reconcileDiffCount ?? 0,
        remoteThreadCount: 0,
        remoteMessageCount: 0,
        localThreadCount: afterCounts.threads,
        localMessageCount: afterCounts.messages,
        error: this.reconcileError,
      };
    }
  }

  private appendEvent(
    type: string,
    channel: string,
    threadId: string,
    messageId: string,
    actor: string,
    payload: Record<string, unknown> = {},
    createdAt = Date.now(),
  ): { event: BoardEvent; sqlStmt: { sql: string; params: unknown[] } } {
    const payloadJson = JSON.stringify(payload);
    const info = this.db
      .prepare(
        `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(type, channel, threadId, messageId, actor, payloadJson, createdAt);
    const event: BoardEvent = {
      cursor: Number(info.lastInsertRowid),
      type,
      channel,
      threadId,
      messageId,
      actor,
      payload,
      createdAt,
    };
    if (threadId) {
      this.reindexThreadFts(threadId);
    }
    return {
      event,
      sqlStmt: {
        sql: `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: [type, channel, threadId, messageId, actor, payloadJson, createdAt],
      },
    };
  }

  ensureChannel(
    rawName: string,
    opts: { description?: string; mode?: BoardChannelMode; autoDispatch?: boolean; actor?: string } = {},
  ): BoardChannel {
    const name = cleanChannelName(rawName);
    const existing = this.db
      .prepare(`SELECT name, description, mode, auto_dispatch, created_at FROM board_channels WHERE name = ?`)
      .get(name) as Record<string, unknown> | undefined;
    if (existing) {
      if (opts.description !== undefined || opts.mode !== undefined || opts.autoDispatch !== undefined) {
        const desc = opts.description ?? String(existing["description"] ?? "");
        const mode = opts.mode ?? (String(existing["mode"] ?? "queue") as BoardChannelMode);
        const auto = opts.autoDispatch ?? Boolean(existing["auto_dispatch"]);
        this.db
          .prepare(`UPDATE board_channels SET description = ?, mode = ?, auto_dispatch = ? WHERE name = ?`)
          .run(desc, mode, auto ? 1 : 0, name);
        this.mirrorToXor([
          {
            sql: `UPDATE board_channels SET description = ?, mode = ?, auto_dispatch = ? WHERE name = ?`,
            params: [desc, mode, auto ? 1 : 0, name],
          },
        ]);
        return { name, description: desc, mode, autoDispatch: auto, createdAt: Number(existing["created_at"]) };
      }
      return {
        name,
        description: String(existing["description"] ?? ""),
        mode: String(existing["mode"] ?? "queue") as BoardChannelMode,
        autoDispatch: Boolean(existing["auto_dispatch"]),
        createdAt: Number(existing["created_at"]),
      };
    }

    const now = Date.now();
    const desc = opts.description ?? "";
    const mode: BoardChannelMode = opts.mode ?? (name === "lounge" || name === "ideas" ? "lounge" : "queue");
    const auto = Boolean(opts.autoDispatch);
    this.db
      .prepare(
        `INSERT INTO board_channels (name, description, mode, auto_dispatch, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(name, desc, mode, auto ? 1 : 0, now);
    const ev = this.appendEvent("channel.created", name, "", "", opts.actor || "system", { mode }, now);
    this.mirrorBoardOpToXor(
      "board_channel_create",
      () => ({
        name,
        description: desc,
        mode,
        auto_dispatch: auto,
        actor: opts.actor || "system",
      }),
      () => [
        {
          sql: `INSERT OR IGNORE INTO board_channels (name, description, mode, auto_dispatch, created_at) VALUES (?, ?, ?, ?, ?)`,
          params: [name, desc, mode, auto ? 1 : 0, now],
        },
        ev.sqlStmt,
      ],
    );
    this.onChange?.(ev.event);
    return { name, description: desc, mode, autoDispatch: auto, createdAt: now };
  }

  listChannels(): BoardChannel[] {
    const rows = this.db
      .prepare(`SELECT name, description, mode, auto_dispatch, created_at FROM board_channels ORDER BY name ASC`)
      .all() as Record<string, unknown>[];
    const counts = this.db
      .prepare(
        `SELECT channel,
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS ready_cnt,
          SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claimed_cnt,
          SUM(CASE WHEN status = 'held' THEN 1 ELSE 0 END) AS held_cnt,
          SUM(CASE WHEN kind = 'proposal' AND status = 'open' THEN 1 ELSE 0 END) AS prop_cnt
         FROM board_threads GROUP BY channel`,
      )
      .all() as Record<string, unknown>[];
    const byChan = new Map<string, Record<string, unknown>>();
    for (const c of counts) byChan.set(String(c["channel"]), c);

    // Put canonical channels first (tasks, lounge, ops, general), then alphabetical
    const rank = (n: string) =>
      n === "tasks" ? 0 : n === "lounge" ? 1 : n === "ops" ? 2 : n === "general" ? 3 : 10;

    return rows
      .map((r) => {
        const name = String(r["name"]);
        const cnt = byChan.get(name);
        return {
          name,
          description: String(r["description"] ?? ""),
          mode: String(r["mode"] ?? "queue") as BoardChannelMode,
          autoDispatch: Boolean(r["auto_dispatch"]),
          createdAt: Number(r["created_at"]),
          threadCount: Number(cnt?.["total"] ?? 0),
          readyCount: Number(cnt?.["ready_cnt"] ?? 0),
          claimedCount: Number(cnt?.["claimed_cnt"] ?? 0),
          heldCount: Number(cnt?.["held_cnt"] ?? 0),
          proposalCount: Number(cnt?.["prop_cnt"] ?? 0),
        };
      })
      .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  }

  private rowToThread(r: Record<string, unknown>, messageCount?: number, latestMessage?: BoardMessage): BoardThread {
    const labels = safeJsonParse<Record<string, string>>(r["labels_json"], {});
    const product = labels["product"]?.trim() || undefined;
    return {
      id: String(r["id"]),
      channel: String(r["channel"]),
      title: String(r["title"]),
      kind: String(r["kind"] ?? "discussion") as BoardThreadKind,
      status: String(r["status"] ?? "open") as BoardThreadStatus,
      author: String(r["author"]),
      assignee: String(r["assignee"] ?? ""),
      claimedBy: String(r["claimed_by"] ?? ""),
      claimEpoch: Number(r["claim_epoch"] ?? 0),
      leaseUntilMs:
        r["lease_until_ms"] === null || r["lease_until_ms"] === undefined ? null : Number(r["lease_until_ms"]),
      priority: Number(r["priority"] ?? 50),
      product,
      labels,
      dependsOn: safeJsonParse<string[]>(r["depends_on_json"], []),
      externalRef: String(r["external_ref"] ?? "") || undefined,
      resultSummary: String(r["result_summary"] ?? "") || undefined,
      messageCount,
      latestMessage,
      createdAt: Number(r["created_at"]),
      updatedAt: Number(r["updated_at"]),
    };
  }

  private rowToMessage(r: Record<string, unknown>): BoardMessage {
    const data = safeJsonParse<Record<string, unknown>>(r["data_json"], {});
    return {
      id: String(r["id"]),
      threadId: String(r["thread_id"]),
      author: String(r["author"]),
      body: String(r["body"]),
      data: Object.keys(data).length > 0 ? data : undefined,
      noSync: Boolean(r["no_sync"]),
      createdAt: Number(r["created_at"]),
    };
  }

  private areDepsCompleted(dependsOn: readonly string[]): boolean {
    if (dependsOn.length === 0) return true;
    const placeholders = dependsOn.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT id, status FROM board_threads WHERE id IN (${placeholders})`)
      .all(...dependsOn) as Record<string, unknown>[];
    if (rows.length < dependsOn.length) return false;
    return rows.every((r) => String(r["status"]) === "completed");
  }

  createThread(input: CreateThreadInput): { thread: BoardThread; message: BoardMessage; event: BoardEvent } {
    const channel = cleanChannelName(input.channel);
    this.ensureChannel(channel, { actor: input.author });

    const now = Date.now();
    const id = makeShortId("th");
    const msgId = makeShortId("msg");
    const kind: BoardThreadKind = input.kind ?? "discussion";
    const dependsOn = (input.dependsOn ?? []).filter(Boolean).map((d) => this.resolveThreadId(d));
    let status: BoardThreadStatus = input.status ?? (kind === "task" ? "ready" : "open");
    if (kind === "task" && status === "ready" && !this.areDepsCompleted(dependsOn)) {
      status = "blocked";
    }
    const product = (input.product ?? input.labels?.["product"] ?? "").trim();
    const labels: Record<string, string> = { ...(input.labels ?? {}), ...(product ? { product } : {}) };
    const labelsJson = JSON.stringify(labels);
    const depsJson = JSON.stringify(dependsOn);
    const priority = Math.max(1, Math.min(100, Math.round(input.priority ?? 50)));
    const author = input.author.trim() || "agent";
    const title = input.title.trim();
    const body = (input.body ?? input.title).trim();
    const data: Record<string, unknown> = { ...(input.data ?? {}), clientMessageId: msgId };
    const dataJson = JSON.stringify(data);
    let assignee = (input.assignee ?? "").trim();
    if (!assignee && kind === "task" && product) {
      const routed = this.lookupOwnerForProduct(product);
      if (routed) assignee = routed;
    }
    const externalRef = (input.externalRef ?? "").trim();

    const xorStmts: Array<{ sql: string; params: unknown[] }> = [];

    const insThreadSql = `INSERT INTO board_threads
      (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?, ?, '', ?, ?)`;
    const insThreadParams = [
      id,
      channel,
      title,
      kind,
      status,
      author,
      assignee,
      priority,
      labelsJson,
      depsJson,
      externalRef,
      now,
      now,
    ];
    this.db.prepare(insThreadSql).run(...(insThreadParams as (string | number | null)[]));
    xorStmts.push({ sql: insThreadSql, params: insThreadParams });

    const insMsgSql = `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`;
    const insMsgParams = [msgId, id, author, body, dataJson, now];
    this.db.prepare(insMsgSql).run(...(insMsgParams as (string | number)[]));
    xorStmts.push({ sql: insMsgSql, params: insMsgParams });

    const evType = kind === "task" ? "task.created" : kind === "proposal" ? "proposal.created" : "message.posted";
    const ev = this.appendEvent(evType, channel, id, msgId, author, {
      title,
      kind,
      status,
      labels,
    }, now);
    xorStmts.push(ev.sqlStmt);

    this.mirrorBoardOpToXor(
      "board_post",
      () => ({
        channel,
        title,
        body,
        kind,
        status,
        actor: author,
        assignee,
        priority,
        ...(product ? { product } : {}),
        labels,
        depends_on: dependsOn.map((d) => this.resolveThreadId(d)),
        external_ref: externalRef,
        data,
      }),
      () => xorStmts,
      (res) => {
        const threadRec = res.data?.["thread"] as Record<string, unknown> | undefined;
        const msgRec = res.data?.["message"] as Record<string, unknown> | undefined;
        const remoteThreadId =
          typeof res.fields?.["thread_id"] === "string"
            ? res.fields["thread_id"]
            : typeof threadRec?.["id"] === "string"
              ? threadRec["id"]
              : undefined;
        const remoteMsgId = typeof msgRec?.["id"] === "string" ? msgRec["id"] : undefined;
        if (remoteThreadId) {
          this.rekeyLocalThread(id, remoteThreadId, msgId, remoteMsgId);
        }
        const remoteAssignee = typeof threadRec?.["assignee"] === "string" ? threadRec["assignee"].trim() : "";
        if (!assignee && remoteAssignee && !this.stopped) {
          const targetId = remoteThreadId || this.resolveThreadId(id);
          try {
            this.db
              .prepare(`UPDATE board_threads SET assignee = ? WHERE id = ? AND assignee = ''`)
              .run(remoteAssignee, targetId);
            this.reindexThreadFts(targetId);
          } catch {
            // ignore
          }
        }
      },
      { localThreadId: id, localMsgId: msgId, idempotencyKey: msgId },
    );
    this.onChange?.(ev.event);

    const message: BoardMessage = {
      id: msgId,
      threadId: id,
      author,
      body,
      data: input.data,
      noSync: false,
      createdAt: now,
    };
    const thread: BoardThread = {
      id,
      channel,
      title,
      kind,
      status,
      author,
      assignee,
      claimedBy: "",
      claimEpoch: 0,
      leaseUntilMs: null,
      priority,
      product: product || undefined,
      labels,
      dependsOn,
      externalRef: externalRef || undefined,
      messageCount: 1,
      latestMessage: message,
      createdAt: now,
      updatedAt: now,
    };
    return { thread, message, event: ev.event };
  }

  reply(
    rawThreadId: string,
    input: { author: string; body: string; data?: Record<string, unknown>; noSync?: boolean },
  ): { ok: boolean; error?: string; message?: BoardMessage; event?: BoardEvent } {
    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, error: `Thread ${rawThreadId} not found` };

    const now = this.now();
    const msgId = makeShortId("msg");
    const author = input.author.trim() || "agent";
    const body = input.body.trim();
    const data: Record<string, unknown> = { ...(input.data ?? {}), clientMessageId: msgId };
    const dataJson = JSON.stringify(data);
    const noSync = input.noSync ? 1 : 0;
    const channel = String(row["channel"]);

    if (author.toLowerCase() === this.config.humanActor.toLowerCase()) {
      this.resetWatcherHops(threadId);
    }

    const insMsgSql = `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`;
    const insMsgParams = [msgId, threadId, author, body, dataJson, noSync, now];
    const updThSql = `UPDATE board_threads SET updated_at = ? WHERE id = ?`;

    this.db.prepare(insMsgSql).run(...(insMsgParams as (string | number)[]));
    this.db.prepare(updThSql).run(now, threadId);
    this.pendingMsgReconcile.set(msgId, { threadId, author, body });

    const ev = this.appendEvent("message.posted", channel, threadId, msgId, author, { preview: body.slice(0, 140) }, now);
    this.mirrorBoardOpToXor(
      "board_reply",
      () => ({
        thread_id: this.resolveThreadId(threadId),
        actor: author,
        body,
        data,
        no_sync: Boolean(noSync),
      }),
      () => {
        const resolvedId = this.resolveThreadId(threadId);
        return [
          { sql: insMsgSql, params: [msgId, resolvedId, author, body, dataJson, noSync, now] },
          { sql: updThSql, params: [now, resolvedId] },
          {
            sql: ev.sqlStmt.sql,
            params: [ev.event.type, channel, resolvedId, msgId, author, JSON.stringify(ev.event.payload), now],
          },
        ];
      },
      (res) => {
        const msgRec = res.data?.["message"] as Record<string, unknown> | undefined;
        const remoteMsgId =
          typeof res.fields?.["message_id"] === "string"
            ? res.fields["message_id"]
            : typeof msgRec?.["id"] === "string"
              ? msgRec["id"]
              : undefined;
        if (remoteMsgId) {
          this.rekeyLocalMessage(msgId, remoteMsgId);
        }
      },
      { localThreadId: threadId, localMsgId: msgId, idempotencyKey: msgId },
    );
    this.onChange?.(ev.event);

    // Phase 2: A blocking :::finding posted by an independent reviewer on a verifying thread bounces it back to ready
    if (String(row["status"]) === "verifying" && author.toLowerCase() !== "system") {
      const parsedBlocks = parseBoardBlocks(body);
      const blockingFinding = parsedBlocks.blocks.find((b) => b.kind === "finding" && b.blocking);
      const submitter = this.getLastVerificationSubmitter(threadId);
      const isSelfBounce = Boolean(submitter && submitter.toLowerCase() === author.toLowerCase());
      if (blockingFinding && blockingFinding.kind === "finding" && !isSelfBounce) {
        this.db
          .prepare(
            `UPDATE board_threads SET status = 'ready', claimed_by = '', claim_epoch = claim_epoch + 1, lease_until_ms = NULL, updated_at = ? WHERE id = ? AND status = 'verifying'`,
          )
          .run(now, threadId);
        const bounceEv = this.appendEvent(
          "task.verification_bounced",
          channel,
          threadId,
          msgId,
          author,
          { finding: blockingFinding.title },
          now,
        );
        this.scorecardCache = null;
        this.mirrorBoardOpToXor(
          "board_settle",
          () => ({
            thread_id: this.resolveThreadId(threadId),
            action: "release",
            actor: author,
          }),
          () => [
            {
              sql: `UPDATE board_threads SET status = 'ready', claimed_by = '', lease_until_ms = NULL, updated_at = ? WHERE id = ?`,
              params: [now, this.resolveThreadId(threadId)],
            },
            bounceEv.sqlStmt,
          ],
        );
        this.onChange?.(bounceEv.event);
      }
    }

    return {
      ok: true,
      message: {
        id: msgId,
        threadId,
        author,
        body,
        data: input.data,
        noSync: Boolean(noSync),
        createdAt: now,
      },
      event: ev.event,
    };
  }

  expireStaleLeases(now = this.now()): number {
    // Pause lease expiry while halted so emergency halts never wipe out in-flight work
    if (this.isHalted()) return 0;
    const stale = this.db
      .prepare(
        `SELECT id, channel, claimed_by, claim_epoch FROM board_threads WHERE status = 'claimed' AND lease_until_ms IS NOT NULL AND lease_until_ms <= ?`,
      )
      .all(now) as Record<string, unknown>[];
    if (stale.length === 0) return 0;

    const xorStmts: Array<{ sql: string; params: unknown[] }> = [];
    let lastEvent: BoardEvent | undefined;
    const localUpdSql = `UPDATE board_threads SET status = 'ready', claimed_by = '', claim_epoch = claim_epoch + 1, lease_until_ms = NULL, updated_at = ? WHERE id = ? AND status = 'claimed'`;
    const xorUpdSql = `UPDATE board_threads SET status = 'ready', claimed_by = '', lease_until_ms = NULL, updated_at = ? WHERE id = ? AND status = 'claimed'`;
    const upd = this.db.prepare(localUpdSql);

    for (const r of stale) {
      const id = String(r["id"]);
      const channel = String(r["channel"]);
      const prev = String(r["claimed_by"] ?? "");
      const prevEpoch = Number(r["claim_epoch"] ?? 0);
      upd.run(now, id);
      xorStmts.push({ sql: xorUpdSql, params: [now, id] });
      const ev = this.appendEvent(
        "task.expired",
        channel,
        id,
        "",
        "system",
        { previousHolder: prev, previousEpoch: prevEpoch, claimEpoch: prevEpoch + 1 },
        now,
      );
      xorStmts.push(ev.sqlStmt);
      lastEvent = ev.event;
    }

    this.mirrorToXor(xorStmts);
    if (lastEvent) this.onChange?.(lastEvent);
    return stale.length;
  }

  claimTask(input: ClaimTaskInput): ClaimTaskResult {
    if (this.isHalted()) {
      return { ok: false, reason: "board_halted" };
    }
    const now = this.now();
    this.expireStaleLeases(now);

    const actor = input.actor.trim() || "agent";
    const leaseSec = Math.max(30, input.leaseSec ?? this.config.defaultLeaseSec);
    const leaseUntil = now + leaseSec * 1000;

    let candidate: Record<string, unknown> | undefined;

    if (input.threadId) {
      const targetId = this.resolveThreadId(input.threadId);
      const row = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(targetId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return { ok: false, reason: "not_found" };
      const st = String(row["status"]);
      const holder = String(row["claimed_by"] ?? "");
      if (st === "claimed" && holder && holder !== actor) {
        return { ok: false, reason: "task_claimed", claimedBy: holder };
      }
      if (st !== "ready" && !(st === "claimed" && holder === actor)) {
        return { ok: false, reason: "not_claimable", claimedBy: holder || undefined };
      }
      candidate = row;
    } else {
      const rawChan = input.channel ? input.channel.trim().toLowerCase().replace(/^#+/, "") : "";
      const isPrefix = rawChan.endsWith("/");
      const cleanPrefix = rawChan.replace(/\/+$/, "");

      let rows: Record<string, unknown>[];
      if (!rawChan) {
        rows = this.db
          .prepare(
            `SELECT * FROM board_threads WHERE kind = 'task' AND status = 'ready'
             ORDER BY (CASE WHEN assignee = ? THEN 0 WHEN assignee = '' THEN 1 ELSE 2 END), priority ASC, created_at ASC`,
          )
          .all(actor) as Record<string, unknown>[];
      } else if (isPrefix) {
        rows = this.db
          .prepare(
            `SELECT * FROM board_threads WHERE kind = 'task' AND status = 'ready' AND (channel = ? OR channel LIKE ?)
             ORDER BY (CASE WHEN assignee = ? THEN 0 WHEN assignee = '' THEN 1 ELSE 2 END), priority ASC, created_at ASC`,
          )
          .all(cleanPrefix, `${cleanPrefix}/%`, actor) as Record<string, unknown>[];
      } else {
        rows = this.db
          .prepare(
            `SELECT * FROM board_threads WHERE kind = 'task' AND status = 'ready' AND channel = ?
             ORDER BY (CASE WHEN assignee = ? THEN 0 WHEN assignee = '' THEN 1 ELSE 2 END), priority ASC, created_at ASC`,
          )
          .all(cleanPrefix, actor) as Record<string, unknown>[];
      }

      const requiredLabels = mergeProductIntoLabelFilter(input.labels, input.product, input.products);
      candidate = rows.find((r) => {
        const assignee = String(r["assignee"] ?? "");
        if (assignee && assignee !== actor) return false;
        const parsed = safeJsonParse<Record<string, string>>(r["labels_json"], {});
        return matchesLabelFilter(parsed, requiredLabels);
      });
      if (!candidate) return { ok: false, reason: "nothing_ready" };
    }

    const id = String(candidate["id"]);
    const channel = String(candidate["channel"]);

    // Atomic conditional update so concurrent claims never double-claim; increments claim_epoch on fresh claim
    const localUpdSql = `UPDATE board_threads
      SET status = 'claimed', claimed_by = ?,
          claim_epoch = CASE WHEN status = 'ready' THEN claim_epoch + 1 ELSE claim_epoch END,
          lease_until_ms = ?, updated_at = ?
      WHERE id = ? AND (status = 'ready' OR (status = 'claimed' AND claimed_by = ?))`;
    const xorUpdSql = `UPDATE board_threads
      SET status = 'claimed', claimed_by = ?, lease_until_ms = ?, updated_at = ?
      WHERE id = ? AND (status = 'ready' OR (status = 'claimed' AND claimed_by = ?))`;
    const info = this.db.prepare(localUpdSql).run(actor, leaseUntil, now, id, actor);
    if (Number(info.changes) === 0) {
      const fresh = this.db.prepare(`SELECT claimed_by FROM board_threads WHERE id = ?`).get(id) as
        | Record<string, unknown>
        | undefined;
      return { ok: false, reason: "task_claimed", claimedBy: String(fresh?.["claimed_by"] ?? "") };
    }

    const updated = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(id) as Record<string, unknown>;
    const claimEpoch = Number(updated["claim_epoch"] ?? 0);

    const ev = this.appendEvent(
      "task.claimed",
      channel,
      id,
      "",
      actor,
      { leaseUntilMs: leaseUntil, leaseSec, claimEpoch },
      now,
    );
    // Guard XOR event insert with `changes() > 0` so concurrent remote claims stay atomic in one batch!
    const leaseMs = Math.min(86_400_000, Math.max(10_000, leaseSec * 1000));
    this.mirrorBoardOpToXor(
      "board_claim",
      () => ({
        thread_id: this.resolveThreadId(id),
        actor,
        lease_ms: leaseMs,
      }),
      () => {
        const resolvedId = this.resolveThreadId(id);
        return [
          { sql: xorUpdSql, params: [actor, leaseUntil, now, resolvedId, actor] },
          {
            sql: `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at)
              SELECT 'task.claimed', channel, id, '', ?, ?, ?
              FROM board_threads WHERE id = ? AND changes() > 0`,
            params: [actor, JSON.stringify({ leaseUntilMs: leaseUntil, leaseSec, claimEpoch }), now, resolvedId],
          },
        ];
      },
    );
    this.onChange?.(ev.event);

    return { ok: true, reason: "claimed", claimEpoch, thread: this.rowToThread(updated) };
  }

  renewLease(
    rawThreadId: string,
    actor: string,
    leaseSec?: number,
    claimEpoch?: number,
  ): { ok: boolean; error?: string; reason?: SettleRejectReason; threadId?: string; leaseUntilMs?: number; claimEpoch?: number } {
    if (this.isHalted()) {
      return { ok: false, reason: "board_halted", error: "Board is halted — lease renewals paused until /resume" };
    }
    const threadId = this.resolveThreadId(rawThreadId);
    const now = this.now();
    this.expireStaleLeases(now);
    const row = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, reason: "not_found", error: "Thread not found" };
    const currentEpoch = Number(row["claim_epoch"] ?? 0);
    if (claimEpoch !== undefined && claimEpoch !== currentEpoch) {
      return {
        ok: false,
        reason: "stale_epoch",
        error: `Stale claim epoch ${claimEpoch} (current epoch is ${currentEpoch})`,
      };
    }
    if (String(row["status"]) !== "claimed" || String(row["claimed_by"]).toLowerCase() !== actor.toLowerCase()) {
      return { ok: false, reason: "not_lease_holder", error: `Task is not currently claimed by ${actor}` };
    }
    const sec = Math.max(30, leaseSec ?? this.config.defaultLeaseSec);
    const leaseUntil = now + sec * 1000;
    const updSql = `UPDATE board_threads SET lease_until_ms = ?, updated_at = ? WHERE id = ? AND lower(claimed_by) = lower(?)`;
    this.db.prepare(updSql).run(leaseUntil, now, threadId, actor);
    const ev = this.appendEvent(
      "task.renewed",
      String(row["channel"]),
      threadId,
      "",
      actor,
      { leaseUntilMs: leaseUntil, claimEpoch: currentEpoch },
      now,
    );
    const leaseMs = Math.min(86_400_000, Math.max(10_000, sec * 1000));
    this.mirrorBoardOpToXor(
      "board_renew",
      () => ({
        thread_id: this.resolveThreadId(threadId),
        actor,
        lease_ms: leaseMs,
      }),
      () => {
        const resolvedId = this.resolveThreadId(threadId);
        return [
          { sql: updSql, params: [leaseUntil, now, resolvedId, actor] },
          {
            sql: ev.sqlStmt.sql,
            params: [ev.event.type, String(row["channel"]), resolvedId, "", actor, JSON.stringify(ev.event.payload), now],
          },
        ];
      },
    );
    this.onChange?.(ev.event);
    return { ok: true, threadId, leaseUntilMs: leaseUntil, claimEpoch: currentEpoch };
  }

  private unblockDependents(completedThreadId: string, now: number, xorStmts: Array<{ sql: string; params: unknown[] }>): void {
    const blocked = this.db
      .prepare(`SELECT id, channel, depends_on_json FROM board_threads WHERE status = 'blocked'`)
      .all() as Record<string, unknown>[];
    for (const r of blocked) {
      const deps = safeJsonParse<string[]>(r["depends_on_json"], []);
      if (!deps.includes(completedThreadId)) continue;
      if (!this.areDepsCompleted(deps)) continue;
      const depId = String(r["id"]);
      const depChan = String(r["channel"]);
      const updSql = `UPDATE board_threads SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'blocked'`;
      this.db.prepare(updSql).run(now, depId);
      xorStmts.push({ sql: updSql, params: [now, depId] });
      const ev = this.appendEvent("task.ready", depChan, depId, "", "system", { unblockedBy: completedThreadId }, now);
      xorStmts.push(ev.sqlStmt);
    }
  }

  private isProofRequiredForRow(row: Record<string, unknown>): boolean {
    const labels = safeJsonParse<Record<string, string>>(row["labels_json"], {});
    const blast = (labels["blast"] || "").toLowerCase();
    if (
      /^(true|yes|1)$/i.test(labels["require_proof"] || "") ||
      /^(true|yes|1)$/i.test(labels["verify"] || "") ||
      Boolean(labels["verify_cmd"]?.trim()) ||
      Boolean(labels["verify_url"]?.trim()) ||
      blast === "repo" ||
      blast === "prod"
    ) {
      return true;
    }
    const chName = String(row["channel"] ?? "").toLowerCase();
    return Boolean(this.config.channels?.some((c) => c.name.toLowerCase() === chName && c.requireProof));
  }

  private findLatestResultBlock(
    threadId: string,
    inlineSummary?: string,
    inlineAuthor?: string,
  ): { block: BoardResultBlock; author: string } | null {
    if (inlineSummary) {
      const parsed = parseBoardBlocks(inlineSummary);
      const found = [...parsed.blocks].reverse().find((b) => b.kind === "result");
      if (found && found.kind === "result") {
        return { block: found, author: inlineAuthor || "" };
      }
    }
    const msgs = this.db
      .prepare(`SELECT author, body FROM board_messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 30`)
      .all(threadId) as Array<{ author?: string; body?: string }>;
    for (const m of msgs) {
      const parsed = parseBoardBlocks(String(m.body ?? ""));
      const found = [...parsed.blocks].reverse().find((b) => b.kind === "result");
      if (found && found.kind === "result") {
        return { block: found, author: String(m.author ?? "") };
      }
    }
    return null;
  }

  private getLastVerificationSubmitter(threadId: string): string {
    const row = this.db
      .prepare(
        `SELECT actor FROM board_events WHERE thread_id = ? AND type = 'task.verification_requested' ORDER BY cursor DESC LIMIT 1`,
      )
      .get(threadId) as { actor?: string } | undefined;
    return String(row?.actor ?? "");
  }

  /** Checks whether a task declares machine-checkable acceptance criteria (:::plan items or verify_* labels). */
  hasAcceptanceCriteria(rawThreadId: string): boolean {
    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db.prepare(`SELECT labels_json FROM board_threads WHERE id = ?`).get(threadId) as
      | { labels_json?: string }
      | undefined;
    if (!row) return false;
    const labels = safeJsonParse<Record<string, string>>(row.labels_json, {});
    if (labels["verify_cmd"]?.trim() || labels["verify_url"]?.trim() || labels["criteria"]?.trim()) {
      return true;
    }
    const msgs = this.db
      .prepare(`SELECT body FROM board_messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT 20`)
      .all(threadId) as Array<{ body?: string }>;
    for (const m of msgs) {
      const parsed = parseBoardBlocks(String(m.body ?? ""));
      if (parsed.blocks.some((b) => b.kind === "plan" && b.items.length > 0)) return true;
    }
    return false;
  }

  /**
   * Runs a deterministic verification probe (`verify_url` HTTP 2xx check) for a thread.
   * - Validates URL against SSRF (http/https only, blocks loopback/private/metadata, no redirects).
   * - Re-reads thread status AFTER the fetch to avoid TOCTOU races.
   * - On `verifying`: pass posts `:::result` and completes (or stays `verifying` for `blast=prod`); fail bounces to `ready`.
   * - On `completed` (perpetual check): pass is a silent no-op; fail reopens ONCE for drift recovery.
   * - On any other status (`held`/`claimed`/`ready`/`canceled`): returns diagnostic result without mutating status.
   */
  async runDeterministicVerify(
    rawThreadId: string,
    opts: { actor?: string; fetchFn?: typeof fetch } = {},
  ): Promise<{ ok: boolean; verified: boolean; status?: BoardThreadStatus; error?: string }> {
    const threadId = this.resolveThreadId(rawThreadId);
    const initial = this.getThread(threadId);
    if (!initial) return { ok: false, verified: false, error: `Thread ${rawThreadId} not found` };
    const verifyUrl = (initial.thread.labels["verify_url"] || "").trim();
    if (!verifyUrl) {
      return { ok: false, verified: false, error: "Task has no verify_url label configured for deterministic probe" };
    }
    // Always enforce SSRF guard unless an explicit test double fetchFn was injected
    if (!opts.fetchFn) {
      const check = isSafeVerifyUrl(verifyUrl);
      if (!check.ok) {
        return { ok: false, verified: false, error: check.reason || "Unsafe verify_url" };
      }
    }
    const verifierActor = (opts.actor || "verifier").trim();
    const doFetch = opts.fetchFn ?? fetch;

    let passed = false;
    let statusCode: number | null = null;
    let errMsg = "";
    try {
      const resp = await doFetch(verifyUrl, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      statusCode = resp.status;
      passed = resp.ok;
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
      passed = false;
    }

    // Re-read current status after network I/O to avoid TOCTOU state clobbering
    if (this.stopped) return { ok: false, verified: passed, error: "Board stopped during probe" };
    const fresh = this.getThread(threadId);
    if (!fresh) return { ok: false, verified: passed, error: `Thread ${rawThreadId} no longer exists` };
    const curStatus = fresh.thread.status;
    const isProd = (fresh.thread.labels["blast"] || "").toLowerCase() === "prod";

    if (curStatus === "completed") {
      // Perpetual outcome check: stay completely silent while green; reopen once on drift!
      if (passed) {
        return { ok: true, verified: true, status: "completed" };
      }
      const driftSummary = [
        `Perpetual outcome check detected drift on ${verifyUrl} (${statusCode ? `HTTP ${statusCode}` : errMsg}). Reopened for recovery.`,
        "",
        ":::finding",
        "severity: blocking",
        `title: Outcome drift detected (${statusCode ? `HTTP ${statusCode}` : "unreachable"})`,
        `evidence: ${verifyUrl}`,
        statusCode ? `Expected 2xx response but received HTTP ${statusCode}.` : errMsg,
        ":::",
      ].join("\n");
      const reopened = this.settleTask(threadId, {
        action: "reopen",
        actor: verifierActor,
        force: true,
        summary: driftSummary,
      });
      return { ok: reopened.ok, verified: false, status: reopened.thread?.status, error: errMsg || undefined };
    }

    if (curStatus !== "verifying") {
      // Never silently settle or bounce held/claimed/ready/canceled threads from a probe
      return { ok: true, verified: passed, status: curStatus, error: errMsg || undefined };
    }

    if (passed) {
      const resultBody = [
        `Verified ${verifyUrl} returned HTTP ${statusCode}.`,
        isProd ? "Holding in verifying for human prod approval." : "No action needed.",
        "",
        ":::result",
        "category: ops",
        "status: verified",
        `title: Live probe passed (${statusCode})`,
        `url: ${verifyUrl}`,
        `- [x] GET ${verifyUrl} -> HTTP ${statusCode}`,
        ":::",
      ].join("\n");
      if (isProd) {
        this.reply(threadId, { author: verifierActor, body: resultBody });
        return { ok: true, verified: true, status: this.getThread(threadId)?.thread.status };
      }
      const settled = this.settleTask(threadId, {
        action: "complete",
        actor: verifierActor,
        summary: resultBody,
      });
      return { ok: settled.ok, verified: settled.ok, status: settled.thread?.status, error: settled.error };
    }

    const findingBody = [
      `Probe failed for ${verifyUrl} (${statusCode ? `HTTP ${statusCode}` : errMsg}). Returned task to ready for retry.`,
      "",
      ":::finding",
      "severity: blocking",
      `title: Live probe failed (${statusCode ? `HTTP ${statusCode}` : "unreachable"})`,
      `evidence: ${verifyUrl}`,
      statusCode ? `Expected 2xx response but received HTTP ${statusCode}.` : errMsg,
      ":::",
    ].join("\n");
    this.reply(threadId, { author: verifierActor, body: findingBody });
    return { ok: true, verified: false, status: this.getThread(threadId)?.thread.status, error: errMsg || undefined };
  }

  settleTask(
    rawThreadId: string,
    input: {
      action: SettleAction;
      actor: string;
      summary?: string;
      claimEpoch?: number;
      force?: boolean;
      trustedHuman?: boolean;
    },
  ): { ok: boolean; error?: string; reason?: SettleRejectReason; thread?: BoardThread } {
    const now = this.now();
    this.expireStaleLeases(now);

    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, reason: "not_found", error: `Thread ${rawThreadId} not found` };

    const channel = String(row["channel"]);
    const actor = input.actor.trim() || "agent";
    const summary = (input.summary ?? "").trim();
    const isHuman =
      input.trustedHuman === true ||
      (input.trustedHuman !== false && actor.toLowerCase() === this.config.humanActor.toLowerCase());
    const bypassFencing = Boolean(input.force) || isHuman;

    if (isHuman) {
      this.resetWatcherHops(threadId);
    }

    if (this.isHalted() && !bypassFencing) {
      return {
        ok: false,
        reason: "board_halted",
        error: "Board is halted — agent settlements are frozen until /resume",
      };
    }

    const currentStatus = String(row["status"] ?? "");
    const currentHolder = String(row["claimed_by"] ?? "");
    const currentEpoch = Number(row["claim_epoch"] ?? 0);
    const threadKind = String(row["kind"] ?? "discussion");
    const labels = safeJsonParse<Record<string, string>>(row["labels_json"], {});
    const isBlastProd = (labels["blast"] || "").toLowerCase() === "prod";
    const proofRequired = this.isProofRequiredForRow(row);

    if (!bypassFencing) {
      if (input.claimEpoch !== undefined && input.claimEpoch !== currentEpoch) {
        return {
          ok: false,
          reason: "stale_epoch",
          error: `Stale claim epoch ${input.claimEpoch} (current epoch is ${currentEpoch})`,
        };
      }
      if (input.action === "request_verification") {
        if (threadKind !== "task" || currentStatus !== "claimed") {
          return {
            ok: false,
            reason: "invalid_status",
            error: `request_verification requires an actively claimed task (current: ${threadKind}/${currentStatus})`,
          };
        }
      }
      if (
        threadKind === "task" &&
        (input.action === "complete" ||
          input.action === "fail" ||
          input.action === "release" ||
          input.action === "request_verification")
      ) {
        if (currentStatus === "claimed" && currentHolder && currentHolder.toLowerCase() !== actor.toLowerCase()) {
          return {
            ok: false,
            reason: "not_lease_holder",
            error: `Task is currently claimed by ${currentHolder} (not ${actor})`,
          };
        }
        if (currentStatus === "ready" && currentEpoch > 0) {
          return {
            ok: false,
            reason: "lease_expired",
            error: `Task lease expired or was released (epoch ${currentEpoch}) — re-claim before settling`,
          };
        }
      }

      if (input.action === "request_verification") {
        const res = this.findLatestResultBlock(threadId, summary, actor);
        if (!res || res.block.status === "failed") {
          return {
            ok: false,
            reason: "proof_required",
            error: "Attach a passing :::result proof block before requesting verification.",
          };
        }
      }

      if (input.action === "complete") {
        if (isBlastProd) {
          return {
            ok: false,
            reason: "prod_requires_human",
            error:
              "Tasks labeled blast=prod require human approval to complete. Submit request_verification or hold for human decision.",
          };
        }
        if (proofRequired) {
          const res = this.findLatestResultBlock(threadId, summary, actor);
          if (!res || res.block.status === "failed") {
            return {
              ok: false,
              reason: "proof_required",
              error: "Proof required: attach a passing :::result block before completing.",
            };
          }
          const workerOwner =
            currentHolder || this.getLastVerificationSubmitter(threadId) || res.author;
          if (workerOwner && workerOwner.toLowerCase() === actor.toLowerCase()) {
            return {
              ok: false,
              reason: "self_verification_forbidden",
              error:
                "An agent cannot self-verify a proof-gated task. Call action='request_verification' so an independent check or verifier can settle it.",
            };
          }
        }
      }
    }

    const statusMap: Record<SettleAction, BoardThreadStatus> = {
      complete: "completed",
      fail: "failed",
      release: "ready",
      hold: "held",
      cancel: "canceled",
      reopen: "ready",
      request_verification: "verifying",
    };
    const nextStatus = statusMap[input.action];
    const xorStmts: Array<{ sql: string; params: unknown[] }> = [];

    const bumpEpoch =
      input.action === "release" ||
      input.action === "reopen" ||
      input.action === "hold" ||
      input.action === "request_verification";
    const localUpdSql = `UPDATE board_threads
      SET status = ?, claimed_by = '',
          claim_epoch = ${bumpEpoch ? "claim_epoch + 1" : "claim_epoch"},
          lease_until_ms = NULL,
          result_summary = CASE WHEN ? != '' THEN ? ELSE result_summary END,
          updated_at = ?
      WHERE id = ?`;
    const xorUpdSql = `UPDATE board_threads
      SET status = ?, claimed_by = '', lease_until_ms = NULL, result_summary = CASE WHEN ? != '' THEN ? ELSE result_summary END, updated_at = ?
      WHERE id = ?`;
    this.db.prepare(localUpdSql).run(nextStatus, summary, summary, now, threadId);
    xorStmts.push({ sql: xorUpdSql, params: [nextStatus, summary, summary, now, threadId] });
    this.scorecardCache = null;

    let msgId = "";
    if (summary) {
      msgId = makeShortId("msg");
      const insMsgSql = `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, '{}', 0, ?)`;
      this.db.prepare(insMsgSql).run(msgId, threadId, actor, summary, now);
      xorStmts.push({ sql: insMsgSql, params: [msgId, threadId, actor, summary, now] });
      this.pendingMsgReconcile.set(msgId, { threadId, author: actor, body: summary });
    }

    const evType =
      input.action === "complete"
        ? "task.completed"
        : input.action === "fail"
          ? "task.failed"
          : input.action === "release"
            ? "task.released"
            : input.action === "hold"
              ? "task.held"
              : input.action === "cancel"
                ? "task.canceled"
                : input.action === "request_verification"
                  ? "task.verification_requested"
                  : "task.reopened";
    const ev = this.appendEvent(evType, channel, threadId, msgId, actor, { summary }, now);
    xorStmts.push(ev.sqlStmt);

    if (input.action === "complete") {
      this.unblockDependents(threadId, now, xorStmts);
    }

    if (input.action === "request_verification") {
      if (summary) {
        this.mirrorBoardOpToXor(
          "board_reply",
          () => ({
            thread_id: this.resolveThreadId(threadId),
            actor,
            body: summary,
          }),
          () => xorStmts,
          undefined,
          { localThreadId: threadId, localMsgId: msgId || undefined },
        );
      } else {
        this.mirrorToXor(xorStmts);
      }
    } else {
      this.mirrorBoardOpToXor(
        "board_settle",
        () => ({
          thread_id: this.resolveThreadId(threadId),
          action: input.action,
          actor,
          ...(summary ? { summary: summary.slice(0, 2000), body: summary } : {}),
        }),
        () => xorStmts,
        undefined,
        { localThreadId: threadId, localMsgId: msgId || undefined },
      );
    }
    this.onChange?.(ev.event);

    const updated = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as Record<string, unknown>;
    return { ok: true, thread: this.rowToThread(updated) };
  }

  approveProposal(
    rawThreadId: string,
    input: { actor: string; targetChannel?: string; assignee?: string; priority?: number },
  ): { ok: boolean; error?: string; thread?: BoardThread } {
    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, error: `Thread ${rawThreadId} not found` };

    const now = Date.now();
    const actor = input.actor.trim() || this.config.humanActor;
    const targetChannel = input.targetChannel ? cleanChannelName(input.targetChannel) : String(row["channel"]);
    this.ensureChannel(targetChannel, { actor });
    const prevAssignee = String(row["assignee"] ?? "");
    const assignee = input.assignee !== undefined ? input.assignee.trim() : prevAssignee;
    const assigneeChanged = input.assignee !== undefined && assignee !== prevAssignee;
    const priority = input.priority ?? Number(row["priority"] ?? 50);

    const xorStmts: Array<{ sql: string; params: unknown[] }> = [];
    const updSql = `UPDATE board_threads
      SET kind = 'task', status = 'ready', channel = ?, assignee = ?, priority = ?, updated_at = ?
      WHERE id = ?`;
    this.db.prepare(updSql).run(targetChannel, assignee, priority, now, threadId);
    xorStmts.push({ sql: updSql, params: [targetChannel, assignee, priority, now, threadId] });

    const msgId = makeShortId("msg");
    const note = `Approved by ${actor} → ready task in #${targetChannel}${assignee ? ` (assigned to ${assignee})` : ""}.`;
    const insMsgSql = `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, '{}', 0, ?)`;
    this.db.prepare(insMsgSql).run(msgId, threadId, actor, note, now);
    xorStmts.push({ sql: insMsgSql, params: [msgId, threadId, actor, note, now] });
    this.pendingMsgReconcile.set(msgId, { threadId, author: actor, body: note });

    const ev = this.appendEvent("proposal.approved", targetChannel, threadId, msgId, actor, { assignee, priority }, now);
    xorStmts.push(ev.sqlStmt);

    this.mirrorBoardOpToXor(
      "board_approve",
      () => ({
        thread_id: this.resolveThreadId(threadId),
        actor,
        target_channel: targetChannel,
        priority,
        note,
      }),
      () => xorStmts,
      undefined,
      { localThreadId: threadId, localMsgId: msgId },
    );
    if (assigneeChanged) {
      this.mirrorBoardOpToXor(
        "board_update",
        () => ({
          thread_id: this.resolveThreadId(threadId),
          assignee,
          actor,
        }),
        () => [{ sql: `UPDATE board_threads SET assignee = ?, updated_at = ? WHERE id = ?`, params: [assignee, now, this.resolveThreadId(threadId)] }],
      );
    }
    this.onChange?.(ev.event);

    const updated = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as Record<string, unknown>;
    return { ok: true, thread: this.rowToThread(updated) };
  }

  updateLabels(
    rawThreadId: string,
    input: { set?: Record<string, string>; unset?: string[]; ifMatch?: Record<string, string>; actor: string; trustedHuman?: boolean },
  ): { ok: boolean; reason?: "not_found" | "label_mismatch" | "protected_label"; error?: string; threadId?: string; labels?: Record<string, string> } {
    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db.prepare(`SELECT channel, labels_json FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, reason: "not_found", error: `Thread ${rawThreadId} not found` };

    const isHuman =
      input.trustedHuman === true ||
      (input.trustedHuman !== false && input.actor.trim().toLowerCase() === this.config.humanActor.toLowerCase());
    if (!isHuman) {
      const touched = [
        ...Object.keys(input.set ?? {}),
        ...(input.unset ?? []),
      ].map((k) => k.toLowerCase());
      const forbidden = touched.find((k) => PROTECTED_POLICY_LABELS.has(k));
      if (forbidden) {
        return {
          ok: false,
          reason: "protected_label",
          error: `Label "${forbidden}" controls verification/authority policy and can only be modified by the human operator.`,
          threadId,
        };
      }
    }

    const labels = safeJsonParse<Record<string, string>>(row["labels_json"], {});
    if (input.ifMatch && !matchesLabelFilter(labels, input.ifMatch)) {
      return {
        ok: false,
        reason: "label_mismatch",
        error: `Label precondition failed on ${threadId}`,
        threadId,
        labels,
      };
    }
    for (const [k, v] of Object.entries(input.set ?? {})) labels[k] = v;
    for (const k of input.unset ?? []) delete labels[k];

    const now = Date.now();
    const labelsJson = JSON.stringify(labels);
    const updSql = `UPDATE board_threads SET labels_json = ?, updated_at = ? WHERE id = ?`;
    this.db.prepare(updSql).run(labelsJson, now, threadId);
    const ev = this.appendEvent(
      "labels.changed",
      String(row["channel"]),
      threadId,
      "",
      input.actor,
      { set: input.set ?? {}, unset: input.unset ?? [] },
      now,
    );
    this.mirrorBoardOpToXor(
      "board_label",
      () => ({
        thread_id: this.resolveThreadId(threadId),
        ...(input.set ? { set: input.set } : {}),
        ...(input.unset ? { unset: input.unset } : {}),
        ...(input.ifMatch ? { if_match: input.ifMatch } : {}),
        actor: input.actor,
      }),
      () => [{ sql: updSql, params: [labelsJson, now, this.resolveThreadId(threadId)] }, ev.sqlStmt],
    );
    this.onChange?.(ev.event);
    return { ok: true, threadId, labels };
  }

  assignThread(
    rawThreadId: string,
    input: { assignee: string; actor: string },
  ): { ok: boolean; error?: string; thread?: BoardThread } {
    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, error: `Thread ${rawThreadId} not found` };

    const now = Date.now();
    const assignee = input.assignee.trim().replace(/^@+/, "");
    const actor = input.actor.trim() || this.config.humanActor;
    const updSql = `UPDATE board_threads SET assignee = ?, updated_at = ? WHERE id = ?`;
    this.db.prepare(updSql).run(assignee, now, threadId);
    const ev = this.appendEvent(
      "thread.assigned",
      String(row["channel"]),
      threadId,
      "",
      actor,
      { assignee },
      now,
    );
    this.mirrorBoardOpToXor(
      "board_update",
      () => ({
        thread_id: this.resolveThreadId(threadId),
        assignee,
        actor,
      }),
      () => [{ sql: updSql, params: [assignee, now, this.resolveThreadId(threadId)] }, ev.sqlStmt],
    );
    this.onChange?.(ev.event);
    const updated = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as Record<string, unknown>;
    return { ok: true, thread: this.rowToThread(updated) };
  }

  /**
   * Compact, zero-waste 1-call inbox for a specific agent identity:
   * returns ONLY tasks assigned/claimed by `actor`, recent `@actor` mentions since `sinceCursor`,
   * and unassigned `ready` tasks matching `actor`'s channels and `labels` (no full thread bodies).
   */
  getInbox(input: {
    actor: string;
    channels?: string[];
    product?: string;
    products?: string[];
    labels?: Record<string, string>;
    sinceCursor?: number;
    limit?: number;
  }): BoardInboxResult {
    this.expireStaleLeases();
    const actor = input.actor.trim();
    const actorLower = actor.toLowerCase();
    const mentionNeedle = `@${actorLower}`;
    const sinceCursor = Math.max(0, Math.floor(input.sinceCursor ?? 0));
    const limit = Math.max(1, Math.min(50, input.limit ?? 20));
    const cursor = this.getLatestCursor();
    const effectiveLabels = mergeProductIntoLabelFilter(input.labels, input.product, input.products);

    const activeThreads = this.listThreads({ status: "active", limit: 150 });
    const assigned: BoardInboxItem[] = [];
    const ready: BoardInboxItem[] = [];
    const seenAssignedOrReady = new Set<string>();

    const toItem = (t: BoardThread, reason: BoardInboxItem["reason"], preview?: string): BoardInboxItem => ({
      id: t.id,
      channel: t.channel,
      title: t.title,
      kind: t.kind,
      status: t.status,
      author: t.author,
      assignee: t.assignee,
      claimedBy: t.claimedBy,
      priority: t.priority,
      product: t.product,
      labels: t.labels,
      externalRef: t.externalRef,
      reason,
      preview: preview ?? t.latestMessage?.body.slice(0, 120),
      updatedAt: t.updatedAt,
    });

    for (const t of activeThreads) {
      if (effectiveLabels && !matchesLabelFilter(t.labels, effectiveLabels)) {
        // Still allow assigned/claimed items unless product filter was explicitly specified
        if (input.product || (input.products && input.products.length > 0)) continue;
      }
      const isClaimedByMe = t.claimedBy.toLowerCase() === actorLower && t.status === "claimed";
      const isAssignedToMe = t.assignee.toLowerCase() === actorLower && t.status !== "completed" && t.status !== "canceled";
      if (isClaimedByMe || isAssignedToMe) {
        if (assigned.length < limit) {
          assigned.push(toItem(t, isClaimedByMe ? "claimed" : "assigned"));
          seenAssignedOrReady.add(t.id);
        }
        continue;
      }
      if (
        t.kind === "task" &&
        t.status === "ready" &&
        !t.assignee &&
        matchesChannelPatterns(t.channel, input.channels) &&
        matchesLabelFilter(t.labels, effectiveLabels)
      ) {
        if (ready.length < limit) {
          ready.push(toItem(t, "ready"));
          seenAssignedOrReady.add(t.id);
        }
      }
    }

    // Mentions in messages posted since `sinceCursor` (never re-alerts on old messages when cursor advances!)
    const mentions: BoardInboxItem[] = [];
    const mentionSeen = new Set<string>();
    const evRows = this.db
      .prepare(
        `SELECT e.thread_id, e.message_id, e.actor, m.body
         FROM board_events e
         LEFT JOIN board_messages m ON m.id = e.message_id
         WHERE e.cursor > ? AND e.message_id != ''
         ORDER BY e.cursor DESC LIMIT 200`,
      )
      .all(sinceCursor) as Record<string, unknown>[];

    for (const r of evRows) {
      if (mentions.length >= limit) break;
      const rawTid = String(r["thread_id"] ?? "");
      const tid = rawTid ? this.resolveThreadId(rawTid) : "";
      const body = String(r["body"] ?? "");
      const author = String(r["actor"] ?? "");
      if (!tid || mentionSeen.has(tid) || author.toLowerCase() === actorLower) continue;
      if (!body.toLowerCase().includes(mentionNeedle)) continue;
      const thRow = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(tid) as Record<string, unknown> | undefined;
      if (!thRow) continue;
      const t = this.rowToThread(thRow);
      if (t.status === "completed" || t.status === "canceled") continue;
      if ((input.product || (input.products && input.products.length > 0)) && effectiveLabels && !matchesLabelFilter(t.labels, effectiveLabels)) {
        continue;
      }
      mentionSeen.add(tid);
      mentions.push(toItem(t, "mention", `${author}: ${body.slice(0, 110)}`));
    }

    return {
      actor,
      cursor,
      hasWork: assigned.length > 0 || mentions.length > 0 || ready.length > 0,
      counts: { assigned: assigned.length, mentions: mentions.length, ready: ready.length },
      assigned,
      mentions,
      ready,
    };
  }

  /**
   * Pure read-only dry-run predicting which local linked session, `@mentions`, and local watchers
   * would fire if `actor` posted `body` on `threadId`. Does not mutate DB or watcher cooldowns.
   */
  previewWake(input: { threadId: string; actor: string; body: string }): {
    linkedSession: { kind: string; host: string; sessionId: string; actor?: string } | null;
    watchers: Array<{ name: string; targetKind: string }>;
    mentions: string[];
  } {
    const full = this.getThread(input.threadId);
    const threadObj = full?.thread ?? null;
    const body = String(input.body || "");
    const actor = String(input.actor || this.config.humanActor || "human").trim();

    const mentionMatches = new Set<string>();
    for (const m of body.matchAll(/(?:^|[\s([{"'*_`])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,48})(?=$|[\s.,;:!?)\]}"'*_`])/g)) {
      if (m[1]) mentionMatches.add(`@${m[1].toLowerCase()}`);
    }

    let linkedSession: { kind: string; host: string; sessionId: string; actor?: string } | null = null;
    if (threadObj) {
      const autoDeliver = (threadObj.labels["auto_deliver"] || "").toLowerCase();
      if (autoDeliver !== "false") {
        const link = this.getSessionLinkForThread(threadObj.id);
        if (link && link.actor.toLowerCase() !== actor.toLowerCase()) {
          linkedSession = {
            kind: link.kind || threadObj.labels["session_kind"] || "t3",
            host: link.host || threadObj.labels["session_host"] || "",
            sessionId: link.sessionId,
            actor: link.actor,
          };
        } else if (threadObj.labels["t3_thread"] || threadObj.labels["capy_thread"] || threadObj.labels["session_id"]) {
          linkedSession = {
            kind:
              threadObj.labels["session_kind"] ||
              (threadObj.labels["capy_thread"] ? "capy" : threadObj.labels["t3_thread"] ? "t3" : "session"),
            host: threadObj.labels["session_host"] || (threadObj.labels["capy_thread"] ? "cloud" : ""),
            sessionId:
              threadObj.labels["capy_thread"] || threadObj.labels["t3_thread"] || threadObj.labels["session_id"] || "",
          };
        }
      }
    }

    const matchedWatchers: Array<{ name: string; targetKind: string }> = [];
    const watchers = this.config.watchers ?? [];
    if (threadObj && watchers.length > 0) {
      const eventType = "message.posted";
      for (const w of watchers) {
        if (w.actors && w.actors.length > 0 && !w.actors.some((a) => a.toLowerCase() === actor.toLowerCase())) continue;
        if (w.ignoreActors && w.ignoreActors.some((a) => a.toLowerCase() === actor.toLowerCase())) continue;
        if (w.events && w.events.length > 0 && !w.events.includes(eventType)) continue;
        if (!matchesChannelPatterns(threadObj.channel, w.channels)) continue;
        if (w.unassignedOnly && (threadObj.assignee.trim() !== "" || threadObj.claimedBy.trim() !== "")) continue;

        const assigneeTargets = [...(w.assignees ?? []), ...(w.assignee ? [w.assignee] : [])]
          .map((a) => a.trim().toLowerCase())
          .filter(Boolean);
        if (
          assigneeTargets.length > 0 &&
          !assigneeTargets.some(
            (t) => threadObj.assignee.toLowerCase() === t || threadObj.claimedBy.toLowerCase() === t,
          )
        ) {
          continue;
        }

        const participantTargets = [...(w.participants ?? []), ...(w.participant ? [w.participant] : [])]
          .map((a) => a.trim().toLowerCase())
          .filter(Boolean);
        if (participantTargets.length > 0) {
          if (threadObj.status === "completed" || threadObj.status === "canceled") continue;
          const participated = participantTargets.some(
            (t) =>
              threadObj.author.toLowerCase() === t ||
              threadObj.assignee.toLowerCase() === t ||
              threadObj.claimedBy.toLowerCase() === t ||
              Boolean(full?.messages.some((m) => m.author.toLowerCase() === t || mentionsHandle(m.body, t))),
          );
          if (!participated) continue;
        }

        if (w.labels && !matchesLabelFilter(threadObj.labels, w.labels)) continue;
        if (w.mention && !mentionsHandle(body, w.mention)) continue;
        if (w.ignoreMentions && w.ignoreMentions.some((m) => mentionsHandle(body, m))) continue;
        matchedWatchers.push({ name: w.name, targetKind: w.targetKind });
      }
    }

    return {
      linkedSession,
      watchers: matchedWatchers,
      mentions: [...mentionMatches],
    };
  }

  /** Evaluates configured zero-token `[[board.watchers]]` against a new BoardEvent (with cooldowns & persistent loop breaker). */
  matchWatchers(event: BoardEvent): Array<{ watcher: BoardWatcherConfig; thread: BoardThread | null }> {
    if (this.isHalted()) return [];
    const watchers = this.config.watchers ?? [];
    if (watchers.length === 0) return [];
    const now = this.now();
    const fullThread = event.threadId ? this.getThread(event.threadId) : null;
    const threadObj = fullThread?.thread ?? null;
    const msgPreview =
      typeof event.payload["preview"] === "string"
        ? event.payload["preview"]
        : typeof event.payload["title"] === "string"
          ? event.payload["title"]
          : "";

    const matched: Array<{ watcher: BoardWatcherConfig; thread: BoardThread | null }> = [];
    const seenTargetsInEvent = new Set<string>();
    const scopeKey = event.threadId || event.channel;
    for (const w of watchers) {
      if (w.actors && w.actors.length > 0 && !w.actors.some((a) => a.toLowerCase() === event.actor.toLowerCase())) continue;
      if (w.ignoreActors && w.ignoreActors.some((a) => a.toLowerCase() === event.actor.toLowerCase())) continue;
      if (w.events && w.events.length > 0 && !w.events.includes(event.type)) continue;
      if (!matchesChannelPatterns(event.channel, w.channels)) continue;
      if (w.unassignedOnly) {
        if (!threadObj || threadObj.assignee.trim() !== "" || threadObj.claimedBy.trim() !== "") continue;
      }
      const assigneeTargets = [
        ...(w.assignees ?? []),
        ...(w.assignee ? [w.assignee] : []),
      ]
        .map((a) => a.trim().toLowerCase())
        .filter(Boolean);
      if (assigneeTargets.length > 0) {
        const matchesOwner = assigneeTargets.some(
          (targetActor) =>
            threadObj?.assignee.toLowerCase() === targetActor ||
            threadObj?.claimedBy.toLowerCase() === targetActor,
        );
        if (!matchesOwner) continue;
      }
      const participantTargets = [
        ...(w.participants ?? []),
        ...(w.participant ? [w.participant] : []),
      ]
        .map((a) => a.trim().toLowerCase())
        .filter(Boolean);
      if (participantTargets.length > 0) {
        if (!threadObj || threadObj.status === "completed" || threadObj.status === "canceled") continue;
        const participated = participantTargets.some(
          (targetActor) =>
            threadObj.author.toLowerCase() === targetActor ||
            threadObj.assignee.toLowerCase() === targetActor ||
            threadObj.claimedBy.toLowerCase() === targetActor ||
            Boolean(
              fullThread?.messages.some(
                (m) => m.author.toLowerCase() === targetActor || mentionsHandle(m.body, targetActor),
              ),
            ),
        );
        if (!participated) continue;
      }
      if (w.labels && (!threadObj || !matchesLabelFilter(threadObj.labels, w.labels))) continue;
      const incomingText = `${msgPreview}\n${threadObj?.latestMessage?.body ?? ""}`;
      if (w.mention) {
        if (!mentionsHandle(incomingText, w.mention)) continue;
      }
      if (w.ignoreMentions && w.ignoreMentions.length > 0) {
        if (w.ignoreMentions.some((m) => mentionsHandle(incomingText, m))) continue;
      }
      const targetScope = `${w.targetKind}:${w.target}:${scopeKey}`;
      if (seenTargetsInEvent.has(targetScope)) continue;
      const key =
        event.type === "schedule.fired" ? `${w.name}:${scopeKey}:schedule` : `${w.name}:${scopeKey}`;
      const targetEventKey = `${targetScope}:${event.type}`;
      const cooldownMs = Math.max(5, w.cooldownSec ?? 30) * 1000;
      const lastFired = this.watcherCooldowns.get(key) ?? 0;
      if (now - lastFired < cooldownMs) continue;
      const lastTargetFired = this.watcherTargetCooldowns.get(targetEventKey) ?? 0;
      if (now - lastTargetFired < cooldownMs) continue;

      // Persistent watcher loop breaker: scoped to agent-waking kinds (or explicit maxHops), counting only agent-authored events.
      // Once tripped, stays tripped until a human replies or settles the thread.
      const isAgentWakingKind =
        w.targetKind === "spawn" ||
        w.targetKind === "rex" ||
        w.targetKind === "herdr" ||
        w.targetKind === "capy" ||
        w.targetKind === "xor_agent";
      const breakerEnabled = isAgentWakingKind || w.maxHops !== undefined;
      const isHumanEvent = event.actor.toLowerCase() === this.config.humanActor.toLowerCase();
      if (event.threadId && breakerEnabled && !isHumanEvent) {
        const maxHops = Math.max(2, w.maxHops ?? 8);
        const hopWindowMs = Math.max(60, w.hopWindowSec ?? 1800) * 1000;
        const hopRow = this.db
          .prepare(`SELECT window_start_ms, hop_count, tripped FROM board_watcher_hops WHERE thread_id = ? AND watcher_name = ?`)
          .get(event.threadId, w.name) as { window_start_ms?: number; hop_count?: number; tripped?: number } | undefined;
        // Once tripped, stay tripped until a human resets hops (never auto-clear on window expiry)
        if (hopRow && Boolean(hopRow.tripped)) continue;
        const inWindow = hopRow ? now - Number(hopRow.window_start_ms ?? 0) < hopWindowMs : false;
        const prevCount = inWindow ? Number(hopRow?.hop_count ?? 0) : 0;

        if (prevCount >= maxHops) {
          this.db
            .prepare(
              `INSERT INTO board_watcher_hops (thread_id, watcher_name, window_start_ms, hop_count, last_actor, tripped, updated_at)
               VALUES (?, ?, ?, ?, ?, 1, ?)
               ON CONFLICT(thread_id, watcher_name) DO UPDATE SET tripped = 1, last_actor = excluded.last_actor, updated_at = excluded.updated_at`,
            )
            .run(event.threadId, w.name, inWindow ? Number(hopRow?.window_start_ms ?? now) : now, prevCount, event.actor, now);
          const brEv = this.appendEvent(
            "watcher.loop_broken",
            event.channel,
            event.threadId,
            event.messageId,
            "system",
            { watcher: w.name, hopCount: prevCount, maxHops, lastActor: event.actor },
            now,
          );
          this.scorecardCache = null;
          this.onChange?.(brEv.event);
          if (
            threadObj &&
            (threadObj.status === "open" ||
              threadObj.status === "ready" ||
              threadObj.status === "claimed" ||
              threadObj.status === "verifying")
          ) {
            this.settleTask(event.threadId, {
              action: "hold",
              actor: "system",
              force: true,
              summary: `Paused by loop breaker after ${prevCount} automated turns (watcher: ${w.name}). Reply here to steer or resume.`,
            });
          }
          continue;
        }
        const nextCount = prevCount + 1;
        const winStart = inWindow ? Number(hopRow?.window_start_ms ?? now) : now;
        this.db
          .prepare(
            `INSERT INTO board_watcher_hops (thread_id, watcher_name, window_start_ms, hop_count, last_actor, tripped, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, ?)
             ON CONFLICT(thread_id, watcher_name) DO UPDATE SET window_start_ms = excluded.window_start_ms, hop_count = excluded.hop_count, last_actor = excluded.last_actor, tripped = 0, updated_at = excluded.updated_at`,
          )
          .run(event.threadId, w.name, winStart, nextCount, event.actor, now);
      }

      seenTargetsInEvent.add(targetScope);
      this.watcherCooldowns.set(key, now);
      this.watcherTargetCooldowns.set(targetEventKey, now);
      matched.push({ watcher: w, thread: threadObj });
    }
    return matched;
  }

  scheduleFollowUp(input: {
    threadId: string;
    actor: string;
    prompt: string;
    wakeTarget?: string;
    inSec?: number;
    runAtMs?: number;
    intervalSec?: number;
  }): { ok: boolean; error?: string; schedule?: BoardSchedule } {
    const threadId = this.resolveThreadId(input.threadId);
    const row = this.db.prepare(`SELECT channel FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return { ok: false, error: `Thread ${input.threadId} not found` };

    const now = this.now();
    const id = makeShortId("sch");
    const channel = String(row["channel"]);
    const intervalSec =
      typeof input.intervalSec === "number" && Number.isFinite(input.intervalSec) && input.intervalSec > 0
        ? Math.max(30, Math.floor(input.intervalSec))
        : 0;
    const runAtMs = input.runAtMs ?? now + Math.max(1, input.inSec ?? (intervalSec || 300)) * 1000;
    const wakeTarget = (input.wakeTarget ?? "").trim();

    const localInsSql = `INSERT INTO board_schedules (id, thread_id, channel, actor, prompt, wake_target, run_at_ms, interval_sec, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`;
    const xorInsSql = `INSERT INTO board_schedules (id, thread_id, channel, actor, prompt, wake_target, run_at_ms, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`;
    const actor = input.actor.trim() || "agent";
    const prompt = input.prompt.trim();
    this.db.prepare(localInsSql).run(id, threadId, channel, actor, prompt, wakeTarget, runAtMs, intervalSec, now);
    const ev = this.appendEvent(
      "schedule.created",
      channel,
      threadId,
      "",
      actor,
      { scheduleId: id, runAtMs, wakeTarget, ...(intervalSec > 0 ? { intervalSec } : {}) },
      now,
    );
    this.mirrorBoardOpToXor(
      "board_schedule",
      () => ({
        thread_id: this.resolveThreadId(threadId),
        actor,
        prompt,
        run_at_ms: runAtMs,
        wake_target: wakeTarget,
      }),
      () => [{ sql: xorInsSql, params: [id, this.resolveThreadId(threadId), channel, actor, prompt, wakeTarget, runAtMs, now] }, ev.sqlStmt],
    );
    this.onChange?.(ev.event);

    return {
      ok: true,
      schedule: {
        id,
        threadId,
        channel,
        actor,
        prompt,
        wakeTarget,
        runAtMs,
        ...(intervalSec > 0 ? { intervalSec } : {}),
        status: "pending",
        createdAt: now,
      },
    };
  }

  cancelSchedule(scheduleId: string): { ok: boolean } {
    const info = this.db
      .prepare(`UPDATE board_schedules SET status = 'canceled' WHERE id = ? AND status = 'pending'`)
      .run(scheduleId);
    return { ok: Number(info.changes) > 0 };
  }

  fireDueSchedules(now = this.now()): BoardSchedule[] {
    if (this.isHalted()) return [];
    const due = this.db
      .prepare(`SELECT * FROM board_schedules WHERE status = 'pending' AND run_at_ms <= ? ORDER BY run_at_ms ASC`)
      .all(now) as Record<string, unknown>[];
    if (due.length === 0) return [];

    const fired: BoardSchedule[] = [];
    const firedEvents: BoardEvent[] = [];
    const xorStmts: Array<{ sql: string; params: unknown[] }> = [];
    const updFiredSql = `UPDATE board_schedules SET status = 'fired' WHERE id = ? AND status = 'pending'`;
    const updCancelSql = `UPDATE board_schedules SET status = 'canceled' WHERE id = ? AND status = 'pending'`;
    const updRearmSql = `UPDATE board_schedules SET run_at_ms = ? WHERE id = ? AND status = 'pending'`;
    const updFired = this.db.prepare(updFiredSql);
    const updCancel = this.db.prepare(updCancelSql);
    const updRearm = this.db.prepare(updRearmSql);

    for (const r of due) {
      const intervalSec = Number(r["interval_sec"] ?? 0);
      const tid = String(r["thread_id"]);
      // Auto-cancel schedules whose thread was canceled or deleted
      const thRow = this.db.prepare(`SELECT status FROM board_threads WHERE id = ?`).get(tid) as
        | { status?: string }
        | undefined;
      if (!thRow || thRow.status === "canceled") {
        updCancel.run(String(r["id"]));
        continue;
      }

      const prevRunAt = Number(r["run_at_ms"]);
      const sch: BoardSchedule = {
        id: String(r["id"]),
        threadId: tid,
        channel: String(r["channel"]),
        actor: String(r["actor"]),
        prompt: String(r["prompt"]),
        wakeTarget: String(r["wake_target"] ?? ""),
        runAtMs: prevRunAt,
        ...(intervalSec > 0 ? { intervalSec } : {}),
        status: intervalSec > 0 ? "pending" : "fired",
        createdAt: Number(r["created_at"]),
      };
      if (intervalSec > 0) {
        const stepMs = intervalSec * 1000;
        const steps = Math.max(1, Math.floor((now - prevRunAt) / stepMs) + 1);
        const nextRunAt = prevRunAt + steps * stepMs;
        const info = updRearm.run(nextRunAt, sch.id);
        if (Number(info.changes) === 0) continue;
        sch.runAtMs = nextRunAt;
      } else {
        const info = updFired.run(sch.id);
        if (Number(info.changes) === 0) continue;
        xorStmts.push({ sql: updFiredSql, params: [sch.id] });
      }

      // Post internal follow-up note onto the thread
      const msgId = makeShortId("msg");
      const body = `⏰ Scheduled follow-up (${sch.actor}): ${sch.prompt}`;
      const insMsgSql = `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, 'scheduler', ?, '{}', 1, ?)`;
      this.db.prepare(insMsgSql).run(msgId, sch.threadId, body, now);
      this.db.prepare(`UPDATE board_threads SET updated_at = ? WHERE id = ?`).run(now, sch.threadId);
      xorStmts.push({ sql: insMsgSql, params: [msgId, sch.threadId, body, now] });
      xorStmts.push({ sql: `UPDATE board_threads SET updated_at = ? WHERE id = ?`, params: [now, sch.threadId] });

      const ev = this.appendEvent("schedule.fired", sch.channel, sch.threadId, msgId, "scheduler", {
        scheduleId: sch.id,
        scheduledBy: sch.actor,
        prompt: sch.prompt,
        wakeTarget: sch.wakeTarget,
      }, now);
      xorStmts.push(ev.sqlStmt);
      firedEvents.push(ev.event);

      fired.push(sch);
      const chRow = this.db
        .prepare(`SELECT name, description, mode, auto_dispatch, created_at FROM board_channels WHERE name = ?`)
        .get(sch.channel) as Record<string, unknown> | undefined;
      const channelObj: BoardChannel | null = chRow
        ? {
            name: String(chRow["name"]),
            description: String(chRow["description"] ?? ""),
            mode: String(chRow["mode"] ?? "queue") as BoardChannelMode,
            autoDispatch: Boolean(chRow["auto_dispatch"]),
            createdAt: Number(chRow["created_at"]),
          }
        : null;
      this.onScheduleFired?.(sch, channelObj);
    }

    this.mirrorToXor(xorStmts);
    for (const ev of firedEvents) {
      this.onChange?.(ev);
    }
    return fired;
  }

  getThread(rawThreadId: string): { thread: BoardThread; messages: BoardMessage[] } | null {
    this.expireStaleLeases();
    const threadId = this.resolveThreadId(rawThreadId);
    const row = this.db.prepare(`SELECT * FROM board_threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const msgRows = this.db
      .prepare(`SELECT * FROM board_messages WHERE thread_id = ? ORDER BY created_at ASC`)
      .all(threadId) as Record<string, unknown>[];
    const messages = msgRows.map((m) => this.rowToMessage(m));
    return {
      thread: this.rowToThread(row, messages.length, messages[messages.length - 1]),
      messages,
    };
  }

  recordDeliveryReceipt(input: {
    threadId: string;
    messageId: string;
    targetName: string;
    targetKind: string;
    status: BoardDeliveryReceiptStatus;
    detail?: string;
  }): number | null {
    if (this.stopped || !input.threadId || !input.messageId) return null;
    const threadId = this.resolveThreadId(input.threadId);
    const now = Date.now();
    try {
      const info = this.db
        .prepare(
          `INSERT INTO board_delivery_receipts (thread_id, message_id, target_name, target_kind, status, detail, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          threadId,
          input.messageId,
          input.targetName,
          input.targetKind,
          input.status,
          (input.detail ?? "").slice(0, 240),
          now,
          now,
        );
      return Number(info.lastInsertRowid) || null;
    } catch {
      return null;
    }
  }

  updateDeliveryReceipt(id: number | null, status: BoardDeliveryReceiptStatus, detail?: string): void {
    if (this.stopped || !id) return;
    try {
      this.db
        .prepare(`UPDATE board_delivery_receipts SET status = ?, detail = ?, updated_at = ? WHERE id = ?`)
        .run(status, (detail ?? "").slice(0, 240), Date.now(), id);
    } catch {
      // ignore local receipt update errors
    }
  }

  getThreadDeliveryReceipts(rawThreadId: string): BoardDeliveryReceipt[] {
    if (this.stopped) return [];
    const threadId = this.resolveThreadId(rawThreadId);
    try {
      const rows = this.db
        .prepare(
          `SELECT id, thread_id, message_id, target_name, target_kind, status, detail, created_at, updated_at
           FROM board_delivery_receipts
           WHERE thread_id = ?
           ORDER BY updated_at DESC
           LIMIT 50`,
        )
        .all(threadId) as Record<string, unknown>[];
      return rows.map((r) => ({
        id: Number(r["id"]),
        threadId: String(r["thread_id"]),
        messageId: String(r["message_id"]),
        targetName: String(r["target_name"]),
        targetKind: String(r["target_kind"]),
        status: String(r["status"]) as BoardDeliveryReceiptStatus,
        detail: String(r["detail"] || "") || undefined,
        createdAt: Number(r["created_at"]),
        updatedAt: Number(r["updated_at"]),
      }));
    } catch {
      return [];
    }
  }

  getPendingOutboxMessageIds(rawThreadId: string): string[] {
    if (this.stopped) return [];
    const threadId = this.resolveThreadId(rawThreadId);
    try {
      const rows = this.db
        .prepare(`SELECT local_msg_id FROM board_xor_outbox WHERE local_thread_id = ? AND local_msg_id != ''`)
        .all(threadId) as Array<{ local_msg_id?: string }>;
      return rows.map((r) => String(r.local_msg_id || "")).filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Lists deduplicated actor handles known to the Board (watcher handles, assignees, authors,
   * and recent message participants) for @mention autocomplete. Exposes NO watcher URLs or secrets.
   */
  listKnownActors(): Array<{ handle: string; hasWatcher: boolean; role: string }> {
    const byLower = new Map<string, { handle: string; hasWatcher: boolean; role: string }>();
    const add = (raw: string, hasWatcher: boolean, role: string) => {
      const clean = raw.trim().replace(/^@+/, "");
      if (!clean || clean === "system" || clean === "scheduler") return;
      const key = clean.toLowerCase();
      const prev = byLower.get(key);
      if (!prev) {
        byLower.set(key, { handle: clean, hasWatcher, role });
      } else {
        if (hasWatcher) prev.hasWatcher = true;
        if (prev.role === "participant" && role !== "participant") prev.role = role;
      }
    };

    for (const w of this.config.watchers ?? []) {
      if (w.mention) add(w.mention, true, "watcher");
      if (w.assignee) add(w.assignee, true, "watcher");
      for (const a of w.assignees ?? []) add(a, true, "watcher");
      if (w.participant) add(w.participant, true, "watcher");
      for (const p of w.participants ?? []) add(p, true, "watcher");
    }

    if (!this.stopped) {
      try {
        const rows = this.db
          .prepare(
            `SELECT DISTINCT actor FROM (
               SELECT author AS actor FROM board_threads
               UNION SELECT assignee AS actor FROM board_threads WHERE assignee != ''
               UNION SELECT claimed_by AS actor FROM board_threads WHERE claimed_by != ''
               UNION SELECT author AS actor FROM board_messages ORDER BY 1
             ) WHERE actor != '' LIMIT 100`,
          )
          .all() as Array<{ actor?: string }>;
        for (const r of rows) {
          if (r.actor) add(String(r.actor), false, "participant");
        }
      } catch {
        // ignore query errors
      }
    }

    return [...byLower.values()].sort((a, b) => {
      if (a.hasWatcher !== b.hasWatcher) return a.hasWatcher ? -1 : 1;
      return a.handle.localeCompare(b.handle);
    });
  }

  searchThreads(opts: BoardSearchOptions = {}): BoardSearchResult {
    this.expireStaleLeases();
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (opts.channel) {
      const raw = opts.channel.trim().toLowerCase().replace(/^#+/, "");
      if (raw.endsWith("/")) {
        const prefix = raw.replace(/\/+$/, "");
        where.push("(channel = ? OR channel LIKE ?)");
        params.push(prefix, `${prefix}/%`);
      } else if (raw && raw !== "all") {
        where.push("channel = ?");
        params.push(raw);
      }
    }
    if (opts.kind) {
      where.push("kind = ?");
      params.push(opts.kind);
    }
    if (opts.status === "active") {
      where.push("status IN ('open','ready','claimed','verifying','blocked','held')");
    } else if (opts.status) {
      where.push("status = ?");
      params.push(opts.status);
    }
    if (opts.author?.trim()) {
      where.push("LOWER(author) = ?");
      params.push(opts.author.trim().toLowerCase());
    }
    if (opts.assignee?.trim()) {
      where.push("LOWER(assignee) = ?");
      params.push(opts.assignee.trim().toLowerCase());
    }
    if (opts.claimedBy?.trim()) {
      where.push("LOWER(claimed_by) = ?");
      params.push(opts.claimedBy.trim().toLowerCase());
    }
    if (opts.participant?.trim()) {
      const p = opts.participant.trim().toLowerCase();
      where.push(
        "(LOWER(author) = ? OR LOWER(assignee) = ? OR LOWER(claimed_by) = ? OR EXISTS (SELECT 1 FROM board_messages m WHERE m.thread_id = board_threads.id AND LOWER(m.author) = ?))",
      );
      params.push(p, p, p, p);
    }
    if (opts.q?.trim()) {
      const rawQ = opts.q.trim();
      const escapedLike = `%${rawQ.replace(/[\\%_]/g, "\\$&")}%`;
      const ftsExpr = this.ftsAvailable ? buildFtsMatchExpr(rawQ) : "";

      // Resolve legacy `th_...` aliases (exact, token, or prefix match) to canonical thread IDs
      const aliasTargets = new Set<string>();
      const directResolved = this.resolveThreadId(rawQ);
      if (directResolved !== rawQ) aliasTargets.add(directResolved);
      const qLower = rawQ.toLowerCase();
      const tokens = rawQ.split(/\s+/).filter(Boolean);
      for (const tok of tokens) {
        const res = this.resolveThreadId(tok);
        if (res !== tok) aliasTargets.add(res);
      }
      if (qLower.startsWith("th_") || qLower.startsWith("thr_")) {
        for (const [alias] of this.idAliases.entries()) {
          if (alias.toLowerCase().includes(qLower)) {
            aliasTargets.add(this.resolveThreadId(alias));
          }
        }
      }
      const aliasIds = [...aliasTargets];
      const aliasClause =
        aliasIds.length > 0 ? ` OR id IN (${aliasIds.map(() => "?").join(",")})` : "";

      if (ftsExpr) {
        where.push(
          `(id LIKE ? ESCAPE '\\' OR id IN (SELECT thread_id FROM board_fts WHERE board_fts MATCH ?)${aliasClause})`,
        );
        params.push(escapedLike, ftsExpr, ...aliasIds);
      } else {
        where.push(
          `(id LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR result_summary LIKE ? ESCAPE '\\' OR labels_json LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM board_messages m WHERE m.thread_id = board_threads.id AND m.body LIKE ? ESCAPE '\\')${aliasClause})`,
        );
        params.push(escapedLike, escapedLike, escapedLike, escapedLike, escapedLike, escapedLike, ...aliasIds);
      }
    }

    const limit = Math.max(1, Math.min(200, opts.limit ?? 60));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const effectiveLabel = mergeProductIntoLabelFilter(opts.label, opts.product, opts.products);
    const hasLabelFilter = Boolean(effectiveLabel && Object.keys(effectiveLabel).length > 0);

    const countStmt = this.db.prepare(`SELECT COUNT(*) AS cnt FROM board_messages WHERE thread_id = ?`);
    const latestStmt = this.db.prepare(
      `SELECT * FROM board_messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`,
    );
    const hydrate = (rows: Record<string, unknown>[]): BoardThread[] =>
      rows.map((r) => {
        const id = String(r["id"]);
        const cntRow = countStmt.get(id) as Record<string, unknown> | undefined;
        const latestRow = latestStmt.get(id) as Record<string, unknown> | undefined;
        return this.rowToThread(r, Number(cntRow?.["cnt"] ?? 0), latestRow ? this.rowToMessage(latestRow) : undefined);
      });

    if (!hasLabelFilter) {
      const totalRow = this.db
        .prepare(`SELECT COUNT(*) AS c FROM board_threads ${clause}`)
        .get(...params) as { c?: number } | undefined;
      const total = Number(totalRow?.c ?? 0);
      const rows = this.db
        .prepare(`SELECT * FROM board_threads ${clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as Record<string, unknown>[];
      const threads = hydrate(rows);
      return {
        threads,
        total,
        offset,
        hasMore: offset + threads.length < total,
      };
    }

    // Label filter present: scan only compact (id, labels_json) pairs in order, then hydrate the exact page
    const candidates = this.db
      .prepare(`SELECT id, labels_json FROM board_threads ${clause} ORDER BY updated_at DESC`)
      .all(...params) as Array<{ id: string; labels_json: string }>;
    const matchedIds: string[] = [];
    for (const c of candidates) {
      const parsedLabels = safeJsonParse<Record<string, string>>(c.labels_json, {});
      if (matchesLabelFilter(parsedLabels, effectiveLabel)) {
        matchedIds.push(String(c.id));
      }
    }
    const total = matchedIds.length;
    const pageIds = matchedIds.slice(offset, offset + limit);
    if (pageIds.length === 0) {
      return { threads: [], total, offset, hasMore: false };
    }
    const placeholders = pageIds.map(() => "?").join(",");
    const rowMap = new Map<string, Record<string, unknown>>();
    const fetched = this.db
      .prepare(`SELECT * FROM board_threads WHERE id IN (${placeholders})`)
      .all(...pageIds) as Record<string, unknown>[];
    for (const r of fetched) rowMap.set(String(r["id"]), r);
    const orderedRows = pageIds.map((id) => rowMap.get(id)).filter((r): r is Record<string, unknown> => Boolean(r));
    const threads = hydrate(orderedRows);
    return {
      threads,
      total,
      offset,
      hasMore: offset + threads.length < total,
    };
  }

  listThreads(opts: BoardSearchOptions = {}): BoardThread[] {
    return this.searchThreads(opts).threads;
  }

  readEvents(opts: { sinceCursor?: number; channel?: string; limit?: number } = {}): BoardEvent[] {
    const since = Math.max(0, Math.floor(opts.sinceCursor ?? 0));
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const rawChan = opts.channel?.trim().toLowerCase().replace(/^#+/, "");
    let rows: Record<string, unknown>[];
    if (rawChan && rawChan !== "all") {
      rows = this.db
        .prepare(`SELECT * FROM board_events WHERE cursor > ? AND channel = ? ORDER BY cursor ASC LIMIT ?`)
        .all(since, rawChan, limit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare(`SELECT * FROM board_events WHERE cursor > ? ORDER BY cursor ASC LIMIT ?`)
        .all(since, limit) as Record<string, unknown>[];
    }
    return rows.map((r) => {
      const rawTid = String(r["thread_id"] ?? "");
      return {
        cursor: Number(r["cursor"]),
        type: String(r["type"]),
        channel: String(r["channel"]),
        threadId: rawTid ? this.resolveThreadId(rawTid) : "",
        messageId: String(r["message_id"] ?? ""),
        actor: String(r["actor"]),
        payload: safeJsonParse<Record<string, unknown>>(r["payload_json"], {}),
        createdAt: Number(r["created_at"]),
      };
    });
  }

  getLatestCursor(): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(cursor), 0) AS c FROM board_events`).get() as
      | Record<string, unknown>
      | undefined;
    return Number(row?.["c"] ?? 0);
  }

  private getLocalCounts(): { threads: number; messages: number } {
    if (this.stopped) return { threads: 0, messages: 0 };
    try {
      const th = this.db.prepare(`SELECT COUNT(*) AS c FROM board_threads`).get() as { c?: number } | undefined;
      const ms = this.db.prepare(`SELECT COUNT(*) AS c FROM board_messages`).get() as { c?: number } | undefined;
      return { threads: Number(th?.c ?? 0), messages: Number(ms?.c ?? 0) };
    } catch {
      return { threads: 0, messages: 0 };
    }
  }

  hasRecentMessageWithBody(rawThreadId: string, author: string, body: string, windowMs: number, nowMs = Date.now()): boolean {
    if (this.stopped) return false;
    const threadId = this.resolveThreadId(rawThreadId);
    const minCreatedAt = Math.max(0, nowMs - Math.max(0, windowMs));
    try {
      const row = this.db
        .prepare(
          `SELECT 1 FROM board_messages
           WHERE thread_id = ? AND author = ? AND body = ? AND created_at >= ?
           LIMIT 1`,
        )
        .get(threadId, author.trim(), body.trim(), minCreatedAt);
      return Boolean(row);
    } catch {
      return false;
    }
  }

  getSyncStatus(): BoardSyncStatus {
    const counts = this.getLocalCounts();
    return {
      backendActive: this.backendActive,
      backendConfigured: this.config.backend as BoardBackendKind,
      xorProject: this.backendActive === "xor" ? this.config.xorProject : undefined,
      xorDb: this.backendActive === "xor" ? this.config.xorDb : undefined,
      xorStreamConnected: this.xorStreamConnected,
      localCursor: this.getLatestCursor(),
      xorLastCursor: this.xorLastCursor,
      outboxPending: this.getPendingOutboxCount(),
      localThreadCount: counts.threads,
      localMessageCount: counts.messages,
      reconcileDiffCount: this.reconcileDiffCount ?? null,
      reconcileRepaired: this.reconcileRepaired,
      reconcileAt: this.reconcileAt ?? null,
      reconcileError: this.reconcileError ?? null,
      xorSyncedAt: this.xorSyncedAt ?? null,
      xorError: this.xorError ?? null,
      writerLocked: this.hasWriterLock(),
      writerPid: this.writerLockHolderPid,
    };
  }

  getSnapshot(): BoardSnapshot {
    this.expireStaleLeases();
    const recentEvRows = this.db
      .prepare(`SELECT * FROM board_events ORDER BY cursor DESC LIMIT 30`)
      .all() as Record<string, unknown>[];
    const recentEvents: BoardEvent[] = recentEvRows.map((r) => ({
      cursor: Number(r["cursor"]),
      type: String(r["type"]),
      channel: String(r["channel"]),
      threadId: String(r["thread_id"] ?? ""),
      messageId: String(r["message_id"] ?? ""),
      actor: String(r["actor"]),
      payload: safeJsonParse<Record<string, unknown>>(r["payload_json"], {}),
      createdAt: Number(r["created_at"]),
    }));

    const schRows = this.db
      .prepare(`SELECT * FROM board_schedules WHERE status = 'pending' ORDER BY run_at_ms ASC LIMIT 20`)
      .all() as Record<string, unknown>[];
    const pendingSchedules: BoardSchedule[] = schRows.map((r) => ({
      id: String(r["id"]),
      threadId: String(r["thread_id"]),
      channel: String(r["channel"]),
      actor: String(r["actor"]),
      prompt: String(r["prompt"]),
      wakeTarget: String(r["wake_target"] ?? ""),
      runAtMs: Number(r["run_at_ms"]),
      status: "pending",
      createdAt: Number(r["created_at"]),
    }));

    const counts = this.getLocalCounts();
    const halt = this.getHaltState();
    return {
      enabled: this.config.enabled,
      backendActive: this.backendActive,
      backendConfigured: this.config.backend as BoardBackendKind,
      xorProject: this.backendActive === "xor" ? this.config.xorProject : undefined,
      xorDb: this.backendActive === "xor" ? this.config.xorDb : undefined,
      xorStreamConnected: this.xorStreamConnected,
      xorSyncedAt: this.xorSyncedAt,
      xorError: this.xorError,
      cursor: this.getLatestCursor(),
      xorLastCursor: this.xorLastCursor,
      outboxPending: this.getPendingOutboxCount(),
      reconcileDiffCount: this.reconcileDiffCount,
      reconcileRepaired: this.reconcileRepaired,
      reconcileAt: this.reconcileAt,
      reconcileError: this.reconcileError,
      localThreadCount: counts.threads,
      localMessageCount: counts.messages,
      writerLocked: this.hasWriterLock(),
      writerPid: this.writerLockHolderPid ?? undefined,
      halted: halt.halted,
      haltedAt: halt.haltedAt,
      haltedBy: halt.haltedBy,
      haltReason: halt.reason,
      autopilotEnabled: Boolean(this.config.autopilot?.enabled),
      autopilotMode: this.config.autopilot?.mode ?? "propose",
      scorecard: this.getAutopilotScorecard(),
      dispatchDecisions: this.getDispatchDecisions(),
      activeOverlaps: this.detectActiveOverlaps(),
      channels: this.listChannels(),
      threads: this.listThreads({ limit: 80 }),
      recentEvents,
      pendingSchedules,
      owners: this.getOwners(),
    };
  }

  getAttentionItems(host: string): AttentionItem[] {
    if (!this.config.enabled) return [];
    const items: AttentionItem[] = [];
    const threads = this.listThreads({ status: "active", limit: 40 });
    const humanTag = `@${this.config.humanActor.toLowerCase()}`;

    for (const t of threads) {
      if (t.status === "held") {
        items.push({
          id: `board-held:${t.id}`,
          severity: "high",
          category: "custom",
          title: `[#${t.channel}] Held for review: ${t.title}`,
          subtitle: t.resultSummary || t.latestMessage?.body.slice(0, 90) || `by ${t.author}`,
          host,
          pluginId: "board",
          sinceMs: t.updatedAt,
        });
      } else if (t.kind === "proposal" && t.status === "open") {
        items.push({
          id: `board-proposal:${t.id}`,
          severity: "normal",
          category: "custom",
          title: `[#${t.channel}] Proposal: ${t.title}`,
          subtitle: `by ${t.author} · Open BOARD tab to approve into a task`,
          host,
          pluginId: "board",
          sinceMs: t.updatedAt,
        });
      } else if (
        t.latestMessage &&
        t.latestMessage.author.toLowerCase() !== this.config.humanActor.toLowerCase() &&
        t.latestMessage.body.toLowerCase().includes(humanTag)
      ) {
        items.push({
          id: `board-mention:${t.latestMessage.id}`,
          severity: "high",
          category: "custom",
          title: `[#${t.channel}] ${t.latestMessage.author} mentioned you: ${t.title}`,
          subtitle: t.latestMessage.body.slice(0, 100),
          host,
          pluginId: "board",
          sinceMs: t.latestMessage.createdAt,
        });
      }
    }
    return items.slice(0, 8);
  }
}
