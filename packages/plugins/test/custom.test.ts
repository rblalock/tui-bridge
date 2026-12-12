import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { decodePngRgba, degreesToCompass } from "../src/custom/weather.ts";
import { buildXorDashboard, summarizeKvEntry } from "../src/custom/xor.ts";
import {
  buildVercelDashboard,
  isVercelTokenExpiringSoon,
  resolveVercelCliBinary,
  summarizeVercelUsage,
} from "../src/custom/vercel.ts";
import { buildPostHogDashboard } from "../src/custom/posthog.ts";

function makeTinyRgbaPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0; // filter None
    for (let x = 0; x < width * 4; x++) {
      raw[y * (1 + width * 4) + 1 + x] = pixels[y * width * 4 + x]!;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

describe("@tui-bridge/plugins Weather & XOR", () => {
  it("decodes RGBA PNG radar tiles and maps wind degrees to compass directions", () => {
    const px = new Uint8Array([
      255, 0, 128, 255,
      10, 200, 50, 180,
      0, 0, 0, 0,
      40, 80, 220, 255,
    ]);
    const png = makeTinyRgbaPng(2, 2, px);
    const decoded = decodePngRgba(png);
    assert.ok(decoded);
    assert.equal(decoded.width, 2);
    assert.equal(decoded.height, 2);
    assert.deepEqual([...decoded.rgba], [...px]);

    assert.equal(degreesToCompass(0), "N");
    assert.equal(degreesToCompass(112), "ESE");
    assert.equal(degreesToCompass(270), "W");
    assert.equal(degreesToCompass(359), "N");
  });

  it("builds all 4 XOR dashboard cards and surfaces failures/approvals to Attention Queue", () => {
    const kvSum = summarizeKvEntry({
      description: "Prefers TypeScript and zero-dep plugins",
      date: "2026-12-06",
      agent: "claude",
    });
    assert.match(kvSum.preview, /Prefers TypeScript/);
    assert.equal(kvSum.tag, "2026-12-06");

    const { widgets, attention } = buildXorDashboard(
      {
        availableCents: 425,
        availableUsd: "$4.25",
        spentThisMonthCents: 18,
        spentThisMonthUsd: "$0.18",
        usageThisMonthUsd: "$0.1842",
        freeRemainingUsd: "$0.82",
        rules: { monthlyCeilingCents: 500, monthlyCeilingUsd: "$5.00" },
        pendingApprovals: [
          {
            approvalId: "ap_1",
            summary: "Allow agent to reach api.example.com",
            url: "https://systemofreason.com/approve/ap_1",
            requestedBy: "Claude Code",
          },
        ],
      },
      {
        resources: {
          default: [
            { resourceId: "res_1", project: "default", kind: "store", name: "default", purpose: "Shared AI memory", status: "active" },
            { resourceId: "res_2", project: "default", kind: "files", name: "default", purpose: "Artifacts", status: "active" },
            {
              resourceId: "res_3",
              project: "default",
              kind: "page",
              name: "weekly-brief",
              purpose: "Executive summary",
              status: "active",
              summary: { visibility: "public", version: 3, link: "https://systemofreason.com/p/weekly-brief" },
            },
            {
              resourceId: "res_4",
              project: "default",
              kind: "schedule",
              name: "hourly-check",
              purpose: "Monitor endpoint",
              status: "active",
              summary: { when: "every hour", failures_in_row: 2, paused: false },
            },
            {
              resourceId: "res_5",
              project: "default",
              kind: "agent",
              name: "research-bot",
              purpose: "Daily digest",
              status: "active",
              summary: { model: "claude-sonnet", running: false, paused: false, last_outcome: "failed", last_reason: "timeout" },
            },
          ],
        },
      },
      [
        {
          project: "default",
          store: "default",
          key: "memory/user/style",
          value: { description: "Concise replies", date: "2026-12-06" },
        },
      ],
      [
        {
          project: "default",
          space: "default",
          path: "reports/q4-plan.md",
          size: 4096,
          createdAt: new Date(Date.now() - 600_000).toISOString(),
        },
      ],
      "https://systemofreason.com",
      "dev-box",
      true,
    );

    assert.equal(widgets.length, 4);
    assert.deepEqual(
      widgets.map((w) => w.id),
      ["xor-account", "xor-memory", "xor-pages-files", "xor-automations"],
    );
    assert.ok(widgets.every((w) => w.defaultTab === "xor"));
    // Clickable page URL preserved
    const pageRow = widgets[2]!.rows?.find((r) => r.id === "page:res_3");
    assert.equal(pageRow?.actions?.[0]?.args?.["url"], "https://systemofreason.com/p/weekly-brief");
    // Approval + failing schedule + failed agent all surfaced to attention queue
    assert.equal(attention.length, 3);
    assert.ok(attention.some((a) => a.title.includes("approval")));
    assert.ok(attention.some((a) => a.title.includes("hourly-check")));
    assert.ok(attention.some((a) => a.title.includes("research-bot")));
  });

  it("builds Vercel dashboard cards with worldMap, build curve, 7d edge usage, loadAction modals, and Attention Queue", () => {
    const now = Date.now();
    const usage = summarizeVercelUsage(
      [
        {
          date: "2026-12-01T00:00:00.000Z",
          request_hit_count: 6000,
          request_miss_count: 4000,
          bandwidth_outgoing_bytes: 500_000_000,
          function_invocation_successful_count: 3500,
          function_invocation_error_count: 0,
          breakdown: {
            requests: [{ name: "acme-web", percent: 70 }, { name: "acme-api", percent: 30 }],
            bandwidth: [{ name: "acme-web", percent: 80 }],
            function_invocations: [{ name: "acme-api", percent: 90 }],
          },
        },
        {
          date: "2026-12-02T00:00:00.000Z",
          request_hit_count: 9000,
          request_miss_count: 6000,
          bandwidth_outgoing_bytes: 750_000_000,
          function_invocation_successful_count: 5200,
          function_invocation_error_count: 30,
          breakdown: {
            requests: [{ name: "acme-web", percent: 60 }, { name: "acme-api", percent: 40 }],
            bandwidth: [{ name: "acme-web", percent: 75 }],
            function_invocations: [{ name: "acme-api", percent: 85 }],
          },
        },
      ],
      [{ date: "2026-12-02T00:00:00.000Z", build_completed_count: 14, build_failed_count: 1, build_build_seconds: 900 }],
    );
    assert.ok(usage);
    assert.equal(usage.totalRequests, 25_000);
    assert.equal(usage.cacheHitPct, 60);
    assert.equal(usage.topProjects[0]!.name, "acme-web");

    const { widgets, attention } = buildVercelDashboard(
      [
        {
          id: "prj_1",
          name: "acme-web",
          framework: "nextjs",
          serverlessFunctionRegion: "iad1",
          webAnalytics: { enabled: true },
          targets: {
            production: {
              id: "dpl_ok_1",
              url: "acme-web.vercel.app",
              readyState: "READY",
              createdAt: now - 120_000,
              alias: ["acme.example.com"],
            },
          },
        },
        {
          id: "prj_2",
          name: "acme-api",
          framework: "vite",
          serverlessFunctionRegion: "fra1",
        },
      ],
      [
        {
          uid: "dpl_err_1",
          name: "acme-web",
          projectId: "prj_1",
          url: "acme-web-fail.vercel.app",
          inspectorUrl: "https://vercel.com/acme/acme-web/dpl_err_1",
          readyState: "ERROR",
          target: "production",
          created: now - 30_000,
          buildingAt: now - 60_000,
          ready: now - 30_000,
          regions: ["iad1", "lhr1"],
          meta: { githubCommitRef: "main", githubCommitMessage: "fix edge cache" },
        },
        {
          uid: "dpl_ok_1",
          name: "acme-web",
          projectId: "prj_1",
          url: "acme-web-ok.vercel.app",
          readyState: "READY",
          target: "production",
          created: now - 180_000,
          buildingAt: now - 220_000,
          ready: now - 180_000,
          regions: ["iad1"],
        },
        {
          uid: "dpl_ok_2",
          name: "acme-api",
          projectId: "prj_2",
          url: "acme-api-ok.vercel.app",
          readyState: "READY",
          target: "preview",
          created: now - 400_000,
          buildingAt: now - 425_000,
          ready: now - 400_000,
          regions: ["fra1"],
        },
      ],
      [
        { name: "acme.example.com", verified: true, expiresAt: now + 10 * 86_400_000, renew: true },
        { name: "docs.example.com", verified: true, expiresAt: now + 200 * 86_400_000, renew: true },
      ],
      null,
      "dev-box",
      "acme-team",
      "vercel",
      usage,
      [{ id: "ev_1", type: "deployment", created: now - 60_000, text: "You deployed acme-web to production" }],
      "acme-team",
    );

    assert.equal(widgets.length, 3);
    assert.deepEqual(
      widgets.map((w) => w.id),
      ["vercel-deploys", "vercel-projects", "vercel-analytics"],
    );
    assert.ok(widgets.every((w) => w.defaultTab === "vercel"));
    // Build time curve emitted
    assert.equal(widgets[0]!.meters?.length, 1);
    assert.equal(widgets[0]!.meters![0]!.history?.length, 3);
    // Deploy row carries async build_logs modal loader
    const failedRow = widgets[0]!.rows?.find((r) => r.id.includes("dpl_err_1"));
    assert.equal(failedRow?.detail?.loadAction?.id, "build_logs");
    assert.equal(failedRow?.detail?.loadAction?.pluginId, "vercel");
    // Projects card carries worldMap canvas and runtime_logs loader
    assert.ok(widgets[1]!.canvas?.worldMap);
    assert.ok(widgets[1]!.canvas!.worldMap!.points.length >= 2);
    const projRow = widgets[1]!.rows?.find((r) => r.id.includes("prj_1"));
    assert.equal(projRow?.detail?.loadAction?.id, "runtime_logs");
    // Card 3: Traffic & Usage curve + top traffic project + activity event (no static domain list!)
    assert.equal(widgets[2]!.title, "TRAFFIC & USAGE");
    assert.equal(widgets[2]!.meters?.length, 1);
    assert.ok(widgets[2]!.rows?.some((r) => r.id === "vtraffic:acme-web"));
    assert.ok(widgets[2]!.rows?.some((r) => r.id === "vev:ev_1"));
    // Failed prod build + expiring domain (silent!) + function error spike all surfaced to Attention Queue
    assert.equal(attention.length, 3);
    assert.ok(attention.some((a) => a.title.includes("acme-web") && a.severity === "high"));
    assert.ok(attention.some((a) => a.title.includes("acme.example.com") && a.severity === "high"));
    assert.ok(attention.some((a) => a.title.includes("Functions") && a.severity === "high"));
  });

  it("detects expiring Vercel CLI OAuth tokens (seconds & ms) and resolves pnpm-installed vercel CLI", () => {
    const nowMs = 1_797_100_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    // Unix seconds (Vercel CLI auth.json format)
    assert.equal(isVercelTokenExpiringSoon(nowSec - 60, nowMs), true);
    assert.equal(isVercelTokenExpiringSoon(nowSec + 120, nowMs), true); // within 5m buffer
    assert.equal(isVercelTokenExpiringSoon(nowSec + 3600, nowMs), false);
    // Unix milliseconds
    assert.equal(isVercelTokenExpiringSoon(nowMs + 60_000, nowMs), true);
    assert.equal(isVercelTokenExpiringSoon(nowMs + 3_600_000, nowMs), false);
    assert.equal(isVercelTokenExpiringSoon(undefined, nowMs), false);

    // Finds ~/.local/share/pnpm/vercel even when not on PATH
    const fakeHome = mkdtempSync(join(tmpdir(), "tui-bridge-vercel-bin-"));
    try {
      const pnpmBin = join(fakeHome, ".local", "share", "pnpm");
      mkdirSync(pnpmBin, { recursive: true });
      const shim = join(pnpmBin, "vercel");
      writeFileSync(shim, "#!/bin/sh\nexit 0\n");
      assert.equal(resolveVercelCliBinary(fakeHome), shim);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("builds PostHog dashboard cards with geo worldMap, Web Vitals, errors, and flags", () => {
    const nowIso = new Date().toISOString();
    const { widgets, attention } = buildPostHogDashboard(
      "Acme Prod",
      "12345",
      "https://us.posthog.com",
      {
        windowLabel: "24h",
        uniqueUsers: 1840,
        pageviews: 6420,
        totalEvents: 18_900,
        series: [120, 180, 260, 410, 520, 490, 610, 580],
        axisLabels: ["24h", "16h", "8h", "now"],
        topPages: [
          { path: "/", views: 2400, users: 980 },
          { path: "/pricing", views: 1100, users: 540 },
        ],
        vitals: { lcpMs: 1850, inpMs: 88, ttfbMs: 240 },
      },
      [
        { country: "US", lat: 37.7, lon: -122.4, events: 4200 },
        { country: "GB", lat: 51.5, lon: -0.1, events: 1100 },
      ],
      [
        {
          id: "ev_1",
          event: "$pageview",
          timestamp: nowIso,
          distinctId: "user_42",
          url: "https://acme.example.com/pricing",
          country: "US",
          propertiesJson: '{"$browser":"Chrome","$os":"macOS"}',
        },
      ],
      [
        {
          type: "TypeError",
          message: "Cannot read properties of undefined (reading 'checkout')",
          count: 24,
          users: 11,
          lastSeen: nowIso,
          url: "https://acme.example.com/checkout",
          browser: "Safari",
        },
      ],
      [
        { id: 1, key: "new-onboarding", name: "New Onboarding", active: true, rollout_percentage: 50 },
        { id: 2, key: "dark-checkout", name: "Dark Checkout", active: false, rollout_percentage: 0 },
      ],
      "dev-box",
    );

    assert.equal(widgets.length, 3);
    assert.deepEqual(
      widgets.map((w) => w.id),
      ["posthog-traffic", "posthog-geo-events", "posthog-errors-flags"],
    );
    assert.ok(widgets.every((w) => w.defaultTab === "posthog"));
    // Card 1: Traffic curve + Web Vitals
    assert.equal(widgets[0]!.meters?.length, 1);
    assert.ok(widgets[0]!.keyValues?.some((kv) => kv.label === "Vitals" && kv.value.includes("LCP 1.9s")));
    // Card 2: Geo worldMap + live event row with JSON detail
    assert.equal(widgets[1]!.canvas?.worldMap?.points.length, 2);
    const evRow = widgets[1]!.rows?.[0];
    assert.ok(evRow?.detail?.body.includes("Chrome"));
    // Card 3: Exception attention item + feature flag rows
    assert.equal(attention.length, 1);
    assert.ok(attention[0]!.title.includes("TypeError"));
    assert.equal(attention[0]!.severity, "critical");
    assert.ok(widgets[2]!.rows?.some((r) => r.primary.includes("new-onboarding") && r.right === "50%"));
  });
});
