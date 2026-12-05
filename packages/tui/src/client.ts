import { createConnection, type Socket } from "node:net";
import type { BridgeSnapshot, PluginActionResult } from "@tui-bridge/sdk";

export interface DaemonClientOptions {
  socketPath?: string;
  hubUrl?: string;
  authToken?: string;
  onSnapshot: (snapshot: BridgeSnapshot) => void;
  onStatus?: (connected: boolean, label: string) => void;
}

export class DaemonClient {
  private readonly opts: DaemonClientOptions;
  private socket?: Socket;
  private pollTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private closed = false;
  private readonly pendingActions = new Map<string, (res: PluginActionResult) => void>();

  constructor(opts: DaemonClientOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.opts.hubUrl) {
      this.startHttpPolling();
    } else if (this.opts.socketPath) {
      this.connectUnix();
    }
  }

  stop(): void {
    this.closed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
  }

  private connectUnix(): void {
    if (this.closed || !this.opts.socketPath) return;
    const sock = createConnection(this.opts.socketPath);
    this.socket = sock;
    let buf = "";

    sock.on("connect", () => {
      this.opts.onStatus?.(true, "local daemon");
      sock.write(`${JSON.stringify({ type: "subscribe" })}\n`);
    });

    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.handleMessage(line);
        idx = buf.indexOf("\n");
      }
    });

    const retry = () => {
      if (this.closed) return;
      this.opts.onStatus?.(false, "reconnecting…");
      this.reconnectTimer = setTimeout(() => this.connectUnix(), 2000);
    };

    sock.on("close", retry);
    sock.on("error", () => {
      // close triggers retry
    });
  }

  private handleMessage(line: string): void {
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg["type"] === "snapshot" && msg["snapshot"]) {
        this.opts.onSnapshot(msg["snapshot"] as BridgeSnapshot);
      } else if (msg["type"] === "action_result" && typeof msg["id"] === "string") {
        const resolver = this.pendingActions.get(msg["id"]);
        if (resolver) {
          this.pendingActions.delete(msg["id"]);
          resolver(msg["result"] as PluginActionResult);
        }
      }
    } catch {
      // ignore
    }
  }

  private startHttpPolling(): void {
    const fetchOnce = async () => {
      if (this.closed || !this.opts.hubUrl) return;
      try {
        const headers: Record<string, string> = {};
        if (this.opts.authToken) headers["Authorization"] = `Bearer ${this.opts.authToken}`;
        const url = `${this.opts.hubUrl.replace(/\/$/, "")}/api/snapshot`;
        const resp = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const snap = (await resp.json()) as BridgeSnapshot;
        this.opts.onStatus?.(true, `hub ${new URL(url).host}`);
        this.opts.onSnapshot(snap);
      } catch {
        this.opts.onStatus?.(false, "hub offline");
      }
    };
    void fetchOnce();
    this.pollTimer = setInterval(() => void fetchOnce(), 3000);
  }

  async refresh(): Promise<void> {
    if (this.opts.hubUrl) {
      const headers: Record<string, string> = {};
      if (this.opts.authToken) headers["Authorization"] = `Bearer ${this.opts.authToken}`;
      try {
        const resp = await fetch(`${this.opts.hubUrl.replace(/\/$/, "")}/api/refresh`, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(8000),
        });
        if (resp.ok) {
          this.opts.onSnapshot((await resp.json()) as BridgeSnapshot);
        }
      } catch {
        // ignore
      }
      return;
    }
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(`${JSON.stringify({ type: "refresh" })}\n`);
    }
  }

  async runAction(
    pluginId: string,
    actionId: string,
    args: Record<string, unknown> = {},
    host?: string,
  ): Promise<PluginActionResult> {
    if (this.opts.hubUrl) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.opts.authToken) headers["Authorization"] = `Bearer ${this.opts.authToken}`;
      try {
        const resp = await fetch(`${this.opts.hubUrl.replace(/\/$/, "")}/api/action`, {
          method: "POST",
          headers,
          body: JSON.stringify({ pluginId, actionId, args, host }),
          signal: AbortSignal.timeout(10_000),
        });
        return (await resp.json()) as PluginActionResult;
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    }

    if (!this.socket || this.socket.destroyed) {
      return { ok: false, message: "Not connected to daemon" };
    }

    const id = `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingActions.delete(id);
        resolve({ ok: false, message: "Action timed out" });
      }, 10_000);
      this.pendingActions.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      this.socket!.write(`${JSON.stringify({ type: "action", id, pluginId, actionId, args, host })}\n`);
    });
  }
}
