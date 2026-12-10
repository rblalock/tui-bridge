import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDir, type BridgeVersionInfo } from "@tui-bridge/sdk";

export interface ParsedUpdateLog {
  lastUpdateAt?: number;
  lastUpdateIso?: string;
  lastUpdateResult?: "noop" | "updated" | "failed";
  lastLogError: string | null;
}

const LOG_ERROR_RE =
  /\b(?:update failed|update skipped|dependency install failed|service restart failed|rc=[1-9]\d*|fatal:|ERR_[A-Z0-9_]+|error:|command not found|permission denied|ENOENT|EACCES)\b/i;

function readTail(path: string, maxBytes = 32_768): string | null {
  try {
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (!st.isFile() || st.size === 0) return "";
    const len = Math.min(st.size, maxBytes);
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, st.size - len);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseLeadingTimestamp(line: string): number | undefined {
  // Matches ISO timestamp `[2026-12-10T13:11:29.826Z]` or `[2026-12-10 08:11:29 EST]`
  const iso = line.match(/^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\]/);
  if (iso?.[1]) {
    const ms = Date.parse(iso[1]);
    if (Number.isFinite(ms)) return ms;
  }
  const spaceTs = line.match(/^\[(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\s+[A-Z]{2,5})?)\]/);
  if (spaceTs?.[1]) {
    const ms = Date.parse(spaceTs[1]);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

/** Parses the tail of an auto-update log file to extract the last run timestamp/result and last error line. */
export function parseUpdateLogTail(raw: string): ParsedUpdateLog {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let lastUpdateAt: number | undefined;
  let lastUpdateResult: "noop" | "updated" | "failed" | undefined;
  let lastLogError: string | null = null;

  for (const line of lines) {
    const ts = parseLeadingTimestamp(line);
    if (LOG_ERROR_RE.test(line)) {
      lastLogError = line.length > 300 ? `${line.slice(0, 299)}…` : line;
    }

    if (/already up to date/i.test(line)) {
      lastUpdateResult = "noop";
      if (ts) lastUpdateAt = ts;
    } else if (/updated [0-9a-f]+\.\.[0-9a-f]+|restarted tui-bridge daemon service/i.test(line)) {
      lastUpdateResult = "updated";
      if (ts) lastUpdateAt = ts;
    } else if (/\b(?:update failed|update skipped|dependency install failed|service restart failed)\b/i.test(line)) {
      lastUpdateResult = "failed";
      if (ts) lastUpdateAt = ts;
    } else {
      const endMatch = line.match(/auto-update end rc=(\d+)/i);
      if (endMatch) {
        if (ts) lastUpdateAt = ts;
        if (endMatch[1] !== "0") {
          lastUpdateResult = "failed";
        } else if (!lastUpdateResult) {
          lastUpdateResult = "noop";
        }
      }
    }
  }

  return {
    lastUpdateAt,
    lastUpdateIso: lastUpdateAt ? new Date(lastUpdateAt).toISOString() : undefined,
    lastUpdateResult,
    lastLogError,
  };
}

export function defaultRepoRoot(): string {
  // packages/daemon/src/build-info.ts -> repo root
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

function runGitSync(repoRoot: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export interface CollectBridgeVersionOptions {
  repoRoot?: string;
  stateDirectory?: string;
  home?: string;
  logPaths?: string[];
}

/**
 * Collects local TUI Bridge package version, git HEAD/branch/dirty state,
 * structured last auto-update outcome (`update-status.json`), pending markers,
 * and last error line from the machine's auto-update log.
 */
export function collectBridgeVersionInfo(opts: CollectBridgeVersionOptions = {}): BridgeVersionInfo {
  const repoRoot = opts.repoRoot ?? defaultRepoRoot();
  const stDir = opts.stateDirectory ?? stateDir();
  const home = opts.home ?? homedir();

  let version = "unknown";
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version?: string };
    if (pkg.version) version = pkg.version;
  } catch {
    /* ignore */
  }

  const commit = runGitSync(repoRoot, ["rev-parse", "--short", "HEAD"]) || "unknown";
  const branch = runGitSync(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) || undefined;
  const porcelain = runGitSync(repoRoot, ["status", "--porcelain", "--untracked-files=no"]);
  const dirty = porcelain !== null ? porcelain.length > 0 : undefined;

  const pendingInstall = existsSync(join(stDir, "update-install-pending"));
  const pendingRestart = existsSync(join(stDir, "update-restart-pending"));

  // 1. Read structured status written by `performUpdate()`
  let statusRec: Record<string, unknown> | null = null;
  const statusPath = join(stDir, "update-status.json");
  try {
    if (existsSync(statusPath)) {
      statusRec = JSON.parse(readFileSync(statusPath, "utf8")) as Record<string, unknown>;
    }
  } catch {
    statusRec = null;
  }

  // 2. Scan update logs (macOS launchd ~/Library/Logs/tui-bridge-update.log + XDG state dir logs)
  const candidateLogs = opts.logPaths ?? [
    join(home, "Library", "Logs", "tui-bridge-update.log"),
    join(stDir, "update.log"),
    join(stDir, "tui-bridge-update.log"),
  ];
  let parsedLog: ParsedUpdateLog = { lastLogError: null };
  for (const logPath of candidateLogs) {
    const tail = readTail(logPath);
    if (tail === null) continue;
    const parsed = parseUpdateLogTail(tail);
    if (parsed.lastLogError) parsedLog.lastLogError = parsed.lastLogError;
    if (
      parsed.lastUpdateAt &&
      (!parsedLog.lastUpdateAt || parsed.lastUpdateAt > parsedLog.lastUpdateAt)
    ) {
      parsedLog.lastUpdateAt = parsed.lastUpdateAt;
      parsedLog.lastUpdateIso = parsed.lastUpdateIso;
      parsedLog.lastUpdateResult = parsed.lastUpdateResult;
    } else if (!parsedLog.lastUpdateResult && parsed.lastUpdateResult) {
      parsedLog.lastUpdateResult = parsed.lastUpdateResult;
    }
  }

  const statusAt = typeof statusRec?.["at"] === "number" ? statusRec["at"] : undefined;
  const statusResult =
    statusRec?.["result"] === "noop" ||
    statusRec?.["result"] === "updated" ||
    statusRec?.["result"] === "failed"
      ? statusRec["result"]
      : undefined;

  // Prefer whichever of update-status.json or update log is newer
  const useLogAsLatest =
    Boolean(parsedLog.lastUpdateAt) && (!statusAt || parsedLog.lastUpdateAt! > statusAt);

  const lastUpdateAt = useLogAsLatest ? parsedLog.lastUpdateAt : (statusAt ?? parsedLog.lastUpdateAt);
  const lastUpdateIso = lastUpdateAt
    ? new Date(lastUpdateAt).toISOString()
    : (typeof statusRec?.["iso"] === "string" ? statusRec["iso"] : parsedLog.lastUpdateIso);
  const lastUpdateResult: BridgeVersionInfo["lastUpdateResult"] = useLogAsLatest
    ? (parsedLog.lastUpdateResult ?? "never")
    : (statusResult ?? parsedLog.lastUpdateResult ?? "never");

  const statusErr = typeof statusRec?.["error"] === "string" && statusRec["error"].trim()
    ? statusRec["error"].trim()
    : null;
  const lastUpdateError =
    lastUpdateResult === "failed" ? (statusErr ?? parsedLog.lastLogError) : statusErr;

  return {
    version,
    commit,
    branch,
    dirty,
    lastUpdateAt,
    lastUpdateIso,
    lastUpdateResult,
    lastUpdateBefore:
      typeof statusRec?.["before"] === "string" && statusRec["before"] ? statusRec["before"] : undefined,
    lastUpdateAfter:
      typeof statusRec?.["after"] === "string" && statusRec["after"] ? statusRec["after"] : undefined,
    lastUpdateInstall:
      statusRec?.["install"] === "ran" ||
      statusRec?.["install"] === "skipped" ||
      statusRec?.["install"] === "failed" ||
      statusRec?.["install"] === "not-needed"
        ? statusRec["install"]
        : undefined,
    lastUpdateRestarted:
      typeof statusRec?.["restarted"] === "boolean" ? statusRec["restarted"] : undefined,
    lastUpdateError,
    lastLogError: parsedLog.lastLogError,
    pendingInstall,
    pendingRestart,
  };
}
