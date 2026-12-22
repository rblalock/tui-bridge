import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildWindow, formatLocalDay, priceBucketTokens } from "../src/usage/aggregator.ts";

describe("@tui-bridge/plugins usage aggregator", () => {
  it("uses local timezone calendar days instead of UTC so evening hours never drop day 1 or today", () => {
    // 2026-12-22T00:53:00Z is 2026-12-21 19:53 in America/New_York
    const nowMs = Date.parse("2026-12-22T00:53:00Z");
    assert.equal(formatLocalDay(nowMs, "America/New_York"), "2026-12-21");

    const buckets = [
      {
        day: "2026-12-15",
        provider: "codex",
        model: "gpt-6.3-astra",
        totals: { uncachedInputTokens: 1000, cachedInputTokens: 9000, cacheCreationTokens: 0, outputTokens: 500 },
        costUsd: 200,
        costSource: "modelPriced",
        sessions: 224,
      },
      {
        day: "2026-12-21",
        provider: "antigravity",
        model: "gemini-4-neon",
        totals: { uncachedInputTokens: 200, cachedInputTokens: 800, cacheCreationTokens: 0, outputTokens: 100 },
        costUsd: 12.5,
        costSource: "modelPriced",
        sessions: 3,
      },
    ];

    const w7 = buildWindow("7d", buckets, new Map(), nowMs, "America/New_York");
    assert.deepEqual(w7.dailyLabels, [
      "2026-12-15",
      "2026-12-16",
      "2026-12-17",
      "2026-12-18",
      "2026-12-19",
      "2026-12-20",
      "2026-12-21",
    ]);
    assert.equal(w7.totalTokens, 11600);
    assert.equal(w7.sessions, 227);
    assert.equal(w7.estimatedCostUsd, 212.5);

    const w24 = buildWindow("24h", buckets, new Map(), nowMs, "America/New_York");
    assert.deepEqual(w24.dailyLabels, ["2026-12-21"]);
    assert.equal(w24.totalTokens, 1100);
    assert.equal(w24.sessions, 3);
    assert.equal(w24.estimatedCostUsd, 12.5);
  });

  it("prices backfill tokens using both bare and provider-prefixed LiteLLM rate keys", () => {
    const rates = {
      "gpt-6.3-astra": {
        input_cost_per_token: 0.000008,
        cache_read_input_token_cost: 0.0000004,
        output_cost_per_token: 0.00004,
      },
      "gemini/gemini-4-neon": {
        input_cost_per_token: 0.000003,
        cache_read_input_token_cost: 0.00000015,
        output_cost_per_token: 0.000015,
      },
    };
    const codexCost = priceBucketTokens(rates, "codex", "gpt-6.3-astra", 1_000_000, 10_000_000, 0, 100_000);
    assert.ok(Math.abs(codexCost - 16.0) < 1e-6);

    const gemCost = priceBucketTokens(rates, "antigravity", "gemini-4-neon", 1_000_000, 10_000_000, 0, 100_000);
    assert.ok(Math.abs(gemCost - 6.0) < 1e-6);
  });
});
