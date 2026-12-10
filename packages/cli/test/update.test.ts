import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { describeVersion, performUpdate, type ExecFn } from "../src/update.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }).trim();
}

describe("tui-bridge update (unattended-safe)", () => {
  let root: string;
  let origin: string;
  let clone: string;
  let home: string;
  let calls: string[][];

  const exec: ExecFn = async (cmd, args, opts) => {
    if (cmd === "git") {
      try {
        const stdout = execFileSync("git", args, { encoding: "utf8", env: { ...process.env, ...(opts?.env ?? {}) } });
        return { ok: true, stdout, stderr: "" };
      } catch (e) {
        const err = e as { stdout?: string; stderr?: string };
        return { ok: false, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
      }
    }
    calls.push([cmd, ...args, opts?.env?.CI === "true" ? "CI=true" : "CI=unset"]);
    if (cmd === "launchctl" || cmd === "systemctl") return { ok: true, stdout: "", stderr: "" };
    if (cmd === "which") return { ok: true, stdout: "/usr/bin/pnpm", stderr: "" };
    if (cmd === "pnpm" && failInstall) return { ok: false, stdout: "", stderr: "ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY" };
    return { ok: true, stdout: "", stderr: "" };
  };
  let failInstall = false;

  const run = () => performUpdate({ repoRoot: clone, exec, platform: "darwin", home, uid: 501 });
  const restarted = () => calls.some((c) => c[0] === "launchctl" && c[1] === "kickstart");
  const installed = () => calls.find((c) => c[0] === "pnpm");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tb-update-"));
    origin = join(root, "origin.git");
    clone = join(root, "clone");
    home = join(root, "home");
    calls = [];
    failInstall = false;
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(join(home, "Library", "LaunchAgents", "dev.tuibridge.daemon.plist"), "<plist/>");
    execFileSync("git", ["init", "--bare", "-b", "main", origin]);
    const seed = join(root, "seed");
    mkdirSync(seed);
    git(seed, "init", "-b", "main");
    writeFileSync(join(seed, "package.json"), '{"name":"x"}\n');
    writeFileSync(join(seed, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(seed, "app.ts"), "1\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "init");
    git(seed, "remote", "add", "origin", origin);
    git(seed, "push", "origin", "main");
    execFileSync("git", ["clone", origin, clone]);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function pushUpstream(file: string, content: string) {
    const seed = join(root, "seed");
    writeFileSync(join(seed, file), content);
    git(seed, "commit", "-am", `change ${file}`);
    git(seed, "push", "origin", "main");
  }

  it("is a no-op and does not restart when origin/main has not moved", async () => {
    const out = await run();
    assert.equal(out.ok, true);
    assert.equal(out.result, "noop");
    assert.equal(restarted(), false);
    assert.equal(installed(), undefined);
  });

  it("fast-forwards, skips install when dependency files are unchanged, and restarts", async () => {
    pushUpstream("app.ts", "2\n");
    const out = await run();
    assert.equal(out.ok, true);
    assert.equal(out.result, "updated");
    assert.equal(out.install, "skipped");
    assert.equal(installed(), undefined);
    assert.equal(restarted(), true);
    assert.equal(git(clone, "rev-parse", "HEAD"), git(clone, "rev-parse", "origin/main"));
  });

  it("runs pnpm install with CI=true when the lockfile changed", async () => {
    pushUpstream("pnpm-lock.yaml", "lockfileVersion: '9.0'\n# changed\n");
    const out = await run();
    assert.equal(out.install, "ran");
    assert.ok(installed()?.includes("CI=true"));
    assert.equal(restarted(), true);
  });

  it("leaves the daemon alone when install fails, and retries on the next run", async () => {
    pushUpstream("pnpm-lock.yaml", "lockfileVersion: '9.0'\n# changed\n");
    failInstall = true;
    const out = await run();
    assert.equal(out.ok, false);
    assert.equal(out.install, "failed");
    assert.equal(restarted(), false);
    assert.ok(existsSync(join(home, ".local", "state", "tui-bridge", "update-install-pending")));

    calls = [];
    failInstall = false;
    const retry = await run();
    assert.equal(retry.ok, true);
    assert.equal(retry.install, "ran");
    assert.equal(restarted(), true);
    assert.equal(existsSync(join(home, ".local", "state", "tui-bridge", "update-install-pending")), false);
  });

  it("refuses a dirty working tree without restarting", async () => {
    pushUpstream("app.ts", "3\n");
    writeFileSync(join(clone, "app.ts"), "local edit\n");
    const out = await run();
    assert.equal(out.ok, false);
    assert.equal(restarted(), false);
  });

  it("refuses diverged history without restarting", async () => {
    pushUpstream("app.ts", "4\n");
    writeFileSync(join(clone, "local.ts"), "x\n");
    git(clone, "add", ".");
    git(clone, "commit", "-m", "local");
    const out = await run();
    assert.equal(out.ok, false);
    assert.match(out.messages.join("\n"), /diverged/);
    assert.equal(restarted(), false);
  });

  it("describes version with commit without launching the TUI", async () => {
    const v = await describeVersion(clone, exec);
    assert.match(v, /^tui-bridge unknown \([0-9a-f]+, main\)$/);
  });

  it("persists structured update-status.json on both failed and successful runs", async () => {
    pushUpstream("app.ts", "status-test\n");
    writeFileSync(join(clone, "app.ts"), "dirty-change\n");
    const failed = await run();
    assert.equal(failed.ok, false);
    const statusPath = join(home, ".local", "state", "tui-bridge", "update-status.json");
    assert.ok(existsSync(statusPath));
    const failedRec = JSON.parse(readFileSync(statusPath, "utf8")) as {
      ok: boolean;
      result: string;
      error: string | null;
    };
    assert.equal(failedRec.ok, false);
    assert.equal(failedRec.result, "failed");
    assert.match(failedRec.error ?? "", /local changes/);

    git(clone, "checkout", "--", "app.ts");
    const okRun = await run();
    assert.equal(okRun.ok, true);
    const okRec = JSON.parse(readFileSync(statusPath, "utf8")) as {
      ok: boolean;
      result: string;
      before: string;
      after: string;
      error: string | null;
    };
    assert.equal(okRec.ok, true);
    assert.equal(okRec.result, "updated");
    assert.equal(okRec.error, null);
    assert.notEqual(okRec.before, okRec.after);
  });
});
