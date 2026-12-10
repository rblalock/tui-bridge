import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { safeExec } from "@tui-bridge/sdk";

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code?: number;
}

export type ExecFn = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

export interface UpdateOptions {
  repoRoot: string;
  exec?: ExecFn;
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export interface UpdateOutcome {
  ok: boolean;
  /** "noop" = already at origin/main; "updated" = HEAD moved and service handled; "failed" */
  result: "noop" | "updated" | "failed";
  before: string;
  after: string;
  install: "ran" | "skipped" | "failed" | "not-needed";
  restarted: boolean;
  messages: string[];
}

const DEP_FILE_RE = /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$/;

export function stateDir(home = homedir()): string {
  return join(home, ".local", "state", "tui-bridge");
}

function readMarker(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf8").trim() || null : null;
  } catch {
    return null;
  }
}

function writeMarker(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${value}\n`);
}

function clearMarker(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    /* ignore */
  }
}

export interface PersistedUpdateStatus {
  at: number;
  iso: string;
  ok: boolean;
  result: "noop" | "updated" | "failed";
  before: string;
  after: string;
  install: "ran" | "skipped" | "failed" | "not-needed";
  restarted: boolean;
  error: string | null;
}

function writeUpdateStatus(dir: string, outcome: UpdateOutcome, lastError: string | null): void {
  try {
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const record: PersistedUpdateStatus = {
      at: now,
      iso: new Date(now).toISOString(),
      ok: outcome.ok,
      result: outcome.result,
      before: outcome.before ? outcome.before.slice(0, 7) : "",
      after: outcome.after ? outcome.after.slice(0, 7) : "",
      install: outcome.install,
      restarted: outcome.restarted,
      error: lastError,
    };
    writeFileSync(join(dir, "update-status.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  } catch {
    /* non-fatal status write failure */
  }
}

/**
 * Unattended-safe update:
 * - refuses to touch a dirty tree or diverged history (logged, exit 1)
 * - no-op when HEAD already equals origin/main (unless a previous install is pending)
 * - skips pnpm install when no dependency manifest/lockfile changed between old and new HEAD
 * - runs pnpm install with CI=true so pnpm never waits for a TTY prompt
 * - restarts the service only after HEAD moved (or a pending install finished) and install succeeded/skipped;
 *   a failed pull or failed install leaves the running daemon alone
 */
export async function performUpdate(opts: UpdateOptions): Promise<UpdateOutcome> {
  const exec: ExecFn = opts.exec ?? ((c, a, o) => safeExec(c, a, o));
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const env = opts.env ?? process.env;
  const messages: string[] = [];
  let lastError: string | null = null;
  const say = (line: string) => {
    messages.push(line);
    opts.log?.(line);
  };
  const fail = (line: string) => {
    lastError = line;
    messages.push(line);
    opts.logError?.(line);
  };

  const git = (args: string[], timeoutMs = 20_000) => exec("git", ["-C", opts.repoRoot, ...args], { timeoutMs });
  const dir = stateDir(home);
  const installPendingPath = join(dir, "update-install-pending");
  const restartPendingPath = join(dir, "update-restart-pending");

  const outcome: UpdateOutcome = {
    ok: false,
    result: "failed",
    before: "",
    after: "",
    install: "not-needed",
    restarted: false,
    messages,
  };

  const finish = (): UpdateOutcome => {
    writeUpdateStatus(dir, outcome, outcome.ok ? null : lastError);
    return outcome;
  };

  const headRes = await git(["rev-parse", "HEAD"]);
  if (!headRes.ok) {
    fail(`update failed: cannot read HEAD: ${headRes.stderr.trim()}`);
    return finish();
  }
  const before = headRes.stdout.trim();
  outcome.before = before;
  outcome.after = before;

  const dirty = await git(["status", "--porcelain", "--untracked-files=no"]);
  if (!dirty.ok) {
    fail(`update failed: git status failed: ${dirty.stderr.trim()}`);
    return finish();
  }
  if (dirty.stdout.trim()) {
    fail(`update skipped: working tree in ${opts.repoRoot} has local changes; leaving the daemon alone`);
    return finish();
  }

  const fetch = await git(["fetch", "--quiet", "origin", "main"], 60_000);
  if (!fetch.ok) {
    fail(`update failed: git fetch failed: ${(fetch.stderr || fetch.stdout).trim()}`);
    return finish();
  }
  const remoteRes = await git(["rev-parse", "origin/main"]);
  if (!remoteRes.ok) {
    fail(`update failed: cannot read origin/main: ${remoteRes.stderr.trim()}`);
    return finish();
  }
  const remote = remoteRes.stdout.trim();

  let after = before;
  if (remote !== before) {
    const ff = await git(["merge-base", "--is-ancestor", before, remote]);
    if (!ff.ok) {
      fail(`update skipped: local main (${before.slice(0, 7)}) is ahead of or diverged from origin/main (${remote.slice(0, 7)}); leaving the daemon alone`);
      return finish();
    }
    const pull = await git(["merge", "--ff-only", "origin/main"]);
    if (!pull.ok) {
      fail(`update failed: fast-forward failed: ${(pull.stderr || pull.stdout).trim()}; leaving the daemon alone`);
      return finish();
    }
    after = (await git(["rev-parse", "HEAD"])).stdout.trim();
    outcome.after = after;
    say(`updated ${before.slice(0, 7)}..${after.slice(0, 7)} (fast-forward)`);
  }

  const moved = after !== before;
  const installPending = readMarker(installPendingPath);
  const restartPending = readMarker(restartPendingPath);

  if (!moved && !installPending && !restartPending) {
    outcome.ok = true;
    outcome.result = "noop";
    say(`already up to date at ${after.slice(0, 7)}`);
    return finish();
  }

  // Decide whether dependencies changed. Compare from the oldest relevant commit so a
  // retried pending install still sees the dependency change that triggered it.
  let needInstall = false;
  if (installPending) {
    needInstall = true;
  } else if (moved) {
    const diff = await git(["diff", "--name-only", before, after]);
    const files = diff.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    needInstall = files.some((f) => DEP_FILE_RE.test(f));
  }

  if (needInstall) {
    const pnpmCheck = await exec("which", ["pnpm"], { timeoutMs: 3000 });
    const installEnv = { ...env, CI: "true" };
    const install = pnpmCheck.ok
      ? await exec("pnpm", ["--dir", opts.repoRoot, "install"], { timeoutMs: 180_000, env: installEnv })
      : await exec("npx", ["-y", "pnpm@10", "--dir", opts.repoRoot, "install"], { timeoutMs: 240_000, env: installEnv });
    if (!install.ok) {
      writeMarker(installPendingPath, after);
      outcome.install = "failed";
      fail(`dependency install failed (will retry next run; daemon left running on previous code): ${(install.stderr || install.stdout).trim().slice(0, 800)}`);
      return finish();
    }
    clearMarker(installPendingPath);
    outcome.install = "ran";
    say("dependencies installed (pnpm install, CI=true)");
  } else if (moved) {
    outcome.install = "skipped";
    say("dependency files unchanged; skipped pnpm install");
  }

  // Restart only now: code is on disk and dependencies are in place.
  const restart = await restartService(exec, platform, home, uid);
  if (restart === "failed") {
    writeMarker(restartPendingPath, after);
    fail("service restart failed (will retry next run)");
    return finish();
  }
  clearMarker(restartPendingPath);
  outcome.restarted = restart === "restarted";
  say(restart === "restarted" ? "restarted tui-bridge daemon service" : "no tui-bridge service installed; nothing to restart");
  outcome.ok = true;
  outcome.result = "updated";
  return finish();
}

const LOCK_STALE_MS = 15 * 60_000;

/** Exclusive lock so a scheduled run and a manual run never overlap. Stale locks (>15 min) are broken. */
export function acquireUpdateLock(home = homedir()): (() => void) | null {
  const lock = join(stateDir(home), "update.lock");
  mkdirSync(dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lock, "wx");
      writeFileSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => clearMarker(lock);
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue;
      }
      return null;
    }
  }
  return null;
}

async function restartService(
  exec: ExecFn,
  platform: NodeJS.Platform,
  home: string,
  uid: number,
): Promise<"restarted" | "none" | "failed"> {
  if (platform === "linux") {
    const active = await exec("systemctl", ["--user", "is-active", "tui-bridge.service"], { timeoutMs: 3000 });
    const installed = await exec("systemctl", ["--user", "cat", "tui-bridge.service"], { timeoutMs: 3000 });
    if (!installed.ok) return "none";
    void active;
    const r = await exec("systemctl", ["--user", "restart", "tui-bridge.service"], { timeoutMs: 15_000 });
    return r.ok ? "restarted" : "failed";
  }
  if (platform === "darwin") {
    const plistPath = join(home, "Library", "LaunchAgents", "dev.tuibridge.daemon.plist");
    if (!existsSync(plistPath)) return "none";
    const r = await exec("launchctl", ["kickstart", "-k", `gui/${uid}/dev.tuibridge.daemon`], { timeoutMs: 10_000 });
    if (r.ok) return "restarted";
    // Fall back to unload/load if the job is not loaded in the gui domain.
    await exec("launchctl", ["unload", plistPath], { timeoutMs: 4000 });
    const load = await exec("launchctl", ["load", "-w", plistPath], { timeoutMs: 5000 });
    return load.ok ? "restarted" : "failed";
  }
  return "none";
}

export async function describeVersion(repoRoot: string, exec?: ExecFn): Promise<string> {
  const run: ExecFn = exec ?? ((c, a, o) => safeExec(c, a, o));
  let version = "unknown";
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version?: string };
    if (pkg.version) version = pkg.version;
  } catch {
    /* ignore */
  }
  const sha = await run("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { timeoutMs: 3000 });
  const branch = await run("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 3000 });
  const dirty = await run("git", ["-C", repoRoot, "status", "--porcelain", "--untracked-files=no"], { timeoutMs: 3000 });
  const commit = sha.ok ? sha.stdout.trim() : "unknown";
  const br = branch.ok ? branch.stdout.trim() : "";
  const isDirty = dirty.ok && dirty.stdout.trim() ? "-dirty" : "";
  return `tui-bridge ${version} (${commit}${isDirty}${br ? `, ${br}` : ""})`;
}
