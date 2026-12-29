import { timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { dirname } from "node:path";
import type {
  BridgeConfig,
  HubWireMessage,
  PluginActionResult,
  SpokeWireMessage,
} from "@tui-bridge/sdk";
import { WebSocket, WebSocketServer } from "ws";
import { loadAllPlugins } from "./loader.ts";
import { BridgeMcpServer } from "./mcp.ts";
import { BridgeStore } from "./store.ts";
import {
  checkWebCsrf,
  resolveWebAuth,
  resolveWebDistDir,
  serveMediaFile,
  serveWebStatic,
} from "./web.ts";

function readBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function tokensEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractBearerToken(req: IncomingMessage): string {
  const auth = req.headers["authorization"] || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const url = new URL(req.url || "/", "http://localhost");
  return url.searchParams.get("token") || "";
}

function isAuthorized(req: IncomingMessage, authToken: string): boolean {
  if (!authToken) return true;
  return tokensEqual(extractBearerToken(req), authToken);
}

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:*",
  "http://127.0.0.1:*",
  "https://localhost:*",
  "https://127.0.0.1:*",
];

/**
 * Matches a browser Origin header against configured allowlist patterns.
 * Supports exact matches, "*", subdomain wildcards ("https://*.example.com"),
 * and port wildcards ("http://localhost:*").
 */
export function resolveCorsOrigin(origin: string | undefined, configured?: string[]): string | null {
  if (!origin || typeof origin !== "string") return null;
  const trimmed = origin.trim();
  if (!trimmed) return null;
  const patterns = configured && configured.length > 0 ? configured : DEFAULT_CORS_ORIGINS;
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (pattern === "*") return trimmed;
    if (pattern.toLowerCase() === trimmed.toLowerCase()) return trimmed;
    if (pattern.includes("*")) {
      const escaped = pattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]+");
      const re = new RegExp(`^${escaped}$`, "i");
      if (re.test(trimmed)) return trimmed;
    }
  }
  return null;
}

function applyCorsHeaders(req: IncomingMessage, res: ServerResponse, configured?: string[]): boolean {
  const origin = typeof req.headers["origin"] === "string" ? req.headers["origin"] : undefined;
  const allowed = resolveCorsOrigin(origin, configured);
  if (!allowed) return false;
  res.setHeader("Access-Control-Allow-Origin", allowed);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Session-Id");
  res.setHeader("Access-Control-Max-Age", "86400");
  return true;
}

function isLoopbackBind(bindHost: string): boolean {
  return bindHost === "127.0.0.1" || bindHost === "::1" || bindHost === "localhost";
}

function isLoopbackRemote(req: IncomingMessage): boolean {
  const addr = req.socket?.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function resolveMcpAuth(req: IncomingMessage, config: BridgeConfig): "token" | "tailscale" | "none" {
  const daemonTok = config.authToken || "";
  const mcpTok = config.mcp.authToken || "";
  if (!daemonTok && !mcpTok) return "token";

  const provided = extractBearerToken(req);
  if (provided) {
    if ((daemonTok && tokensEqual(provided, daemonTok)) || (mcpTok && tokensEqual(provided, mcpTok))) {
      return "token";
    }
  }

  // Tailscale identity headers are only trusted when daemon binds strictly to loopback
  // and the incoming TCP peer is loopback (i.e. proxied by local `tailscale serve`).
  if (isLoopbackBind(config.bindHost) && isLoopbackRemote(req)) {
    const trustedUsers = (config.mcp.trustTailscaleUsers ?? []).map((u) => u.trim().toLowerCase()).filter(Boolean);
    const tsUser = String(req.headers["tailscale-user-login"] || "").trim().toLowerCase();
    if (tsUser && trustedUsers.includes(tsUser)) {
      return "tailscale";
    }

    const trustedIps = (config.mcp.trustTailscaleIps ?? []).map((ip) => ip.trim()).filter(Boolean);
    const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0]?.trim() || "";
    if (xff && trustedIps.includes(xff)) {
      return "tailscale";
    }
  }

  return "none";
}

export class BridgeDaemon {
  readonly config: BridgeConfig;
  store!: BridgeStore;
  mcp!: BridgeMcpServer;

  private unixServer?: ReturnType<typeof createNetServer>;
  private httpServer?: ReturnType<typeof createHttpServer>;
  private wss?: WebSocketServer;
  private readonly unixSubscribers = new Set<Socket>();
  private readonly wsClients = new Set<WebSocket>();
  private readonly spokeSockets = new Map<string, { ws: WebSocket; machineId: string }>();
  private readonly pendingRemoteActions = new Map<
    string,
    { resolve: (res: PluginActionResult) => void; timer: NodeJS.Timeout }
  >();
  private spokeClient?: WebSocket;
  private spokeReconnectTimer?: NodeJS.Timeout;
  private spokePingTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(config: BridgeConfig) {
    this.config = config;
  }

  async start(options: { enableHttp?: boolean; enableUnix?: boolean; strictBoardWriterLock?: boolean } = {}): Promise<void> {
    const plugins = await loadAllPlugins(this.config, (msg) => {
      process.stderr.write(`[tui-bridge] ${msg}\n`);
    });
    this.store = new BridgeStore(this.config, plugins, {
      strictBoardWriterLock: options.strictBoardWriterLock,
    });
    this.mcp = new BridgeMcpServer(this.store);

    this.store.setRemoteActionDispatcher((targetHost, pluginId, actionId, args) =>
      this.forwardActionToSpoke(targetHost, pluginId, actionId, args),
    );

    await this.store.start();

    this.store.subscribe((snapshot) => {
      const payload = `${JSON.stringify({ type: "snapshot", snapshot })}\n`;
      for (const sock of this.unixSubscribers) {
        if (!sock.destroyed) sock.write(payload);
      }
      const wsPayload = JSON.stringify({ type: "snapshot", snapshot } satisfies HubWireMessage);
      for (const ws of this.wsClients) {
        if (ws.readyState === WebSocket.OPEN) ws.send(wsPayload);
      }
      if (this.spokeClient && this.spokeClient.readyState === WebSocket.OPEN) {
        if (this.spokeClient.bufferedAmount > 4_000_000) {
          this.spokeClient.terminate();
        } else {
          const msg: SpokeWireMessage = {
            type: "snapshot",
            snapshot: this.store.getLocalNodeSnapshot(),
          };
          this.spokeClient.send(JSON.stringify(msg));
        }
      }
    });

    if (options.enableUnix !== false) {
      this.startUnixSocket();
    }
    if (options.enableHttp !== false) {
      await this.startHttpAndWs();
    }
    if (this.config.hubUrl) {
      this.connectToHub();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.spokeReconnectTimer) clearTimeout(this.spokeReconnectTimer);
    if (this.spokePingTimer) clearInterval(this.spokePingTimer);
    this.spokeClient?.terminate();
    this.mcp?.stop();
    this.store?.stop();
    for (const sock of this.unixSubscribers) sock.destroy();
    this.unixSubscribers.clear();
    if (this.unixServer) {
      this.unixServer.close();
      this.unixServer = undefined;
      try {
        unlinkSync(this.config.socketPath);
      } catch {
        // ignore
      }
    }
    for (const ws of this.wsClients) ws.terminate();
    this.wsClients.clear();
    for (const { ws } of this.spokeSockets.values()) ws.terminate();
    this.spokeSockets.clear();
    this.wss?.close();
    await new Promise<void>((resolve) => {
      if (!this.httpServer) return resolve();
      const timer = setTimeout(resolve, 1500);
      timer.unref?.();
      this.httpServer.close(() => {
        clearTimeout(timer);
        resolve();
      });
      this.httpServer.closeAllConnections?.();
    });
  }

  private startUnixSocket(): void {
    const sockPath = this.config.socketPath;
    mkdirSync(dirname(sockPath), { recursive: true, mode: 0o700 });
    try {
      unlinkSync(sockPath);
    } catch {
      // ignore
    }
    const server = createNetServer((socket) => {
      let buf = "";
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) void this.handleUnixMessage(socket, line);
          idx = buf.indexOf("\n");
        }
      });
      socket.on("close", () => this.unixSubscribers.delete(socket));
      socket.on("error", () => this.unixSubscribers.delete(socket));
    });
    server.listen(sockPath, () => {
      try {
        chmodSync(sockPath, 0o600);
      } catch {
        // ignore
      }
    });
    this.unixServer = server;
  }

  private async handleUnixMessage(socket: Socket, line: string): Promise<void> {
    let req: Record<string, unknown>;
    try {
      req = JSON.parse(line) as Record<string, unknown>;
    } catch {
      socket.write(`${JSON.stringify({ type: "error", message: "Invalid JSON" })}\n`);
      return;
    }
    const type = String(req["type"] || "");
    if (type === "subscribe") {
      this.unixSubscribers.add(socket);
      socket.write(`${JSON.stringify({ type: "snapshot", snapshot: this.store.getBridgeSnapshot() })}\n`);
      return;
    }
    if (type === "snapshot") {
      socket.write(`${JSON.stringify({ type: "snapshot", snapshot: this.store.getBridgeSnapshot() })}\n`);
      return;
    }
    if (type === "refresh") {
      await this.store.refreshAll();
      socket.write(`${JSON.stringify({ type: "snapshot", snapshot: this.store.getBridgeSnapshot() })}\n`);
      return;
    }
    if (type === "action") {
      const res = await this.store.runAction(
        String(req["pluginId"] || ""),
        String(req["actionId"] || ""),
        (req["args"] as Record<string, unknown>) ?? {},
        typeof req["host"] === "string" ? req["host"] : undefined,
      );
      socket.write(`${JSON.stringify({ type: "action_result", id: req["id"], result: res })}\n`);
    }
  }

  private startHttpAndWs(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createHttpServer((req, res) => {
        void this.handleHttp(req, res);
      });
      const wss = new WebSocketServer({ noServer: true });

      server.on("upgrade", (req, socket, head) => {
        const url = new URL(req.url || "/", "http://localhost");
        if (url.pathname === "/ws/spoke") {
          if (!isAuthorized(req, this.config.authToken)) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            this.handleSpokeWs(ws);
          });
          return;
        }
        if (url.pathname === "/ws/client") {
          const webAuth = resolveWebAuth(req, this.config);
          if (!webAuth.authorized) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            this.handleClientWs(ws);
          });
          return;
        }
        socket.destroy();
      });

      server.on("error", reject);
      server.listen(this.config.port, this.config.bindHost, () => resolve());
      this.httpServer = server;
      this.wss = wss;
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://localhost");
    const corsApplied = applyCorsHeaders(req, res, this.config.corsOrigins);

    if (req.method === "OPTIONS") {
      if (corsApplied) {
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Origin not allowed" }));
      }
      return;
    }

    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          host: this.store.hostname,
          role: this.config.role,
          machines: this.store.getMachineCount(),
        }),
      );
      return;
    }

    if (url.pathname === "/mcp") {
      if (!this.config.mcp.enabled) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "MCP disabled" }));
        return;
      }
      const authMode = resolveMcpAuth(req, this.config);
      if (authMode === "none") {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": 'Bearer realm="tui-bridge-mcp"',
        });
        res.end(
          JSON.stringify({
            error: "Unauthorized",
            auth: "bearer",
            oauth: false,
            header: "Authorization: Bearer <token>",
            hint: "Authenticate with 'Authorization: Bearer <token>' (no OAuth). Token lives in ~/.config/tui-bridge/config.toml under [mcp] auth_token or [daemon] auth_token, or enable [mcp] trust_tailscale_users on the Hub.",
          }),
        );
        return;
      }
      const body = req.method === "POST" ? await readBody(req) : "";
      const readOnlyOnly = authMode === "tailscale" && this.config.mcp.tailscaleReadOnly !== false;
      await this.mcp.handleHttpRequest(req, res, body, { readOnlyOnly });
      return;
    }

    if (url.pathname === "/api/web/theme" && req.method === "GET") {
      const theme = this.store.getOmarchyTheme();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
      res.end(JSON.stringify({ ok: true, available: Boolean(theme), theme: theme ?? null }));
      return;
    }

    if (url.pathname === "/api/web/me" && req.method === "GET") {
      const auth = resolveWebAuth(req, this.config);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          authenticated: auth.authorized,
          authMode: auth.mode,
          readOnly: auth.readOnly,
          actor: auth.actor || this.config.board?.humanActor || "human",
          hubHost: this.store.hostname,
          role: this.config.role,
          webEnabled: Boolean(this.config.web?.enabled),
        }),
      );
      return;
    }

    const isApiOrWs =
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/ws/") ||
      url.pathname === "/mcp" ||
      url.pathname === "/health";
    if (!isApiOrWs && this.config.web?.enabled && this.config.role !== "spoke") {
      const distDir = resolveWebDistDir(this.config);
      if (serveWebStatic(req, res, url.pathname, distDir)) {
        return;
      }
    }

    const webAuth = resolveWebAuth(req, this.config);
    if (!webAuth.authorized) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="tui-bridge"',
      });
      res.end(
        JSON.stringify({
          error: "Unauthorized",
          auth: "bearer",
          oauth: false,
          header: "Authorization: Bearer <token>",
        }),
      );
      return;
    }

    const method = (req.method || "GET").toUpperCase();
    const isReadOnlyPost = url.pathname === "/api/board/preview-wake" && method === "POST";
    const isMutating = (method === "POST" || method === "PUT" || method === "DELETE" || method === "PATCH") && !isReadOnlyPost;
    if (isMutating) {
      if (webAuth.readOnly) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: "Read-only Tailscale web session; set [web] tailscale_read_only = false or authenticate with a Bearer token",
          }),
        );
        return;
      }
      const csrf = checkWebCsrf(req, webAuth.mode);
      if (!csrf.ok) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: csrf.reason }));
        return;
      }
    }

    if (url.pathname === "/api/snapshot" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(this.store.getBridgeSnapshot()));
      return;
    }

    if (url.pathname === "/api/refresh" && req.method === "POST") {
      await this.store.refreshAll();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(this.store.getBridgeSnapshot()));
      return;
    }

    if (url.pathname === "/api/action" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const result = await this.store.runAction(
          String(body["pluginId"] || ""),
          String(body["actionId"] || ""),
          (body["args"] as Record<string, unknown>) ?? {},
          typeof body["host"] === "string" ? body["host"] : undefined,
        );
        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : "Bad request" }));
      }
      return;
    }

    if (url.pathname === "/api/board/snapshot" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(this.store.board?.getSnapshot() ?? { enabled: false }));
      return;
    }

    if (url.pathname === "/api/board/threads" && req.method === "GET") {
      if (!this.store.board) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, threads: [], total: 0, count: 0, hasMore: false }));
        return;
      }
      const sp = url.searchParams;
      const limit = Math.max(1, Math.min(200, Number(sp.get("limit") ?? "60") || 60));
      const offset = Math.max(0, Number(sp.get("offset") ?? "0") || 0);
      const rawProducts = sp.get("products");
      const products = rawProducts
        ? rawProducts
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const resSearch = this.store.board.searchThreads({
        channel: sp.get("channel") || undefined,
        kind: (sp.get("kind") as "task" | "proposal" | "discussion" | null) || undefined,
        status: (sp.get("status") as any) || undefined,
        assignee: sp.get("assignee") || undefined,
        author: sp.get("author") || undefined,
        participant: sp.get("participant") || undefined,
        product: sp.get("product") || undefined,
        products,
        q: sp.get("q") || undefined,
        limit,
        offset,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, cursor: this.store.board.getLatestCursor(), ...resSearch }));
      return;
    }

    if (url.pathname === "/api/board/media" && (req.method === "GET" || req.method === "HEAD")) {
      const rawPath = url.searchParams.get("path") || "";
      serveMediaFile(req, res, rawPath, this.config.web?.mediaRoots ?? []);
      return;
    }

    if (url.pathname === "/api/board/actors" && req.method === "GET") {
      const actors = this.store.board?.listKnownActors() ?? [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, actors }));
      return;
    }

    if (url.pathname === "/api/board/preview-wake" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const preview = this.store.board?.previewWake({
          threadId: String(body["threadId"] || ""),
          actor: String(body["actor"] || webAuth.actor || "human"),
          body: String(body["body"] || ""),
        }) ?? { linkedSession: null, watchers: [], mentions: [] };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...preview }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "Bad request" }));
      }
      return;
    }

    const draftMatch = /^\/api\/board\/threads\/([^/]+)\/draft$/.exec(url.pathname);
    if (draftMatch) {
      const threadId = decodeURIComponent(draftMatch[1]!);
      if (req.method === "GET") {
        const draft = this.store.board?.getDraft(webAuth.actor, threadId) ?? null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, draft }));
        return;
      }
      if (req.method === "PUT") {
        try {
          const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
          const draft = this.store.board?.setDraft(webAuth.actor, threadId, String(body["body"] || "")) ?? {
            body: "",
            updatedAt: Date.now(),
          };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, draft }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "Bad request" }));
        }
        return;
      }
      if (req.method === "DELETE") {
        this.store.board?.deleteDraft(webAuth.actor, threadId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
    }

    if (url.pathname.startsWith("/api/board/threads/") && req.method === "GET") {
      const threadId = decodeURIComponent(url.pathname.slice("/api/board/threads/".length));
      const full = this.store.board?.getThread(threadId);
      if (!full) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Thread not found" }));
        return;
      }
      const receipts = this.store.board?.getThreadDeliveryReceipts(full.thread.id) ?? [];
      const pendingOutboxMessageIds = this.store.board?.getPendingOutboxMessageIds(full.thread.id) ?? [];
      const syncStatus = this.store.board?.getSyncStatus();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          ...full,
          receipts,
          pendingOutboxMessageIds,
          backendActive: syncStatus?.backendActive ?? "sqlite",
          cursor: this.store.board?.getLatestCursor() ?? 0,
        }),
      );
      return;
    }

    if (url.pathname === "/api/board/events" && req.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0") || 0;
      const channel = url.searchParams.get("channel") || undefined;
      const limit = Number(url.searchParams.get("limit") ?? "50") || 50;
      const events = this.store.board?.readEvents({ sinceCursor: since, channel, limit }) ?? [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, cursor: this.store.board?.getLatestCursor() ?? 0, events }));
      return;
    }

    if (url.pathname === "/api/board/action" && req.method === "POST") {
      try {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const result = await this.store.runAction(
          "board",
          String(body["actionId"] || ""),
          (body["args"] as Record<string, unknown>) ?? {},
        );
        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : "Bad request" }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  }

  private handleClientWs(ws: WebSocket): void {
    this.wsClients.add(ws);
    ws.send(JSON.stringify({ type: "snapshot", snapshot: this.store.getBridgeSnapshot() } satisfies HubWireMessage));
    ws.on("close", () => this.wsClients.delete(ws));
    ws.on("error", () => this.wsClients.delete(ws));
  }

  private handleSpokeWs(ws: WebSocket): void {
    let spokeHost = "";
    let spokeMachineId = "";
    let lastActivityMs = Date.now();
    let cleanedUp = false;

    ws.send(JSON.stringify({ type: "welcome", hubHost: this.store.hostname, at: Date.now() } satisfies HubWireMessage));

    const hubPingTimer = setInterval(() => {
      if (this.stopped || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastActivityMs > 90_000) {
        ws.terminate();
        return;
      }
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, 30_000);
    hubPingTimer.unref?.();

    ws.on("pong", () => {
      lastActivityMs = Date.now();
    });

    ws.on("message", (raw) => {
      lastActivityMs = Date.now();
      let msg: SpokeWireMessage;
      try {
        msg = JSON.parse(String(raw)) as SpokeWireMessage;
      } catch {
        return;
      }
      if (msg.type === "hello") {
        spokeHost = msg.machine.hostname;
        spokeMachineId = msg.machine.id;
        this.spokeSockets.set(spokeHost, { ws, machineId: spokeMachineId });
      } else if (msg.type === "snapshot") {
        spokeHost = msg.snapshot.machine.hostname;
        spokeMachineId = msg.snapshot.machine.id;
        this.spokeSockets.set(spokeHost, { ws, machineId: spokeMachineId });
        this.store.upsertRemoteNode(msg.snapshot);
      } else if (msg.type === "action_result") {
        const pending = this.pendingRemoteActions.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRemoteActions.delete(msg.requestId);
          pending.resolve(msg.result);
        }
      } else if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", at: Date.now() } satisfies HubWireMessage));
      }
    });

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(hubPingTimer);
      const isCurrentSocket = !spokeHost || this.spokeSockets.get(spokeHost)?.ws === ws;
      if (spokeHost && this.spokeSockets.get(spokeHost)?.ws === ws) {
        this.spokeSockets.delete(spokeHost);
      }
      if (spokeMachineId && isCurrentSocket) {
        this.store.markRemoteNodeOffline(spokeMachineId);
      }
    };
    ws.on("close", cleanup);
    ws.on("error", cleanup);
  }

  private forwardActionToSpoke(
    targetHost: string,
    pluginId: string,
    actionId: string,
    args: Record<string, unknown>,
  ): Promise<PluginActionResult> {
    const spoke = this.spokeSockets.get(targetHost);
    if (!spoke || spoke.ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ ok: false, message: `Machine "${targetHost}" is not connected` });
    }
    const requestId = `act-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRemoteActions.delete(requestId);
        resolve({ ok: false, message: `Timed out waiting for ${targetHost}` });
      }, 10_000);
      this.pendingRemoteActions.set(requestId, { resolve, timer });
      const msg: HubWireMessage = { type: "action", requestId, pluginId, actionId, args };
      spoke.ws.send(JSON.stringify(msg));
    });
  }

  private connectToHub(attempt = 0): void {
    if (this.stopped || !this.config.hubUrl) return;
    if (this.spokeReconnectTimer) {
      clearTimeout(this.spokeReconnectTimer);
      this.spokeReconnectTimer = undefined;
    }
    if (this.spokePingTimer) {
      clearInterval(this.spokePingTimer);
      this.spokePingTimer = undefined;
    }
    const base = this.config.hubUrl.replace(/\/$/, "");
    const wsUrl = base.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:") + "/ws/spoke";
    const headers: Record<string, string> = {};
    if (this.config.authToken) headers["Authorization"] = `Bearer ${this.config.authToken}`;

    const ws = new WebSocket(wsUrl, { headers, handshakeTimeout: 10_000 });
    this.spokeClient = ws;
    let lastHeardAt = Date.now();
    let closed = false;

    ws.on("open", () => {
      if (this.spokeClient !== ws) return;
      attempt = 0;
      lastHeardAt = Date.now();
      this.store.setHubConnected(true);
      const local = this.store.getLocalNodeSnapshot();
      ws.send(JSON.stringify({ type: "hello", machine: local.machine } satisfies SpokeWireMessage));
      ws.send(JSON.stringify({ type: "snapshot", snapshot: local } satisfies SpokeWireMessage));

      // Heartbeat watchdog: detect half-open TCP / zombie sockets after Hub reboots or OS sleep/wake
      this.spokePingTimer = setInterval(() => {
        if (this.stopped || this.spokeClient !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastHeardAt > 45_000) {
          ws.terminate();
          return;
        }
        try {
          ws.ping();
          ws.send(JSON.stringify({ type: "ping", at: Date.now() } satisfies SpokeWireMessage));
        } catch {
          ws.terminate();
        }
      }, 20_000);
      this.spokePingTimer.unref?.();
    });

    ws.on("pong", () => {
      lastHeardAt = Date.now();
    });

    ws.on("message", async (raw) => {
      lastHeardAt = Date.now();
      let msg: HubWireMessage;
      try {
        msg = JSON.parse(String(raw)) as HubWireMessage;
      } catch {
        return;
      }
      if (msg.type === "action") {
        const result = await this.store.runAction(msg.pluginId, msg.actionId, msg.args);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "action_result",
              requestId: msg.requestId,
              result,
            } satisfies SpokeWireMessage),
          );
        }
      }
    });

    const scheduleReconnect = () => {
      if (closed) return;
      closed = true;
      if (this.spokeClient !== ws) return;
      if (this.spokePingTimer) {
        clearInterval(this.spokePingTimer);
        this.spokePingTimer = undefined;
      }
      this.store.setHubConnected(false);
      if (this.stopped) return;
      const delay = Math.min(30_000, 1500 * Math.pow(1.6, Math.min(attempt, 8)));
      this.spokeReconnectTimer = setTimeout(() => this.connectToHub(attempt + 1), delay);
    };
    ws.on("close", scheduleReconnect);
    ws.on("error", () => {
      // close event handles reconnect
    });
  }
}
