import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { decodePngRgba, degreesToCompass } from "../src/custom/weather.ts";
import { buildXorDashboard, summarizeKvEntry } from "../src/custom/xor.ts";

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
});
