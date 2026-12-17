import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, type BridgeConfig } from "@tui-bridge/sdk";
import { WebSocket } from "ws";
import {
  BridgeDaemon,
  checkWebCsrf,
  resolveSafeMediaPath,
  resolveWebAuth,
  webThemeFromOmarchyToml,
} from "../src/index.ts";

function fakeReq(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
}): IncomingMessage {
  return {
    method: opts.method ?? "GET",
    url: opts.url ?? "/",
    headers: opts.headers ?? {},
    socket: { remoteAddress: opts.remoteAddress ?? "127.0.0.1" },
  } as unknown as IncomingMessage;
}

function baseConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    machineName: "test-hub",
    role: "hub",
    port: 0,
    bindHost: "127.0.0.1",
    socketPath: join(tmpdir(), `tb-web-test-${Date.now()}.sock`),
    hubUrl: "",
    authToken: "secret-daemon-token",
    mcp: {
      enabled: true,
      allowActions: [],
      trustTailscaleUsers: ["alice@example.com"],
      tailscaleReadOnly: true,
    },
    web: {
      enabled: true,
      trustTailscaleUsers: ["alice@example.com"],
      tailscaleReadOnly: true,
      mediaRoots: [],
    },
    plugins: {
      disabled: [
        "agents-sessions",
        "agents-t3",
        "agents-herdr",
        "agents-rex",
        "agents-devin",
        "agents-cursor-cloud",
        "work-calendar",
        "work-todoist",
        "work-github",
        "work-linear",
        "usage-aggregator",
        "desk-system",
        "desk-network",
        "desk-docker",
        "desk-herdr",
        "desk-rex",
        "weather",
        "xor",
        "vercel",
        "posthog",
      ],
      userDirs: [],
      config: {},
    },
    ui: { tabs: [], placement: {}, themes: {} },
    board: {
      enabled: true,
      backend: "sqlite",
      xorProject: "board",
      xorDb: "default",
      syncIntervalMs: 60_000,
      defaultLeaseSec: 900,
      humanActor: "alice",
    },
    ...overrides,
  };
}

describe("Web UI auth, CSRF, media proxy, drafts, and wake preview", () => {
  it("enforces Bearer vs loopback Tailscale identity and rejects spoofed non-loopback headers", () => {
    const cfg = baseConfig();

    // Bearer token grants full read+write
    const tok = resolveWebAuth(
      fakeReq({ headers: { authorization: "Bearer secret-daemon-token" }, remoteAddress: "10.0.0.5" }),
      cfg,
    );
    assert.equal(tok.authorized, true);
    assert.equal(tok.mode, "token");
    assert.equal(tok.readOnly, false);

    // Loopback Tailscale header matches trusted user (default read-only)
    const tsRo = resolveWebAuth(
      fakeReq({ headers: { "tailscale-user-login": "Alice@Example.com" }, remoteAddress: "127.0.0.1" }),
      cfg,
    );
    assert.equal(tsRo.authorized, true);
    assert.equal(tsRo.mode, "tailscale");
    assert.equal(tsRo.readOnly, true);

    // Explicit tailscaleReadOnly: false unlocks read+write on loopback
    const tsRw = resolveWebAuth(
      fakeReq({ headers: { "tailscale-user-login": "alice@example.com" }, remoteAddress: "::ffff:127.0.0.1" }),
      baseConfig({ web: { enabled: true, trustTailscaleUsers: ["alice@example.com"], tailscaleReadOnly: false } }),
    );
    assert.equal(tsRw.authorized, true);
    assert.equal(tsRw.readOnly, false);

    // Spoofed remote IP rejected
    const spoofRemote = resolveWebAuth(
      fakeReq({ headers: { "tailscale-user-login": "alice@example.com" }, remoteAddress: "10.0.0.99" }),
      cfg,
    );
    assert.equal(spoofRemote.authorized, false);

    // Non-loopback bindHost rejects Tailscale header even from 127.0.0.1
    const nonLoopbackBind = resolveWebAuth(
      fakeReq({ headers: { "tailscale-user-login": "alice@example.com" }, remoteAddress: "127.0.0.1" }),
      baseConfig({ bindHost: "0.0.0.0" }),
    );
    assert.equal(nonLoopbackBind.authorized, false);

    // Untrusted user rejected
    const untrusted = resolveWebAuth(
      fakeReq({ headers: { "tailscale-user-login": "mallory@example.com" }, remoteAddress: "127.0.0.1" }),
      cfg,
    );
    assert.equal(untrusted.authorized, false);
  });

  it("enforces same-origin CSRF checks for Tailscale ambient auth mutations", () => {
    // Cross-site blocked
    assert.equal(
      checkWebCsrf(
        fakeReq({
          method: "POST",
          headers: { host: "hub.example.ts.net", origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        }),
        "tailscale",
      ).ok,
      false,
    );

    // Mismatched origin blocked even without Sec-Fetch-Site
    assert.equal(
      checkWebCsrf(
        fakeReq({
          method: "PUT",
          headers: { host: "hub.example.ts.net", origin: "https://evil.example" },
        }),
        "tailscale",
      ).ok,
      false,
    );

    // Missing Origin and Sec-Fetch-Site blocked
    assert.equal(
      checkWebCsrf(fakeReq({ method: "DELETE", headers: { host: "hub.example.ts.net" } }), "tailscale").ok,
      false,
    );

    // Same-origin allowed (including X-Forwarded-Host from tailscale serve)
    assert.equal(
      checkWebCsrf(
        fakeReq({
          method: "POST",
          headers: {
            host: "127.0.0.1:7742",
            "x-forwarded-host": "hub.example.ts.net",
            origin: "https://hub.example.ts.net",
            "sec-fetch-site": "same-origin",
          },
        }),
        "tailscale",
      ).ok,
      true,
    );

    // Bearer token requests bypass ambient CSRF check
    assert.equal(
      checkWebCsrf(fakeReq({ method: "POST", headers: { host: "127.0.0.1:7742" } }), "token").ok,
      true,
    );
  });

  it("sandboxes /api/board/media against path traversal, symlink escapes, and disallowed extensions", () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-media-test-"));
    const allowedRoot = join(dir, "allowed");
    const outsideRoot = join(dir, "outside");
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });

    const goodPng = join(allowedRoot, "shot.png");
    const badExt = join(allowedRoot, "secret.toml");
    const outsidePng = join(outsideRoot, "private.png");
    const escapeLink = join(allowedRoot, "escape.png");
    writeFileSync(goodPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(badExt, "auth_token = 'nope'");
    writeFileSync(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    symlinkSync(outsidePng, escapeLink);

    try {
      const ok = resolveSafeMediaPath(goodPng, [allowedRoot]);
      assert.equal(ok.ok, true);
      if (ok.ok) {
        assert.equal(ok.mime, "image/png");
        assert.equal(ok.size, 8);
      }

      const rel = resolveSafeMediaPath("relative/shot.png", [allowedRoot]);
      assert.equal(rel.ok, false);

      const ext = resolveSafeMediaPath(badExt, [allowedRoot]);
      assert.equal(ext.ok, false);
      if (!ext.ok) assert.equal(ext.status, 403);

      const trav = resolveSafeMediaPath(join(allowedRoot, "..", "outside", "private.png"), [allowedRoot]);
      assert.equal(trav.ok, false);
      if (!trav.ok) assert.equal(trav.status, 403);

      const sym = resolveSafeMediaPath(escapeLink, [allowedRoot]);
      assert.equal(sym.ok, false);
      if (!sym.ok) assert.equal(sym.status, 403);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses [web] section from config.toml without treating web as a plugin", () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-web-cfg-"));
    const cfgPath = join(dir, "config.toml");
    writeFileSync(
      cfgPath,
      [
        "[daemon]",
        'role = "hub"',
        "",
        "[web]",
        "enabled = true",
        'trust_tailscale_users = ["alice@example.com"]',
        "tailscale_read_only = false",
        'media_roots = ["~/pictures", "/tmp"]',
      ].join("\n"),
    );
    try {
      const cfg = loadConfig(cfgPath);
      assert.equal(cfg.web?.enabled, true);
      assert.deepEqual(cfg.web?.trustTailscaleUsers, ["alice@example.com"]);
      assert.equal(cfg.web?.tailscaleReadOnly, false);
      assert.equal(cfg.web?.mediaRoots?.length, 2);
      assert.equal("web" in cfg.plugins.config, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves SPA, /api/web/me, HTTP Range media, drafts CRUD, preview-wake, and isolates /ws/spoke", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-web-live-"));
    const distDir = join(dir, "dist");
    const assetsDir = join(distDir, "assets");
    const mediaDir = join(dir, "media");
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<!doctype html><div id='root'>TUI Bridge Web</div>");
    writeFileSync(join(assetsDir, "app.js"), "console.log('ok');");
    const sampleMp4 = join(mediaDir, "clip.mp4");
    writeFileSync(sampleMp4, Buffer.from("0123456789abcdef"));

    const port = 17_800 + Math.floor(Math.random() * 1500);
    const daemon = new BridgeDaemon(
      baseConfig({
        port,
        socketPath: join(dir, "daemon.sock"),
        web: {
          enabled: true,
          distDir,
          trustTailscaleUsers: ["alice@example.com"],
          tailscaleReadOnly: false,
          mediaRoots: [mediaDir],
        },
        board: {
          enabled: true,
          backend: "sqlite",
          dbPath: join(dir, "board.db"),
          xorProject: "board",
          xorDb: "default",
          syncIntervalMs: 60_000,
          defaultLeaseSec: 900,
          humanActor: "alice",
          watchers: [
            {
              name: "eng-mention",
              events: ["message.posted"],
              mention: "@eng-bot",
              targetKind: "webhook",
              target: "https://example.invalid/hook",
              cooldownSec: 30,
            },
          ],
        },
      }),
    );

    await daemon.start({ enableHttp: true, enableUnix: false });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // 1. Static SPA root + client-side route fallback + immutable asset header
      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.match(await rootRes.text(), /TUI Bridge Web/);

      const spaRes = await fetch(`${baseUrl}/board/thr_test`);
      assert.equal(spaRes.status, 200);
      assert.match(await spaRes.text(), /TUI Bridge Web/);

      const assetRes = await fetch(`${baseUrl}/assets/app.js`);
      assert.equal(assetRes.status, 200);
      assert.match(assetRes.headers.get("cache-control") || "", /immutable/);

      // 2. /api/web/me unauthenticated vs Tailscale authenticated (no secret leak)
      const meUnauth = await (await fetch(`${baseUrl}/api/web/me`)).json() as Record<string, unknown>;
      assert.equal(meUnauth["authenticated"], false);
      assert.equal(JSON.stringify(meUnauth).includes("secret-daemon-token"), false);

      const meTs = await (
        await fetch(`${baseUrl}/api/web/me`, {
          headers: { "Tailscale-User-Login": "alice@example.com" },
        })
      ).json() as Record<string, unknown>;
      assert.equal(meTs["authenticated"], true);
      assert.equal(meTs["authMode"], "tailscale");
      assert.equal(meTs["readOnly"], false);

      // 3. Media Range 206 streaming + nosniff
      const rangeRes = await fetch(`${baseUrl}/api/board/media?path=${encodeURIComponent(sampleMp4)}`, {
        headers: {
          "Tailscale-User-Login": "alice@example.com",
          Range: "bytes=2-5",
        },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(rangeRes.headers.get("content-range"), "bytes 2-5/16");
      assert.equal(await rangeRes.text(), "2345");

      // 4. Create thread via same-origin Tailscale mutation (and verify cross-origin rejected)
      const badCsrf = await fetch(`${baseUrl}/api/board/action`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Tailscale-User-Login": "alice@example.com",
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ actionId: "post", args: { channel: "tasks", title: "Blocked", body: "nope" } }),
      });
      assert.equal(badCsrf.status, 403);

      const created = await (
        await fetch(`${baseUrl}/api/board/action`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Tailscale-User-Login": "alice@example.com",
            Origin: baseUrl,
            "Sec-Fetch-Site": "same-origin",
          },
          body: JSON.stringify({
            actionId: "post",
            args: {
              channel: "tasks",
              title: "Test wake preview",
              body: "Initial body",
              labels: { t3_thread: "11111111-1111-1111-1111-111111111111", session_host: "hub-box", session_kind: "t3" },
            },
          }),
        })
      ).json() as { ok: boolean; data?: { thread?: { id: string } } };
      assert.equal(created.ok, true);
      const tid = created.data?.thread?.id;
      assert.ok(tid);

      // 5. Drafts CRUD persisted in board_sync_meta
      const putDraft = await fetch(`${baseUrl}/api/board/threads/${encodeURIComponent(tid)}/draft`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "Tailscale-User-Login": "alice@example.com",
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ body: "Unsent draft reply" }),
      });
      assert.equal(putDraft.status, 200);

      const getDraft = await (
        await fetch(`${baseUrl}/api/board/threads/${encodeURIComponent(tid)}/draft`, {
          headers: { "Tailscale-User-Login": "alice@example.com" },
        })
      ).json() as { ok: boolean; draft: { body: string } | null };
      assert.equal(getDraft.draft?.body, "Unsent draft reply");

      const delDraft = await fetch(`${baseUrl}/api/board/threads/${encodeURIComponent(tid)}/draft`, {
        method: "DELETE",
        headers: {
          "Tailscale-User-Login": "alice@example.com",
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      assert.equal(delDraft.status, 200);
      const afterDel = await (
        await fetch(`${baseUrl}/api/board/threads/${encodeURIComponent(tid)}/draft`, {
          headers: { "Tailscale-User-Login": "alice@example.com" },
        })
      ).json() as { ok: boolean; draft: { body: string } | null };
      assert.equal(afterDel.draft, null);

      // 6. Preview-wake dry run reports linked T3 session, mentions, and matching watcher
      const wake = await (
        await fetch(`${baseUrl}/api/board/preview-wake`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Tailscale-User-Login": "alice@example.com",
          },
          body: JSON.stringify({ threadId: tid, body: "Hey @eng-bot please check this" }),
        })
      ).json() as {
        ok: boolean;
        linkedSession: { kind: string; host: string; sessionId: string } | null;
        watchers: Array<{ name: string }>;
        mentions: string[];
      };
      assert.equal(wake.ok, true);
      assert.equal(wake.linkedSession?.kind, "t3");
      assert.equal(wake.linkedSession?.host, "test-hub");
      assert.deepEqual(wake.mentions, ["@eng-bot"]);
      assert.equal(wake.watchers.some((w) => w.name === "eng-mention"), true);

      // 6b. Posting a reply that matches a watcher records a delivery receipt returned on GET /api/board/threads/:id
      const replyRes = await fetch(`${baseUrl}/api/board/action`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Tailscale-User-Login": "alice@example.com",
          Origin: baseUrl,
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          actionId: "reply",
          args: { threadId: tid, actor: "alice", body: "Ping @eng-bot for delivery receipt test" },
        }),
      });
      assert.equal(replyRes.status, 200);
      const detail = (await (
        await fetch(`${baseUrl}/api/board/threads/${encodeURIComponent(tid)}`, {
          headers: { "Tailscale-User-Login": "alice@example.com" },
        })
      ).json()) as {
        ok: boolean;
        receipts?: Array<{ targetName: string; targetKind: string; status: string }>;
        backendActive?: string;
      };
      assert.equal(detail.ok, true);
      assert.equal(detail.backendActive, "sqlite");
      assert.equal(
        detail.receipts?.some((r) => r.targetName === "eng-mention" && r.targetKind === "webhook"),
        true,
      );

      // 7. /ws/client accepts trusted Tailscale user; /ws/spoke rejects Tailscale-only without Bearer token
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, {
          headers: { "Tailscale-User-Login": "alice@example.com" },
        });
        ws.on("message", () => {
          ws.close();
          resolve();
        });
        ws.on("error", reject);
      });

      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/spoke`, {
          headers: { "Tailscale-User-Login": "alice@example.com" },
        });
        ws.on("open", () => {
          ws.close();
          reject(new Error("/ws/spoke must reject Tailscale-only auth"));
        });
        ws.on("unexpected-response", (_req, res) => {
          assert.equal(res.statusCode, 401);
          resolve();
        });
      });
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps dark and light Omarchy colors.toml into dynamic web CSS variables", () => {
    const dark = webThemeFromOmarchyToml(
      [
        'mode = "dark"',
        'background = "#0e1720"',
        'dark_background = "#0b1118"',
        'darker_background = "#070c10"',
        'foreground = "#d5ceb1"',
        'dark_foreground = "#a09b85"',
        'accent = "#8fb1d7"',
        'green = "#a7c8a5"',
        'yellow = "#c8cd94"',
        'orange = "#d8ab9e"',
        'red = "#d19c8d"',
      ].join("\n"),
      "sample-dusk",
      "gen-1",
    );
    assert.equal(dark.mode, "dark");
    assert.equal(dark.name, "sample-dusk");
    assert.equal(dark.tokens["--shell"], "#070c10");
    assert.equal(dark.tokens["--surface"], "#0e1720");
    assert.equal(dark.tokens["--fg"], "#d5ceb1");
    assert.equal(dark.tokens["--accent"], "#8fb1d7");
    assert.ok(dark.tokens["--btn-bg"]);

    const light = webThemeFromOmarchyToml(
      [
        'background = "#f5f4ef"',
        'foreground = "#1e2024"',
        'accent = "#2b6cb0"',
      ].join("\n"),
      "sample-paper",
    );
    assert.equal(light.mode, "light");
    assert.equal(light.tokens["--fg"], "#1e2024");
    assert.notEqual(light.tokens["--shell"], light.tokens["--surface"]);
  });
});
