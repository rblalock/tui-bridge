import type { BoardWriterLockInfo } from "@tui-bridge/daemon";
import type { BridgeConfig } from "@tui-bridge/sdk";

export type McpRuntimeDecision =
  | { mode: "proxy"; url: string; reason: string }
  | { mode: "embedded"; reason: string }
  | { mode: "refuse"; error: string; reason: string };

export interface ResolveMcpModeInput {
  cfg: Pick<BridgeConfig, "role" | "mcp" | "port" | "bindHost">;
  explicitLocal: boolean;
  remoteHub: string;
  localBaseUrl: string;
  localHttpAlive: boolean;
  localSocketAlive: boolean;
  writerLock: Pick<BoardWriterLockInfo, "locked" | "pid" | "lockPath">;
}

/**
 * Decides how `tui-bridge mcp` should run:
 * - Always proxy when a remote Hub URL is configured.
 * - Never start an in-process `BridgeDaemon` when `role === "hub"` or when a local daemon,
 *   Unix socket, or active `board.db` single-writer lock is present.
 * - Allow an embedded in-process daemon ONLY with explicit `--local` AND no live writer lock held.
 */
export function resolveMcpRuntimeMode(input: ResolveMcpModeInput): McpRuntimeDecision {
  const { cfg, explicitLocal, remoteHub, localBaseUrl, localHttpAlive, localSocketAlive, writerLock } = input;

  if (remoteHub) {
    return { mode: "proxy", url: remoteHub, reason: "remote_hub" };
  }

  if (explicitLocal) {
    if (writerLock.locked) {
      return {
        mode: "refuse",
        reason: "writer_lock_held",
        error: `Refusing to start embedded --local MCP daemon: board single-writer lock (${writerLock.lockPath}) is already held by live PID ${writerLock.pid ?? "unknown"}. Omit --local to proxy to the running daemon.`,
      };
    }
    return { mode: "embedded", reason: "explicit_local" };
  }

  if (localHttpAlive) {
    return { mode: "proxy", url: localBaseUrl, reason: "local_http_alive" };
  }
  if (localSocketAlive) {
    return { mode: "proxy", url: localBaseUrl, reason: "local_socket_alive" };
  }
  if (writerLock.locked) {
    return { mode: "proxy", url: localBaseUrl, reason: "writer_lock_held" };
  }
  if (cfg.role === "hub") {
    return { mode: "proxy", url: localBaseUrl, reason: "hub_role_configured" };
  }

  return {
    mode: "refuse",
    reason: "daemon_not_running",
    error: `No running tui-bridge daemon detected at ${localBaseUrl}. Start the daemon (\`tui-bridge daemon\` or \`tui-bridge service install\`), or pass \`--local\` explicitly to run an embedded MCP daemon.`,
  };
}
