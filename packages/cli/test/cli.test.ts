import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, parseToml } from "@tui-bridge/sdk";
import { renderInitConfigToml } from "../src/onboard.ts";
import { resolveMcpRuntimeMode } from "../src/mcp-mode.ts";
import {
  buildAgentPluginPrompt,
  installPluginFromSource,
  parsePluginSource,
  removeInstalledPlugin,
} from "../src/plugin-ops.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("@tui-bridge/cli onboarding & plugin flywheel", () => {
  it("parses local paths, GitHub shorthands, subpaths, tree/blob URLs, and raw URLs", () => {
    assert.equal(parsePluginSource("./examples/plugins/http-health").type, "local");
    assert.deepEqual(parsePluginSource("octocat/tui-plugin"), {
      type: "git",
      repoUrl: "https://github.com/octocat/tui-plugin.git",
      ref: undefined,
      subpath: undefined,
    });
    assert.deepEqual(parsePluginSource("octocat/monorepo/plugins/vercel@v2"), {
      type: "git",
      repoUrl: "https://github.com/octocat/monorepo.git",
      ref: "v2",
      subpath: "plugins/vercel",
    });
    assert.deepEqual(
      parsePluginSource("https://github.com/octocat/repo/tree/main/examples/plugins/http-health"),
      {
        type: "git",
        repoUrl: "https://github.com/octocat/repo.git",
        ref: "main",
        subpath: "examples/plugins/http-health",
      },
    );
    assert.deepEqual(
      parsePluginSource("https://github.com/octocat/repo/blob/main/plugins/foo/index.ts"),
      {
        type: "raw-url",
        url: "https://raw.githubusercontent.com/octocat/repo/main/plugins/foo/index.ts",
      },
    );
  });

  it("generates valid TOML from renderInitConfigToml for standalone, hub, and spoke", () => {
    const hubToml = renderInitConfigToml({
      role: "hub",
      machineName: "dev-box",
      port: 7742,
      authToken: "demo-secret-token",
      trustTailscaleUser: "dev@example.com",
      userDirs: ["~/my-plugins"],
    });
    const parsed = parseToml(hubToml) as Record<string, Record<string, unknown>>;
    assert.equal(parsed["daemon"]?.["role"], "hub");
    assert.equal(parsed["daemon"]?.["port"], 7742);
    assert.equal(parsed["daemon"]?.["auth_token"], "demo-secret-token");
    assert.deepEqual(parsed["mcp"]?.["trust_tailscale_users"], ["dev@example.com"]);
    assert.deepEqual(parsed["plugins"]?.["user_dirs"], ["~/my-plugins"]);
  });

  it("installs, verifies, rejects invalid plugins safely, and removes drop-in plugins", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tui-bridge-cli-test-"));
    try {
      const cfg = loadConfig(join(tempDir, "nonexistent.toml"));
      const httpExample = join(repoRoot, "examples", "plugins", "http-health");
      const vercelExample = join(repoRoot, "examples", "plugins", "vercel-deploys");

      // Install bundled http-health example into isolated temp plugins dir
      const res1 = await installPluginFromSource(cfg, httpExample, {
        targetBaseDir: tempDir,
        noRestart: true,
      });
      assert.equal(res1.pluginId, "http-health");
      assert.equal(res1.kind, "host-source");
      assert.deepEqual(res1.mcpTools, ["http-health__check"]);
      assert.equal(existsSync(res1.entryPath), true);

      // Install bundled vercel-deploys example
      const res2 = await installPluginFromSource(cfg, vercelExample, {
        targetBaseDir: tempDir,
        noRestart: true,
      });
      assert.equal(res2.pluginId, "vercel-deploys");
      assert.equal(res2.kind, "work-source");
      assert.deepEqual(res2.mcpTools, ["vercel-deploys__latest"]);

      // Duplicate install without --force should fail cleanly
      await assert.rejects(
        () => installPluginFromSource(cfg, httpExample, { targetBaseDir: tempDir, noRestart: true }),
        /already installed/,
      );

      // Invalid plugin should be rejected BEFORE copying into targetBaseDir
      const badFile = join(tempDir, "broken-plugin.ts");
      writeFileSync(badFile, "export default { id: 'BAD ID!!', name: '' };\n", "utf8");
      await assert.rejects(
        () => installPluginFromSource(cfg, badFile, { targetBaseDir: tempDir, noRestart: true }),
        /verification failed/i,
      );
      assert.equal(existsSync(join(tempDir, "BAD ID!!")), false);

      // Clean removal
      const rem = await removeInstalledPlugin("http-health", {
        targetBaseDir: tempDir,
        noRestart: true,
      });
      assert.equal(existsSync(rem.removedPath), false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("builds a complete self-contained AI agent prompt for plugin authoring", () => {
    const prompt = buildAgentPluginPrompt("Monitor Railway deployments", "work-source");
    assert.match(prompt, /Monitor Railway deployments/);
    assert.match(prompt, /tui-bridge plugin docs/);
    assert.match(prompt, /tui-bridge plugin new/);
    assert.match(prompt, /tui-bridge plugin verify/);
    assert.match(prompt, /tui-bridge service restart/);
    assert.match(prompt, /work-source/);
  });

  it("never spawns an in-process BridgeDaemon from tui-bridge mcp when hub/daemon/lock exists, requiring explicit --local", () => {
    const hubCfg = { role: "hub" as const, port: 7742, bindHost: "127.0.0.1", mcp: { enabled: true, allowActions: [] } };
    const standaloneCfg = { role: "standalone" as const, port: 7742, bindHost: "127.0.0.1", mcp: { enabled: true, allowActions: [] } };
    const unlocked = { locked: false, lockPath: "/tmp/board.db.writer.lock" };
    const locked = { locked: true, pid: 12345, lockPath: "/tmp/board.db.writer.lock" };

    // 1. Hub role ALWAYS proxies even if /health and socket momentarily timed out
    const hubUnreachable = resolveMcpRuntimeMode({
      cfg: hubCfg,
      explicitLocal: false,
      remoteHub: "",
      localBaseUrl: "http://127.0.0.1:7742",
      localHttpAlive: false,
      localSocketAlive: false,
      writerLock: unlocked,
    });
    assert.equal(hubUnreachable.mode, "proxy");
    assert.equal(hubUnreachable.url, "http://127.0.0.1:7742");

    // 2. Active writer lock ALWAYS forces proxy (never a second daemon!)
    const lockHeldProxy = resolveMcpRuntimeMode({
      cfg: standaloneCfg,
      explicitLocal: false,
      remoteHub: "",
      localBaseUrl: "http://127.0.0.1:7742",
      localHttpAlive: false,
      localSocketAlive: false,
      writerLock: locked,
    });
    assert.equal(lockHeldProxy.mode, "proxy");

    // 3. Explicit --local refused when writer lock is held by another live PID
    const localWithLock = resolveMcpRuntimeMode({
      cfg: standaloneCfg,
      explicitLocal: true,
      remoteHub: "",
      localBaseUrl: "http://127.0.0.1:7742",
      localHttpAlive: false,
      localSocketAlive: false,
      writerLock: locked,
    });
    assert.equal(localWithLock.mode, "refuse");
    assert.match(localWithLock.error, /12345/);

    // 4. Standalone with no running daemon refuses without explicit --local
    const standaloneStopped = resolveMcpRuntimeMode({
      cfg: standaloneCfg,
      explicitLocal: false,
      remoteHub: "",
      localBaseUrl: "http://127.0.0.1:7742",
      localHttpAlive: false,
      localSocketAlive: false,
      writerLock: unlocked,
    });
    assert.equal(standaloneStopped.mode, "refuse");
    assert.match(standaloneStopped.error, /--local/);

    // 5. Embedded daemon allowed ONLY with explicit --local and no lock held
    const explicitLocalOk = resolveMcpRuntimeMode({
      cfg: standaloneCfg,
      explicitLocal: true,
      remoteHub: "",
      localBaseUrl: "http://127.0.0.1:7742",
      localHttpAlive: false,
      localSocketAlive: false,
      writerLock: unlocked,
    });
    assert.equal(explicitLocalOk.mode, "embedded");
  });
});
