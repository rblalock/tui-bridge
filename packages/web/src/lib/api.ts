import type {
  BoardDeliveryReceipt,
  BoardMessage,
  BoardThread,
  BridgeSnapshot,
  HubWireMessage,
  PluginActionResult,
  WebOmarchyTheme,
} from "@tui-bridge/sdk/browser";

const TOKEN_STORAGE_KEY = "tui_bridge_web_token";

export interface WebMeResponse {
  authenticated: boolean;
  authMode: "token" | "tailscale" | "open" | "none";
  readOnly: boolean;
  actor: string;
  hubHost: string;
  role: "hub" | "standalone" | "spoke";
  webEnabled: boolean;
}

export interface ThreadSearchResponse {
  ok: boolean;
  cursor: number;
  threads: BoardThread[];
  total: number;
  count: number;
  hasMore: boolean;
}

export interface ThreadDetailResponse {
  ok: boolean;
  thread: BoardThread;
  messages: BoardMessage[];
  receipts?: BoardDeliveryReceipt[];
  pendingOutboxMessageIds?: string[];
  backendActive?: "sqlite" | "xor";
  cursor: number;
}

export interface WakePreviewResponse {
  ok: boolean;
  linkedSession: { kind: string; host: string; sessionId: string; actor?: string } | null;
  watchers: Array<{ name: string; targetKind: string }>;
  mentions: string[];
}

export interface BoardActorEntry {
  handle: string;
  hasWatcher: boolean;
  role: string;
}

export interface T3TracePlan {
  kind: string;
  status: string;
  steps: Array<{ id: string; text: string; status: string }>;
}

export interface T3TraceItem {
  id: string;
  type: string;
  status: string;
  title: string;
  detail: string;
  updatedAt: number;
}

export interface T3TraceCheckpoint {
  id: string;
  ordinal: number;
  status: string;
  capturedAt: number;
  files: string[];
}

export interface T3TraceSubagent {
  id: string;
  label: string;
  role: string;
  provider: string;
  status: string;
}

export interface T3TraceData {
  threadId: string;
  plan: T3TracePlan | null;
  items: T3TraceItem[];
  checkpoints: T3TraceCheckpoint[];
  subagents: T3TraceSubagent[];
}

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token.trim()) localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage failures in private browsing
  }
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = getStoredToken();
  return token ? { Authorization: `Bearer ${token}`, ...extra } : extra;
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = authHeaders(
    init.body ? { "Content-Type": "application/json", ...(init.headers as Record<string, string>) } : (init.headers as Record<string, string>),
  );
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { ok: false, error: text || `HTTP ${res.status}` };
  }
  if (!res.ok) {
    const errObj = parsed as { error?: string; message?: string };
    throw new Error(errObj.error || errObj.message || `HTTP ${res.status}`);
  }
  return parsed as T;
}

export function fetchMe(): Promise<WebMeResponse> {
  return apiJson<WebMeResponse>("/api/web/me");
}

export function fetchWebTheme(): Promise<{ ok: boolean; available: boolean; theme: WebOmarchyTheme | null }> {
  return apiJson<{ ok: boolean; available: boolean; theme: WebOmarchyTheme | null }>("/api/web/theme");
}

export function fetchSnapshot(): Promise<BridgeSnapshot> {
  return apiJson<BridgeSnapshot>("/api/snapshot");
}

export function triggerRefresh(): Promise<BridgeSnapshot> {
  return apiJson<BridgeSnapshot>("/api/refresh", { method: "POST" });
}

export function searchBoardThreads(params: {
  q?: string;
  channel?: string;
  kind?: string;
  status?: string;
  assignee?: string;
  author?: string;
  participant?: string;
  product?: string;
  limit?: number;
  offset?: number;
}): Promise<ThreadSearchResponse> {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      sp.set(k, String(v));
    }
  }
  return apiJson<ThreadSearchResponse>(`/api/board/threads?${sp.toString()}`);
}

export function fetchBoardThread(threadId: string): Promise<ThreadDetailResponse> {
  return apiJson<ThreadDetailResponse>(`/api/board/threads/${encodeURIComponent(threadId)}`);
}

export function runBoardAction(
  actionId: string,
  args: Record<string, unknown>,
): Promise<PluginActionResult> {
  return apiJson<PluginActionResult>("/api/board/action", {
    method: "POST",
    body: JSON.stringify({ actionId, args }),
  });
}

export function runPluginAction(
  pluginId: string,
  actionId: string,
  args: Record<string, unknown>,
  host?: string,
): Promise<PluginActionResult> {
  return apiJson<PluginActionResult>("/api/action", {
    method: "POST",
    body: JSON.stringify({ pluginId, actionId, args, ...(host ? { host } : {}) }),
  });
}

export function fetchDraft(threadId: string): Promise<{ ok: boolean; draft: { body: string; updatedAt: number } | null }> {
  return apiJson(`/api/board/threads/${encodeURIComponent(threadId)}/draft`);
}

export function saveDraft(threadId: string, body: string): Promise<{ ok: boolean; draft: { body: string; updatedAt: number } }> {
  return apiJson(`/api/board/threads/${encodeURIComponent(threadId)}/draft`, {
    method: "PUT",
    body: JSON.stringify({ body }),
  });
}

export function deleteDraft(threadId: string): Promise<{ ok: boolean }> {
  return apiJson(`/api/board/threads/${encodeURIComponent(threadId)}/draft`, {
    method: "DELETE",
  });
}

export function previewWake(threadId: string, body: string): Promise<WakePreviewResponse> {
  return apiJson<WakePreviewResponse>("/api/board/preview-wake", {
    method: "POST",
    body: JSON.stringify({ threadId, body }),
  });
}

export function fetchBoardActors(): Promise<{ ok: boolean; actors: BoardActorEntry[] }> {
  return apiJson<{ ok: boolean; actors: BoardActorEntry[] }>("/api/board/actors");
}

export function buildMediaUrl(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const sp = new URLSearchParams({ path: trimmed });
  const token = getStoredToken();
  if (token) sp.set("token", token);
  return `/api/board/media?${sp.toString()}`;
}

export function connectSnapshotSocket(
  onSnapshot: (snapshot: BridgeSnapshot) => void,
  onConnectionChange: (connected: boolean) => void,
): () => void {
  let closed = false;
  let ws: WebSocket | null = null;
  let timer: number | null = null;
  let attempt = 0;

  const connect = () => {
    if (closed) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = getStoredToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : "";
    const url = `${proto}//${window.location.host}/ws/client${qs}`;

    try {
      ws = new WebSocket(url);
    } catch {
      schedule();
      return;
    }

    ws.onopen = () => {
      attempt = 0;
      onConnectionChange(true);
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as HubWireMessage;
        if (msg.type === "snapshot" && msg.snapshot) {
          onSnapshot(msg.snapshot);
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      onConnectionChange(false);
      if (!closed) schedule();
    };

    ws.onerror = () => {
      ws?.close();
    };
  };

  const schedule = () => {
    if (closed) return;
    const delay = Math.min(15_000, 1000 * Math.pow(1.6, Math.min(attempt, 6)));
    attempt += 1;
    timer = window.setTimeout(connect, delay);
  };

  connect();

  return () => {
    closed = true;
    if (timer !== null) window.clearTimeout(timer);
    ws?.close();
  };
}
