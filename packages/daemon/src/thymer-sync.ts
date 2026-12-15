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
  spacesCollectionGuid?: string;
  memoryCollectionGuid?: string;
  syncedCount: number;
  memorySyncedCount: number;
  lastSyncAt?: number;
  lastError?: string;
}

export interface ThymerSyncRunResult {
  ok: boolean;
  created: number;
  updated: number;
  appendedMessages: number;
  settledFromThymer: number;
  sourceTasksUpdated: number;
  trashed: number;
  memoryCreated: number;
  memoryPushedToXor: number;
  error?: string;
}

export interface SharedMemoryNote {
  id: number;
  created_at?: string;
  agent?: string;
  topic?: string;
  kind?: string;
  subject: string;
  body: string;
  tags?: string | null;
  superseded_by?: number | null;
}

export interface SharedMemoryTransport {
  listNotes(limit: number): Promise<SharedMemoryNote[]>;
  saveNote(input: {
    requestId: string;
    agent: string;
    topic: string;
    kind: string;
    subject: string;
    body: string;
    supersedesId?: number;
  }): Promise<{ ok: boolean; id?: number; error?: string }>;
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
  modified?: number;
  properties?: Record<string, unknown>;
}

interface ThymerLineItemInfo {
  guid?: string;
  type?: string;
  text?: string;
  children?: ThymerLineItemInfo[];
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

export function mapBoardStatusToThymerTaskStatus(
  status: BoardThreadStatus,
): "started" | "waiting" | "blocked" | "done" | "canceled" | "alert" | null {
  switch (status) {
    case "claimed":
      return "started";
    case "held":
      return "waiting";
    case "blocked":
      return "blocked";
    case "completed":
      return "done";
    case "canceled":
      return "canceled";
    case "failed":
      return "alert";
    default:
      return null;
  }
}

export function normalizeSlugKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * Matches a list of candidate names (project label, channel, assignee prefix, topic, title words)
 * against a Thymer Spaces collection index (`normalizedName -> recordGuid`).
 */
export function matchSpaceGuid(
  candidates: string[],
  spaceIndex: ReadonlyMap<string, string>,
): string | null {
  if (spaceIndex.size === 0) return null;
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizeSlugKey(raw);
    if (!norm || norm.length < 2) continue;
    const direct = spaceIndex.get(norm);
    if (direct) return direct;
    // Strip common bot suffixes ("spb-bot" -> "spb", "t3-superjetty" -> "superjetty")
    const stripped = norm.replace(/bot$/, "").replace(/^t3/, "");
    if (stripped && stripped.length >= 2) {
      const hit = spaceIndex.get(stripped);
      if (hit) return hit;
    }
  }
  return null;
}

export function flattenThymerLineItemsToMarkdown(items: ThymerLineItemInfo[]): string {
  const lines: string[] = [];
  const walk = (list: ThymerLineItemInfo[], depth: number) => {
    for (const item of list) {
      if (!item) continue;
      if (item.type === "hr") {
        lines.push("---");
        continue;
      }
      const txt = String(item.text ?? "").trimEnd();
      if (txt) {
        const indent = depth > 0 ? "  ".repeat(depth) : "";
        if (item.type === "ulist") lines.push(`${indent}- ${txt}`);
        else if (item.type === "task") lines.push(`${indent}- [ ] ${txt}`);
        else if (item.type === "heading") lines.push(`## ${txt}`);
        else if (item.type === "quote") lines.push(`> ${txt}`);
        else lines.push(`${indent}${txt}`);
      }
      if (Array.isArray(item.children) && item.children.length > 0) {
        walk(item.children, depth + 1);
      }
    }
  };
  walk(items, 0);
  return lines.join("\n").trim();
}

export function createHttpXorMemoryTransport(
  baseUrl: string,
  apiKey: string,
  project = "shared",
  database = "memory",
): SharedMemoryTransport {
  const cleanBase = baseUrl.replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  return {
    async listNotes(limit) {
      const collected: SharedMemoryNote[] = [];
      const seen = new Set<number>();
      let beforeId: number | undefined;
      for (let page = 0; page < 6 && collected.length < limit; page++) {
        const remaining = limit - collected.length;
        const resp = await fetch(`${cleanBase}/v1/sql_read`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            project,
            database,
            op: "notes_list",
            limit: Math.min(remaining, 50),
            ...(beforeId ? { before_id: beforeId } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!resp.ok) throw new Error(`XOR notes_list HTTP ${resp.status}`);
        const json = (await resp.json()) as Record<string, unknown>;
        const untrusted = (json["untrusted_content"] as Record<string, unknown> | undefined) ?? undefined;
        const untrustedData = (untrusted?.["data"] as Record<string, unknown> | undefined) ?? undefined;
        const dataObj = (json["data"] as Record<string, unknown> | undefined) ?? json;
        const rawNotes = (
          (Array.isArray(untrustedData?.["notes"]) ? untrustedData["notes"] : null) ??
          (Array.isArray(dataObj["notes"]) ? dataObj["notes"] : null) ??
          (Array.isArray(json["notes"]) ? json["notes"] : [])
        ) as SharedMemoryNote[];
        for (const n of rawNotes) {
          if (n && typeof n.id === "number" && !seen.has(n.id)) {
            seen.add(n.id);
            collected.push(n);
          }
        }
        const fields = (json["fields"] as Record<string, unknown> | undefined) ?? undefined;
        const nextBefore = Number(fields?.["next_before_id"] ?? 0);
        if (!fields?.["truncated"] || !Number.isFinite(nextBefore) || nextBefore <= 0 || rawNotes.length === 0) {
          break;
        }
        beforeId = nextBefore;
      }
      return collected.slice(0, limit);
    },
    async saveNote(input) {
      const resp = await fetch(`${cleanBase}/v1/sql_write`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          project,
          database,
          op: "notes_save",
          request_id: input.requestId,
          agent: input.agent,
          topic: input.topic || "shared",
          kind: input.kind || "note",
          subject: input.subject,
          body: input.body,
          ...(input.supersedesId ? { supersedes_id: input.supersedesId } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await resp.text();
      let json: Record<string, unknown> = {};
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        // non-JSON
      }
      if (!resp.ok) {
        return { ok: false, error: `XOR notes_save HTTP ${resp.status}` };
      }
      const fields = (json["fields"] as Record<string, unknown> | undefined) ?? json;
      const idNum = Number(fields["id"] ?? json["id"] ?? 0);
      return { ok: true, id: Number.isFinite(idNum) && idNum > 0 ? idNum : undefined };
    },
  };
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
  private readonly memoryTransport?: SharedMemoryTransport;
  private readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
  private pollTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;
  private stopped = false;
  private inFlight = false;
  private rerunRequested = false;

  private connected = false;
  private workspaceGuid?: string;
  private collectionGuid?: string;
  private boardHasSpaceField = false;
  private spacesCollectionGuid?: string;
  private memoryCollectionGuid?: string;
  private memoryHasSpaceField = false;
  private choiceIdToLabel = new Map<string, string>();
  private memoryChoiceIdToLabel = new Map<string, string>();
  private syncedCount = 0;
  private memorySyncedCount = 0;
  private lastSyncAt?: number;
  private lastError?: string;

  constructor(
    board: BoardEngine,
    config: BoardThymerConfig,
    opts?: {
      onLog?: (level: "info" | "warn" | "error", msg: string) => void;
      memoryTransport?: SharedMemoryTransport;
    },
  ) {
    this.board = board;
    this.config = config;
    this.client = new ThymerMcpClient(config.mcpUrl, config.organization);
    this.onLog = opts?.onLog;
    this.workspaceGuid = config.workspace;
    if (opts?.memoryTransport) {
      this.memoryTransport = opts.memoryTransport;
    } else if (config.memoryEnabled && board.config.xorApiKey) {
      this.memoryTransport = createHttpXorMemoryTransport(
        board.config.xorBaseUrl || "https://systemofreason.com",
        board.config.xorApiKey,
        config.memoryProject || "shared",
        config.memoryDb || "memory",
      );
    }
  }

  getStatus(): ThymerSyncStatus {
    return {
      enabled: this.config.enabled,
      connected: this.connected,
      mcpUrl: this.config.mcpUrl,
      collection: this.config.collection,
      workspaceGuid: this.workspaceGuid,
      collectionGuid: this.collectionGuid,
      spacesCollectionGuid: this.spacesCollectionGuid,
      memoryCollectionGuid: this.memoryCollectionGuid,
      syncedCount: this.syncedCount,
      memorySyncedCount: this.memorySyncedCount,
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

      // Optionally resolve Spaces collection for automatic backlinking
      const spacesName = (this.config.spacesCollection || "Spaces").trim().toLowerCase();
      const spacesCol =
        list.find((c) => c.guid === this.config.spacesCollection) ||
        list.find((c) => c.name.trim().toLowerCase() === spacesName);
      this.spacesCollectionGuid = spacesCol?.guid;

      // Optionally resolve Memory collection when memoryEnabled
      if (this.config.memoryEnabled) {
        const memName = (this.config.memoryCollection || "Memory").trim().toLowerCase();
        const memCol =
          list.find((c) => c.guid === this.config.memoryCollection) ||
          list.find((c) => c.name.trim().toLowerCase() === memName);
        this.memoryCollectionGuid = memCol?.guid;
      }

      // Load choice option ID -> label map + detect Space relation field on Board
      const inspectConfig = async (collectionId: string) => {
        const map = new Map<string, string>();
        let hasSpace = false;
        try {
          const cfgResp = await this.client.callTool<{
            config?:
              | string
              | { fields?: Array<{ label?: string; type?: string; choices?: Array<{ id?: string; label?: string }> }> };
          }>("get_collection_config_json", { workspace: ws, collection: collectionId });
          const parsedCfg =
            typeof cfgResp.config === "string"
              ? (JSON.parse(cfgResp.config) as {
                  fields?: Array<{ label?: string; type?: string; choices?: Array<{ id?: string; label?: string }> }>;
                })
              : cfgResp.config;
          for (const field of parsedCfg?.fields ?? []) {
            if (String(field.label ?? "").trim().toLowerCase() === "space") {
              hasSpace = true;
            }
            for (const ch of field.choices ?? []) {
              if (typeof ch.id === "string" && typeof ch.label === "string" && ch.id && ch.label) {
                map.set(ch.id, ch.label);
              }
            }
          }
        } catch {
          // Optional — fall back cleanly
        }
        return { map, hasSpace };
      };

      const boardMeta = await inspectConfig(col);
      this.choiceIdToLabel = boardMeta.map;
      this.boardHasSpaceField = boardMeta.hasSpace;

      if (this.memoryCollectionGuid) {
        const memMeta = await inspectConfig(this.memoryCollectionGuid);
        this.memoryChoiceIdToLabel = memMeta.map;
        this.memoryHasSpaceField = memMeta.hasSpace;
      }
    }

    return { workspace: ws, collection: col };
  }

  private async loadSpaceIndex(workspace: string): Promise<Map<string, string>> {
    const index = new Map<string, string>();
    if (!this.spacesCollectionGuid) return index;
    try {
      const listed = await this.client.callTool<{ records?: ThymerRecordInfo[] }>("list_records", {
        workspace,
        collection: this.spacesCollectionGuid,
        limit: 200,
      });
      for (const rec of listed.records ?? []) {
        if (!rec.guid || !rec.name) continue;
        const key = normalizeSlugKey(rec.name);
        if (key) index.set(key, rec.guid);
      }
    } catch {
      // Non-fatal
    }
    return index;
  }

  private resolveThreadSpaceGuid(thread: BoardThread, spaceIndex: ReadonlyMap<string, string>): string | null {
    if (!this.boardHasSpaceField || spaceIndex.size === 0) return null;
    const candidates: string[] = [
      thread.labels["space"] || "",
      thread.labels["project"] || "",
      thread.labels["product"] || "",
      thread.labels["area"] || "",
      ...thread.channel.split("/"),
      thread.assignee || "",
      thread.claimedBy || "",
      ...thread.title.split(/[\s:|/(),-]+/).slice(0, 6),
    ];
    return matchSpaceGuid(candidates, spaceIndex);
  }

  private async syncDispatchedSourceTask(
    workspace: string,
    thread: BoardThread,
    stats: ThymerSyncRunResult,
  ): Promise<void> {
    const lineGuid = (thread.labels["thymer_source_line"] || "").trim();
    if (!lineGuid) return;
    const desiredTaskStatus = mapBoardStatusToThymerTaskStatus(thread.status);
    if (!desiredTaskStatus) return;
    const metaKey = `thymer_src_st:${thread.id}`;
    if (this.board.getSyncMeta(metaKey) === desiredTaskStatus) return;
    try {
      await this.client.callTool("set_task_status", {
        workspace,
        line_item: lineGuid,
        status: desiredTaskStatus,
      });
      this.board.setSyncMeta(metaKey, desiredTaskStatus);
      stats.sourceTasksUpdated++;
    } catch {
      // Source line item may have been deleted — do not fail sync
    }
  }

  private stampThymerGuidLabel(thread: BoardThread, recGuid: string): void {
    if (!recGuid || thread.labels["thymer_guid"] === recGuid) return;
    try {
      this.board.updateLabels(thread.id, {
        set: { thymer_guid: recGuid },
        actor: "thymer-sync",
      });
    } catch {
      // Non-fatal
    }
  }

  private async syncMemory(
    workspace: string,
    spaceIndex: ReadonlyMap<string, string>,
    stats: ThymerSyncRunResult,
  ): Promise<void> {
    if (!this.config.memoryEnabled || !this.memoryTransport || !this.memoryCollectionGuid) return;
    const memCol = this.memoryCollectionGuid;
    const limit = this.config.memoryLimit ?? 120;
    const humanActor = this.board.config.humanActor || "human";

    const [notes, listed] = await Promise.all([
      this.memoryTransport.listNotes(limit),
      this.client.callTool<{ records?: ThymerRecordInfo[] }>("list_records", {
        workspace,
        collection: memCol,
        limit: 500,
      }),
    ]);

    const activeNotes = notes.filter((n) => n && typeof n.id === "number" && !n.superseded_by);
    const records = Array.isArray(listed.records) ? listed.records : [];
    const byNoteId = new Map<number, ThymerRecordInfo>();
    const byGuid = new Map<string, ThymerRecordInfo>();

    for (const rec of records) {
      if (!rec.guid) continue;
      byGuid.set(rec.guid, rec);
      const nid = Number(extractThymerPropertyString(rec.properties?.["Note ID"]));
      if (Number.isFinite(nid) && nid > 0) byNoteId.set(nid, rec);
    }

    // 1. Forward XOR -> Thymer Memory upsert
    for (const note of activeNotes) {
      if (this.stopped) break;
      const metaGuid = this.board.getSyncMeta(`thymer_mem_rec:${note.id}`);
      const existing = byNoteId.get(note.id) ?? (metaGuid ? byGuid.get(metaGuid) : undefined);
      const topic = (note.topic || "shared").trim();
      const kind = (note.kind || "note").trim();
      const agent = (note.agent || "").trim();
      const subject = (note.subject || `Note #${note.id}`).trim();
      const spaceGuid = this.memoryHasSpaceField
        ? matchSpaceGuid([topic, ...subject.split(/[\s:|/(),-]+/).slice(0, 5)], spaceIndex)
        : null;

      const props: Record<string, string> = {
        "Note ID": String(note.id),
        Topic: topic,
        Kind: kind,
        Agent: agent,
        ...(spaceGuid ? { Space: spaceGuid } : {}),
      };
      const fp = JSON.stringify({ subject, props });

      if (existing) {
        // Check if user edited this Memory page in Thymer after we synced it
        const lastMod = Number(this.board.getSyncMeta(`thymer_mem_mod:${note.id}`) || 0);
        const recMod = typeof existing.modified === "number" ? existing.modified : 0;
        if (lastMod > 0 && recMod > lastMod + 2) {
          try {
            const li = await this.client.callTool<{ items?: ThymerLineItemInfo[] }>("get_line_items", {
              workspace,
              record: existing.guid,
            });
            const bodyMd = flattenThymerLineItemsToMarkdown(li.items ?? []);
            const recTitle = (existing.name || subject).trim();
            if (bodyMd && (bodyMd !== note.body.trim() || recTitle !== subject)) {
              const saved = await this.memoryTransport.saveNote({
                requestId: `thymer-mem-edit-${existing.guid}-${recMod}`,
                agent: humanActor,
                topic:
                  extractThymerPropertyString(existing.properties?.["Topic"], this.memoryChoiceIdToLabel) ||
                  topic,
                kind:
                  extractThymerPropertyString(existing.properties?.["Kind"], this.memoryChoiceIdToLabel) ||
                  kind,
                subject: recTitle,
                body: bodyMd,
                supersedesId: note.id,
              });
              if (saved.ok && saved.id) {
                await this.client
                  .callTool("update_record_property", {
                    workspace,
                    record: existing.guid,
                    property: "Note ID",
                    value: String(saved.id),
                  })
                  .catch(() => {});
                this.board.setSyncMeta(`thymer_mem_rec:${saved.id}`, existing.guid);
                this.board.setSyncMeta(`thymer_mem_mod:${saved.id}`, String(recMod));
                this.board.setSyncMeta(`thymer_mem_hash:${saved.id}`, JSON.stringify({ subject: recTitle, props: { ...props, "Note ID": String(saved.id) } }));
                this.board.deleteSyncMeta(`thymer_mem_rec:${note.id}`);
                this.board.deleteSyncMeta(`thymer_mem_mod:${note.id}`);
                this.board.deleteSyncMeta(`thymer_mem_hash:${note.id}`);
                stats.memoryPushedToXor++;
                continue;
              }
            }
          } catch {
            // Non-fatal
          }
        }

        const lastFp = this.board.getSyncMeta(`thymer_mem_hash:${note.id}`);
        if (lastFp !== fp) {
          if ((existing.name || "").trim() !== subject) {
            await this.client.callTool("update_record", {
              workspace,
              record: existing.guid,
              title: subject,
            });
          }
          for (const [k, v] of Object.entries(props)) {
            if (!v) continue;
            await this.client
              .callTool("update_record_property", {
                workspace,
                record: existing.guid,
                property: k,
                value: v,
              })
              .catch(() => {});
          }
          this.board.setSyncMeta(`thymer_mem_hash:${note.id}`, fp);
        }
        this.board.setSyncMeta(`thymer_mem_rec:${note.id}`, existing.guid);
        if (recMod > 0) this.board.setSyncMeta(`thymer_mem_mod:${note.id}`, String(recMod));
      } else {
        const created = await this.client.callTool<{ guid?: string; record_guid?: string }>(
          "create_record",
          {
            workspace,
            collection: memCol,
            title: subject,
            properties: {
              ...props,
              ...(note.created_at ? { Updated: note.created_at } : {}),
            },
          },
        );
        const recGuid = created.guid || created.record_guid;
        if (recGuid) {
          if (note.body.trim()) {
            await this.client.callTool("insert_markdown", {
              workspace,
              record: recGuid,
              markdown: note.body.trim(),
            });
          }
          this.board.setSyncMeta(`thymer_mem_rec:${note.id}`, recGuid);
          this.board.setSyncMeta(`thymer_mem_hash:${note.id}`, fp);
          this.board.setSyncMeta(`thymer_mem_mod:${note.id}`, String(Math.floor(Date.now() / 1000) + 5));
          stats.memoryCreated++;
        }
      }
    }

    // 2. Reverse Thymer -> XOR: brand-new Memory pages created by the human in Thymer (no Note ID yet)
    for (const rec of records) {
      if (this.stopped || !rec.guid) continue;
      const existingNid = Number(extractThymerPropertyString(rec.properties?.["Note ID"]));
      if (Number.isFinite(existingNid) && existingNid > 0) continue;
      const title = (rec.name || "").trim();
      if (!title || title.toLowerCase() === "untitled") continue;
      try {
        const li = await this.client.callTool<{ items?: ThymerLineItemInfo[] }>("get_line_items", {
          workspace,
          record: rec.guid,
        });
        const bodyMd = flattenThymerLineItemsToMarkdown(li.items ?? []);
        if (!bodyMd) continue; // wait until human finishes typing body
        const topic =
          extractThymerPropertyString(rec.properties?.["Topic"], this.memoryChoiceIdToLabel) || "shared";
        const kind =
          extractThymerPropertyString(rec.properties?.["Kind"], this.memoryChoiceIdToLabel) || "note";
        const saved = await this.memoryTransport.saveNote({
          requestId: `thymer-mem-new-${rec.guid}`,
          agent: humanActor,
          topic,
          kind,
          subject: title,
          body: bodyMd,
        });
        if (saved.ok && saved.id) {
          await this.client
            .callTool("update_record_property", {
              workspace,
              record: rec.guid,
              property: "Note ID",
              value: String(saved.id),
            })
            .catch(() => {});
          await this.client
            .callTool("update_record_property", {
              workspace,
              record: rec.guid,
              property: "Agent",
              value: humanActor,
            })
            .catch(() => {});
          this.board.setSyncMeta(`thymer_mem_rec:${saved.id}`, rec.guid);
          this.board.setSyncMeta(`thymer_mem_mod:${saved.id}`, String(Math.floor(Date.now() / 1000) + 5));
          stats.memoryPushedToXor++;
        }
      } catch {
        // Non-fatal
      }
    }

    this.memorySyncedCount = activeNotes.length + stats.memoryPushedToXor;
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
        sourceTasksUpdated: 0,
        trashed: 0,
        memoryCreated: 0,
        memoryPushedToXor: 0,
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
        sourceTasksUpdated: 0,
        trashed: 0,
        memoryCreated: 0,
        memoryPushedToXor: 0,
      };
    }

    this.inFlight = true;
    const stats: ThymerSyncRunResult = {
      ok: true,
      created: 0,
      updated: 0,
      appendedMessages: 0,
      settledFromThymer: 0,
      sourceTasksUpdated: 0,
      trashed: 0,
      memoryCreated: 0,
      memoryPushedToXor: 0,
    };

    try {
      const { workspace, collection } = await this.resolveTarget();
      const [listed, spaceIndex] = await Promise.all([
        this.client.callTool<{ records?: ThymerRecordInfo[] }>("list_records", {
          workspace,
          collection,
          limit: 500,
        }),
        this.loadSpaceIndex(workspace),
      ]);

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
          const spaceGuid = this.resolveThreadSpaceGuid(thread, spaceIndex);
          const desiredProps: Record<string, string | number> = {
            ...buildThreadProperties(thread),
            ...(spaceGuid ? { Space: spaceGuid } : {}),
          };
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
          this.stampThymerGuidLabel(thread, existing.guid);
          await this.syncDispatchedSourceTask(workspace, thread, stats);
        } else {
          // Create new record in Thymer Board collection
          const spaceGuid = this.resolveThreadSpaceGuid(thread, spaceIndex);
          const desiredProps: Record<string, string | number> = {
            ...buildThreadProperties(thread),
            ...(spaceGuid ? { Space: spaceGuid } : {}),
          };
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
            this.stampThymerGuidLabel(thread, recGuid);
            await this.syncDispatchedSourceTask(workspace, thread, stats);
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
        this.board.deleteSyncMeta(`thymer_src_st:${threadId}`);
      }

      // 5. Bidirectional XOR shared/memory <-> Thymer Memory collection sync
      await this.syncMemory(workspace, spaceIndex, stats).catch((memErr) => {
        this.onLog?.(
          "warn",
          `Thymer memory sync skipped: ${memErr instanceof Error ? memErr.message : String(memErr)}`,
        );
      });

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
