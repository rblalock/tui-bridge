import type {
  BoardMessage,
  BoardThread,
  BoardThreadKind,
  BoardThreadStatus,
  BoardThymerConfig,
} from "@tui-bridge/sdk";
import type { BoardEngine, SettleAction } from "./board.ts";

export interface ThymerSyncStatus {
  enabled: boolean;
  connected: boolean;
  mcpUrl: string;
  collection: string;
  workspaceGuid?: string;
  collectionGuid?: string;
  syncedCount: number;
  lastSyncAt?: number;
  lastError?: string;
}

export interface ThymerSyncRunResult {
  ok: boolean;
  created: number;
  updated: number;
  appendedMessages: number;
  settledFromThymer: number;
  trashed: number;
  error?: string;
}

interface ThymerWorkspaceInfo {
  guid: string;
  name?: string;
  is_focused?: boolean;
  mcp_access?: string;
}

interface ThymerCollectionInfo {
  guid: string;
  name: string;
  type?: string;
}

interface ThymerRecordInfo {
  guid: string;
  name?: string;
  properties?: Record<string, unknown>;
}

const STATUS_TO_LABEL: Record<BoardThreadStatus, string> = {
  open: "Open",
  ready: "Ready",
  claimed: "Claimed",
  held: "Held",
  blocked: "Blocked",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

const LABEL_TO_STATUS: Record<string, BoardThreadStatus> = {
  open: "open",
  ready: "ready",
  claimed: "claimed",
  held: "held",
  blocked: "blocked",
  completed: "completed",
  done: "completed",
  failed: "failed",
  canceled: "canceled",
  cancelled: "canceled",
};

const KIND_TO_LABEL: Record<BoardThreadKind, string> = {
  task: "Task",
  proposal: "Proposal",
  discussion: "Discussion",
};

/**
 * Extracts a plain string value from a Thymer MCP record property.
 * Thymer MCP returns either raw values or `[type, payload]` tuples (e.g. `["text", "thr_123"]`,
 * `["choice", "Ready"]`, `["choice", { label: "Ready" }]`, `["number", 5]`).
 */
export function extractThymerPropertyString(
  raw: unknown,
  choiceIdToLabel?: ReadonlyMap<string, string>,
): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return choiceIdToLabel?.get(trimmed) ?? trimmed;
  }
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  if (Array.isArray(raw)) {
    if (raw.length === 2 && typeof raw[0] === "string") {
      return extractThymerPropertyString(raw[1], choiceIdToLabel);
    }
    return raw.map((x) => extractThymerPropertyString(x, choiceIdToLabel)).filter(Boolean).join(", ");
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of ["label", "value", "text", "url", "href", "formatted", "d", "name"]) {
      if (typeof obj[key] === "string" && obj[key].trim()) {
        const val = obj[key].trim();
        return choiceIdToLabel?.get(val) ?? val;
      }
    }
  }
  return "";
}

/**
 * Maps a Thymer Kanban status column change to a BoardEngine settle action.
 */
export function mapThymerStatusToSettleAction(
  currentStatus: BoardThreadStatus,
  nextStatus: BoardThreadStatus,
): SettleAction | null {
  if (currentStatus === nextStatus) return null;
  switch (nextStatus) {
    case "completed":
      return "complete";
    case "held":
      return "hold";
    case "failed":
      return "fail";
    case "canceled":
      return "cancel";
    case "ready":
    case "open":
      return currentStatus === "claimed" ? "release" : "reopen";
    default:
      return null;
  }
}

function formatIsoShort(ms: number): string {
  try {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  } catch {
    return "";
  }
}

export function formatThreadMessageMarkdown(msg: BoardMessage): string {
  const ts = formatIsoShort(msg.createdAt);
  const body = (msg.body || "").trim();
  const header = `**${msg.author}** · _${ts}_`;
  if (!body) return header;
  return `${header}\n\n${body}`;
}

export function buildThreadProperties(thread: BoardThread): Record<string, string | number> {
  const project =
    thread.labels["project"] ||
    thread.labels["product"] ||
    thread.labels["area"] ||
    "";
  return {
    "Thread ID": thread.id,
    Channel: thread.channel,
    Kind: KIND_TO_LABEL[thread.kind] ?? "Discussion",
    Status: STATUS_TO_LABEL[thread.status] ?? "Open",
    Assignee: thread.assignee || "",
    "Claimed By": thread.claimedBy || "",
    Author: thread.author || "",
    Priority: thread.priority,
    Project: project,
    "External Ref": thread.externalRef || "",
    Messages: thread.messageCount ?? 0,
    Updated: new Date(thread.updatedAt).toISOString(),
  };
}

function parseMcpResponseText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  // Streamable HTTP may return SSE ("event: message\ndata: {...}\n\n") or plain JSON
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  for (let i = dataLines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(dataLines[i]!);
    } catch {
      // try previous line
    }
  }
  throw new Error(`Unparseable MCP response: ${trimmed.slice(0, 160)}`);
}

/**
 * Lightweight zero-dependency Streamable HTTP MCP client for local Thymer Desktop MCP.
 */
export class ThymerMcpClient {
  private readonly url: string;
  private readonly organization?: string;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(url: string, organization?: string) {
    this.url = url;
    this.organization = organization;
  }

  resetSession(): void {
    this.sessionId = null;
  }

  private async ensureSession(): Promise<string | null> {
    if (this.sessionId) return this.sessionId;
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "tui-bridge-thymer-sync", version: "1.0.0" },
        },
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      throw new Error(`Thymer MCP initialize failed (${res.status})`);
    }
    const sid = res.headers.get("mcp-session-id");
    // Drain body so connection returns cleanly to pool
    await res.text().catch(() => "");
    this.sessionId = sid || null;
    return this.sessionId;
  }

  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
    retried = false,
  ): Promise<T> {
    const sid = await this.ensureSession();
    const payloadArgs = this.organization ? { ...args, organization: this.organization } : args;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (sid) headers["Mcp-Session-Id"] = sid;

    const res = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: { name, arguments: payloadArgs },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if ((res.status === 400 || res.status === 404) && !retried) {
      await res.text().catch(() => "");
      this.sessionId = null;
      return this.callTool<T>(name, args, true);
    }

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`Thymer MCP ${name} HTTP ${res.status}: ${rawText.slice(0, 180)}`);
    }

    const envelope = parseMcpResponseText(rawText) as {
      error?: { message?: string };
      result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
    };

    if (envelope?.error) {
      const msg = envelope.error.message || "Unknown MCP error";
      if (!retried && /session/i.test(msg)) {
        this.sessionId = null;
        return this.callTool<T>(name, args, true);
      }
      throw new Error(`Thymer MCP ${name}: ${msg}`);
    }

    const text = envelope?.result?.content?.find((c) => typeof c.text === "string")?.text ?? "";
    if (envelope?.result?.isError) {
      throw new Error(`Thymer MCP ${name}: ${text || "Tool returned error"}`);
    }

    if (!text.trim()) return {} as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as unknown as T;
    }
  }
}

/**
 * Two-way Coordination Board <-> Thymer native Collection sync engine.
 * - Syncs active + recent completed Board threads into a native Thymer collection (default "Board").
 * - Appends new thread messages as Markdown without overwriting user notes added in Thymer.
 * - Detects Kanban status drags in Thymer and settles them back to BoardEngine cleanly.
 * - Gracefully idles when Thymer Desktop isn't running.
 */
export class ThymerBoardSync {
  private readonly board: BoardEngine;
  private readonly config: BoardThymerConfig;
  private readonly client: ThymerMcpClient;
  private readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
  private pollTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;
  private stopped = false;
  private inFlight = false;
  private rerunRequested = false;

  private connected = false;
  private workspaceGuid?: string;
  private collectionGuid?: string;
  private choiceIdToLabel = new Map<string, string>();
  private syncedCount = 0;
  private lastSyncAt?: number;
  private lastError?: string;

  constructor(
    board: BoardEngine,
    config: BoardThymerConfig,
    opts?: { onLog?: (level: "info" | "warn" | "error", msg: string) => void },
  ) {
    this.board = board;
    this.config = config;
    this.client = new ThymerMcpClient(config.mcpUrl, config.organization);
    this.onLog = opts?.onLog;
    this.workspaceGuid = config.workspace;
  }

  getStatus(): ThymerSyncStatus {
    return {
      enabled: this.config.enabled,
      connected: this.connected,
      mcpUrl: this.config.mcpUrl,
      collection: this.config.collection,
      workspaceGuid: this.workspaceGuid,
      collectionGuid: this.collectionGuid,
      syncedCount: this.syncedCount,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
    };
  }

  start(): void {
    if (!this.config.enabled || this.stopped) return;
    // Initial sync shortly after startup so BoardEngine finishes XOR reconciliation first
    this.scheduleSync(1500);
    this.pollTimer = setInterval(() => {
      void this.syncNow();
    }, this.config.syncIntervalMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
  }

  scheduleSync(delayMs = 1500): void {
    if (!this.config.enabled || this.stopped) return;
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.syncNow();
    }, delayMs);
    this.debounceTimer.unref?.();
  }

  private async resolveTarget(): Promise<{ workspace: string; collection: string }> {
    let ws = this.workspaceGuid;
    if (!ws) {
      const data = await this.client.callTool<{
        workspaces?: ThymerWorkspaceInfo[];
        active_workspace_guid?: string;
      }>("list_workspaces", {});
      const list = Array.isArray(data.workspaces) ? data.workspaces : [];
      const active =
        list.find((w) => w.guid === data.active_workspace_guid && w.mcp_access === "readwrite") ||
        list.find((w) => w.is_focused && w.mcp_access === "readwrite") ||
        list.find((w) => w.mcp_access === "readwrite") ||
        list[0];
      if (!active?.guid) {
        throw new Error("No Thymer workspace with MCP access found");
      }
      ws = active.guid;
      this.workspaceGuid = ws;
    }

    let col = this.collectionGuid;
    if (!col) {
      const data = await this.client.callTool<{ collections?: ThymerCollectionInfo[] }>(
        "list_collections",
        { workspace: ws },
      );
      const list = Array.isArray(data.collections) ? data.collections : [];
      const target = this.config.collection.trim().toLowerCase();
      const found =
        list.find((c) => c.guid === this.config.collection) ||
        list.find((c) => c.name.trim().toLowerCase() === target);
      if (!found?.guid) {
        throw new Error(`Thymer collection "${this.config.collection}" not found`);
      }
      col = found.guid;
      this.collectionGuid = col;
      // Load choice option ID -> label map so choice properties diff & reverse-sync accurately
      try {
        const cfgResp = await this.client.callTool<{
          config?: string | { fields?: Array<{ choices?: Array<{ id?: string; label?: string }> }> };
        }>("get_collection_config_json", { workspace: ws, collection: col });
        const parsedCfg =
          typeof cfgResp.config === "string"
            ? (JSON.parse(cfgResp.config) as { fields?: Array<{ choices?: Array<{ id?: string; label?: string }> }> })
            : cfgResp.config;
        const map = new Map<string, string>();
        for (const field of parsedCfg?.fields ?? []) {
          for (const ch of field.choices ?? []) {
            if (typeof ch.id === "string" && typeof ch.label === "string" && ch.id && ch.label) {
              map.set(ch.id, ch.label);
            }
          }
        }
        this.choiceIdToLabel = map;
      } catch {
        // Optional — if older MCP doesn't expose config, fall back to raw labels
      }
    }

    return { workspace: ws, collection: col };
  }

  private selectThreadsToSync(): BoardThread[] {
    const active = this.board.listThreads({ status: "active", limit: 200 });
    const seen = new Set(active.map((t) => t.id));
    const combined = [...active];

    if (this.config.syncCompletedLimit > 0) {
      const recent = this.board.listThreads({ limit: 200 + this.config.syncCompletedLimit });
      let added = 0;
      for (const t of recent) {
        if (seen.has(t.id)) continue;
        combined.push(t);
        seen.add(t.id);
        added++;
        if (added >= this.config.syncCompletedLimit) break;
      }
    }
    return combined;
  }

  async syncNow(): Promise<ThymerSyncRunResult> {
    if (!this.config.enabled || this.stopped) {
      return {
        ok: false,
        created: 0,
        updated: 0,
        appendedMessages: 0,
        settledFromThymer: 0,
        trashed: 0,
        error: "Thymer sync disabled",
      };
    }

    if (this.inFlight) {
      this.rerunRequested = true;
      return {
        ok: true,
        created: 0,
        updated: 0,
        appendedMessages: 0,
        settledFromThymer: 0,
        trashed: 0,
      };
    }

    this.inFlight = true;
    const stats: ThymerSyncRunResult = {
      ok: true,
      created: 0,
      updated: 0,
      appendedMessages: 0,
      settledFromThymer: 0,
      trashed: 0,
    };

    try {
      const { workspace, collection } = await this.resolveTarget();
      const listed = await this.client.callTool<{ records?: ThymerRecordInfo[] }>("list_records", {
        workspace,
        collection,
        limit: 500,
      });

      const records = Array.isArray(listed.records) ? listed.records : [];
      const byThreadId = new Map<string, ThymerRecordInfo>();
      const byGuid = new Map<string, ThymerRecordInfo>();
      for (const rec of records) {
        if (!rec.guid) continue;
        byGuid.set(rec.guid, rec);
        const tid = extractThymerPropertyString(rec.properties?.["Thread ID"]);
        if (tid) byThreadId.set(tid, rec);
      }

      const threads = this.selectThreadsToSync();
      const humanActor = this.board.config.humanActor || "human";

      for (const initialThread of threads) {
        if (this.stopped) break;
        let thread = initialThread;
        const metaRecGuid = this.board.getSyncMeta(`thymer_rec:${thread.id}`);
        const existing = byThreadId.get(thread.id) ?? (metaRecGuid ? byGuid.get(metaRecGuid) : undefined);

        if (existing) {
          // 1. Reverse Kanban sync: did user drag Status in Thymer while Board stayed unchanged?
          const lastSyncedStatus = this.board.getSyncMeta(`thymer_status:${thread.id}`) as
            | BoardThreadStatus
            | null;
          const thymerStatusRaw = extractThymerPropertyString(
            existing.properties?.["Status"],
            this.choiceIdToLabel,
          ).toLowerCase();
          const thymerStatus = LABEL_TO_STATUS[thymerStatusRaw];
          if (
            thymerStatus &&
            lastSyncedStatus &&
            thymerStatus !== lastSyncedStatus &&
            thread.status === lastSyncedStatus
          ) {
            const settleAction = mapThymerStatusToSettleAction(thread.status, thymerStatus);
            if (settleAction) {
              const res = this.board.settleTask(thread.id, {
                action: settleAction,
                actor: humanActor,
                summary: `Status updated to ${STATUS_TO_LABEL[thymerStatus]} from Thymer Board`,
              });
              if (res.ok && res.thread) {
                thread = res.thread;
                stats.settledFromThymer++;
              }
            }
          }

          // 2. Forward title & property sync (fingerprinted so list_records partial projections never churn writes)
          let changed = false;
          const desiredProps = buildThreadProperties(thread);
          const { Updated: _ignoredUpdated, ...stableProps } = desiredProps;
          const fingerprint = JSON.stringify({ title: thread.title.trim(), props: stableProps });
          const lastFingerprint = this.board.getSyncMeta(`thymer_hash:${thread.id}`);

          if (lastFingerprint !== fingerprint) {
            if ((existing.name || "").trim() !== thread.title.trim()) {
              await this.client.callTool("update_record", {
                workspace,
                record: existing.guid,
                title: thread.title,
              });
              changed = true;
            }

            const existingHasProp = (name: string) =>
              existing.properties != null && Object.prototype.hasOwnProperty.call(existing.properties, name);

            for (const [propName, desiredVal] of Object.entries(stableProps)) {
              const desiredStr = String(desiredVal ?? "");
              if (existingHasProp(propName)) {
                const currentVal = extractThymerPropertyString(existing.properties?.[propName], this.choiceIdToLabel);
                if (currentVal.toLowerCase() === desiredStr.toLowerCase()) continue;
              } else if (!desiredStr && lastFingerprint === null) {
                continue;
              }
              await this.client.callTool("update_record_property", {
                workspace,
                record: existing.guid,
                property: propName,
                value: desiredStr,
              });
              changed = true;
            }
          }

          // 3. Append any new thread messages cleanly (never overwriting user notes in Thymer)
          const full = this.board.getThread(thread.id);
          const messages = full?.messages ?? [];
          const lastSyncedMsgId = this.board.getSyncMeta(`thymer_last_msg:${thread.id}`);
          let newMessages: BoardMessage[] = [];
          if (!lastSyncedMsgId) {
            newMessages = messages;
          } else {
            const idx = messages.findIndex((m) => m.id === lastSyncedMsgId);
            newMessages = idx >= 0 ? messages.slice(idx + 1) : [];
          }

          if (newMessages.length > 0) {
            const md = newMessages.map(formatThreadMessageMarkdown).join("\n\n---\n\n");
            await this.client.callTool("insert_markdown", {
              workspace,
              record: existing.guid,
              markdown: md,
            });
            stats.appendedMessages += newMessages.length;
            changed = true;
          }

          if (changed) {
            await this.client
              .callTool("update_record_property", {
                workspace,
                record: existing.guid,
                property: "Updated",
                value: desiredProps["Updated"],
              })
              .catch(() => {});
            stats.updated++;
          }

          this.board.setSyncMeta(`thymer_rec:${thread.id}`, existing.guid);
          this.board.setSyncMeta(`thymer_status:${thread.id}`, thread.status);
          this.board.setSyncMeta(`thymer_hash:${thread.id}`, fingerprint);
          const newestMsg = messages[messages.length - 1];
          if (newestMsg) {
            this.board.setSyncMeta(`thymer_last_msg:${thread.id}`, newestMsg.id);
          }
        } else {
          // Create new record in Thymer Board collection
          const desiredProps = buildThreadProperties(thread);
          const stringProps: Record<string, string> = {};
          for (const [k, v] of Object.entries(desiredProps)) {
            if (v !== "" && v !== undefined && v !== null) {
              stringProps[k] = String(v);
            }
          }
          const created = await this.client.callTool<{ guid?: string; record_guid?: string }>(
            "create_record",
            {
              workspace,
              collection,
              title: thread.title,
              properties: stringProps,
            },
          );
          const recGuid = created.guid || created.record_guid;
          if (recGuid) {
            const full = this.board.getThread(thread.id);
            const messages = full?.messages ?? [];
            const headerLines = [
              `> **#${thread.channel}** · ${KIND_TO_LABEL[thread.kind]} · \`${thread.id}\``,
              thread.externalRef ? `> Ref: ${thread.externalRef}` : "",
            ].filter(Boolean);
            const parts = [headerLines.join("\n"), ...messages.map(formatThreadMessageMarkdown)];
            await this.client.callTool("insert_markdown", {
              workspace,
              record: recGuid,
              markdown: parts.join("\n\n---\n\n"),
            });
            this.board.setSyncMeta(`thymer_rec:${thread.id}`, recGuid);
            this.board.setSyncMeta(`thymer_status:${thread.id}`, thread.status);
            const { Updated: _u, ...stableCreated } = desiredProps;
            this.board.setSyncMeta(
              `thymer_hash:${thread.id}`,
              JSON.stringify({ title: thread.title.trim(), props: stableCreated }),
            );
            const newestMsg = messages[messages.length - 1];
            if (newestMsg) {
              this.board.setSyncMeta(`thymer_last_msg:${thread.id}`, newestMsg.id);
            }
            stats.created++;
          }
        }
      }

      // 4. Trash Thymer records for Board threads that were deleted locally/remotely
      const tracked = this.board.listSyncMeta("thymer_rec:");
      for (const entry of tracked) {
        if (this.stopped) break;
        const threadId = entry.key.slice("thymer_rec:".length);
        if (!threadId) continue;
        if (this.board.getThread(threadId)) continue;
        if (byGuid.has(entry.value)) {
          await this.client
            .callTool("trash_record", { workspace, record: entry.value })
            .catch(() => {});
          stats.trashed++;
        }
        this.board.deleteSyncMeta(`thymer_rec:${threadId}`);
        this.board.deleteSyncMeta(`thymer_status:${threadId}`);
        this.board.deleteSyncMeta(`thymer_hash:${threadId}`);
        this.board.deleteSyncMeta(`thymer_last_msg:${threadId}`);
      }

      this.connected = true;
      this.syncedCount = threads.length;
      this.lastSyncAt = Date.now();
      this.lastError = undefined;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.connected = false;
      this.lastError = msg;
      this.collectionGuid = undefined; // re-resolve on next attempt in case collection was created later
      stats.ok = false;
      stats.error = msg;
      this.onLog?.("warn", `Thymer sync failed: ${msg}`);
    } finally {
      this.inFlight = false;
      if (this.rerunRequested && !this.stopped) {
        this.rerunRequested = false;
        this.scheduleSync(500);
      }
    }

    return stats;
  }
}
