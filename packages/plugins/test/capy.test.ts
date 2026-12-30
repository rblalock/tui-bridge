import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import type { PluginContext } from "@tui-bridge/sdk";
import { capyPlugin, resetCapyCache, resolveCapyApiKey } from "../src/agents/capy.ts";

function makeCtx(config: Record<string, unknown>): PluginContext {
  return {
    host: "test-hub",
    machineId: "test-hub",
    config,
    globalConfig: {} as PluginContext["globalConfig"],
    cacheDir: "/tmp",
    stateDir: "/tmp",
    nowMs: () => Date.now(),
    log: () => {},
  };
}

describe("@tui-bridge/plugins Capy integration", () => {
  it("collects live/recent Capy threads, Captains, nested subagents, and runs spawn/send/review/usage actions & MCP tools", async () => {
    resetCapyCache();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const nowIso = new Date().toISOString();

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      calls.push({ method: req.method || "GET", url: req.url || "", body: parsedBody });

      const auth = req.headers["authorization"];
      if (auth !== "Bearer capy_test_token_123") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ _tag: "capy/Unauthorized" }));
        return;
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      res.writeHead(200, { "Content-Type": "application/json" });

      if (req.method === "GET" && url.pathname === "/api/v1/projects") {
        res.end(JSON.stringify({ items: [{ id: "proj_1", name: "billing-api", slug: "billing-api" }] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/threads") {
        res.end(
          JSON.stringify({
            items: [
              {
                id: "jam_01WORKING",
                projectId: "proj_1",
                title: "Refactor invoice webhooks",
                status: "working",
                archived: false,
                lastModelId: "anthropic/claude-opus-4-6",
                usage: { llmCredits: 1.1, imageCredits: 0, vmCredits: 0.15, totalCredits: 1.25 },
                createdAt: nowIso,
                updatedAt: nowIso,
              },
              {
                id: "jam_01IDLE",
                projectId: "proj_1",
                title: "Audit retry policy",
                status: "idle",
                archived: false,
                lastModelId: "openai/gpt-5-codex",
                usage: { llmCredits: 0.4, imageCredits: 0, vmCredits: 0.1, totalCredits: 0.5 },
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            ],
            cursor: null,
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/threads/jam_01WORKING/subagents") {
        res.end(
          JSON.stringify({
            items: [
              {
                id: "sub_01A",
                threadId: "jam_01WORKING",
                parentId: "jam_01WORKING",
                subagentPath: "1.1",
                taskPath: "1.1",
                title: "Write webhook signature tests",
                status: "working",
                archived: false,
                usage: { llmCredits: 0.3, imageCredits: 0, vmCredits: 0.05, totalCredits: 0.35 },
                updatedAt: nowIso,
                lastActivityAt: nowIso,
              },
            ],
            cursor: null,
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/subagents")) {
        res.end(JSON.stringify({ items: [], cursor: null }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/threads/jam_01WORKING/messages") {
        res.end(
          JSON.stringify({
            items: [
              {
                id: "ev_001",
                source: "assistant",
                text: "Updated webhook verifier and running full unit suite now.",
                createdAt: nowIso,
              },
            ],
            cursor: null,
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/messages")) {
        res.end(JSON.stringify({ items: [], cursor: null }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/captains") {
        res.end(
          JSON.stringify({
            items: [
              {
                id: "cap_01LEAD",
                projectId: "proj_1",
                title: "Release Captain",
                status: "waiting",
                archived: false,
                lastModelId: "anthropic/claude-sonnet-4-6",
                usage: { totalCredits: 2.5 },
                createdAt: nowIso,
                updatedAt: nowIso,
              },
            ],
            cursor: null,
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/captains/cap_01LEAD/crew") {
        res.end(
          JSON.stringify({
            items: [
              {
                id: "jam_01WORKING",
                title: "Refactor invoice webhooks",
                status: "working",
                usage: { totalCredits: 1.25 },
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/docks") {
        res.end(JSON.stringify({ items: [{ id: "dock_1", name: "dev-box", online: true }] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/usage/balance") {
        res.end(JSON.stringify({ currency: "USD", grantedDollars: 100, usedDollars: 12.5, remainingDollars: 87.5 }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/v1/usage") {
        res.end(JSON.stringify({ totals: { totalCredits: 12.5 } }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/threads") {
        res.end(
          JSON.stringify({
            id: "jam_01NEW",
            projectId: parsedBody?.projectId ?? null,
            title: parsedBody?.title ?? "New thread",
            status: "working",
            archived: false,
            createdAt: nowIso,
            updatedAt: nowIso,
          }),
        );
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/threads/jam_01WORKING/message") {
        res.end(JSON.stringify({ id: "ev_msg_99", queued: false }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/threads/jam_01WORKING/interrupt") {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v1/reviews") {
        res.end(JSON.stringify({ reviewId: "rev_1", requestId: "rnd_1", threadId: "jam_01REV", adopted: false }));
        return;
      }
      res.end(JSON.stringify({}));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const config = { apiKey: "capy_test_token_123", baseUrl, desktopScheme: "web" };
      const ctx = makeCtx(config);
      assert.equal(resolveCapyApiKey(config), "capy_test_token_123");
      assert.equal(capyPlugin.detect!(ctx), true);

      const out = await capyPlugin.collect!(ctx);
      const agents = out.agents ?? [];
      assert.equal(agents.length, 3, "Expected 2 threads + 1 Captain");

      const working = agents.find((a) => a.id === "capy:thread:jam_01WORKING");
      assert.ok(working);
      assert.equal(working.kind, "capy");
      assert.equal(working.workspace, "billing-api");
      assert.equal(working.status, "working");
      assert.equal(working.usageCost, "$1.25");
      assert.equal(working.graph?.length, 1);
      assert.equal(working.graph![0]!.label, "1.1 · Write webhook signature tests");
      assert.equal(working.parentId, "capy:captain:cap_01LEAD");
      assert.equal(working.parentName, "Release Captain");
      assert.match(working.lastTurnSummary || "", /Updated webhook verifier/);

      const captain = agents.find((a) => a.id === "capy:captain:cap_01LEAD");
      assert.ok(captain);
      assert.equal(captain.graph?.length, 1);
      assert.equal(captain.graph![0]!.agentId, "capy:thread:jam_01WORKING");

      // Spawn via MCP tool (resolving project by name!)
      const spawnTool = capyPlugin.mcpTools!.find((t) => t.name === "spawn")!;
      const spawnRes = (await spawnTool.run(ctx, {
        project: "billing-api",
        title: "Add retries",
        message: "Implement exponential backoff",
        requestId: "req-123",
      })) as { ok: boolean; data?: { threadId?: string } };
      assert.equal(spawnRes.ok, true);
      assert.equal(spawnRes.data?.threadId, "jam_01NEW");
      const postCall = calls.find((c) => c.method === "POST" && c.url === "/api/v1/threads");
      assert.equal((postCall?.body as Record<string, unknown>)?.["projectId"], "proj_1");

      // Send steer message
      const sendTool = capyPlugin.mcpTools!.find((t) => t.name === "send")!;
      const sendRes = (await sendTool.run(ctx, {
        threadId: "jam_01WORKING",
        text: "Please check edge cases",
        delivery: "steer",
      })) as { ok: boolean };
      assert.equal(sendRes.ok, true);

      // Start PR review
      const reviewTool = capyPlugin.mcpTools!.find((t) => t.name === "review_pr")!;
      const reviewRes = (await reviewTool.run(ctx, { repo: "acme/billing", prNumber: 42 })) as {
        ok: boolean;
        data?: { reviewId?: string };
      };
      assert.equal(reviewRes.ok, true);
      assert.equal(reviewRes.data?.reviewId, "rev_1");

      // Usage MCP tool
      const usageTool = capyPlugin.mcpTools!.find((t) => t.name === "usage")!;
      const usageRes = (await usageTool.run(ctx, {})) as {
        ok: boolean;
        balance?: { remainingDollars?: number };
      };
      assert.equal(usageRes.ok, true);
      assert.equal(usageRes.balance?.remainingDollars, 87.5);
    } finally {
      resetCapyCache();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
