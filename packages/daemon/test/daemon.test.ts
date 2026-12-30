import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { definePlugin, type BridgeConfig, type NodeSnapshot } from "@tui-bridge/sdk";
import { WebSocket } from "ws";
import {
  BridgeDaemon,
  BridgeMcpServer,
  BridgeStore,
  collectBridgeVersionInfo,
  parseUpdateLogTail,
} from "../src/index.ts";

function makeTestConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    machineName: "hub-test",
    role: "hub",
    port: 0,
    bindHost: "127.0.0.1",
    socketPath: `/tmp/tui-bridge-test-${process.pid}-${Math.random().toString(36).slice(2, 7)}.sock`,
    hubUrl: "",
    authToken: "secret-test-token",
    mcp: {
      enabled: true,
      allowActions: ["demo-plugin:ping"],
    },
    plugins: {
      disabled: [],
      userDirs: [],
      config: {},
    },
    ui: {
      tabs: [],
      placement: {},
      themes: {},
    },
    board: {
      enabled: true,
      backend: "sqlite",
      dbPath: ":memory:",
      xorProject: "board",
      xorDb: "default",
      syncIntervalMs: 60_000,
      defaultLeaseSec: 900,
      humanActor: "alice",
    },
    ...overrides,
  };
}

describe("@tui-bridge/daemon", () => {
  it("synthesizes attention queue, runs plugin MCP tools, and enforces action allowlists", async () => {
    const demoPlugin = definePlugin({
      id: "demo-plugin",
      name: "Demo",
      version: "0.1.0",
      description: "Demo plugin",
      kind: "agent-source",
      scope: "machine",
      pollIntervalMs: 30_000,
      collect: (ctx) => ({
        agents: [
          {
            id: "a1",
            name: "Fix auth flow",
            kind: "codex",
            kindLabel: "Codex",
            workspace: "api",
            host: ctx.host,
            status: "review",
            statusLabel: "REVIEW READY",
            activity: "Waiting",
            latest: "Tests passed",
            sinceMs: ctx.nowMs() - 120_000,
          },
          {
            id: "a2",
            name: "Refactor router",
            kind: "claude",
            kindLabel: "Claude",
            workspace: "web",
            host: ctx.host,
            status: "working",
            statusLabel: "WORKING",
            activity: "Working",
            latest: "Editing routes",
            sinceMs: ctx.nowMs() - 10_000,
          },
        ],
      }),
      actions: {
        ping: {
          id: "ping",
          description: "Allowlisted ping",
          run: () => ({ ok: true, message: "pong" }),
        },
        nuke: {
          id: "nuke",
          description: "Disallowed action",
          mutating: true,
          run: () => ({ ok: true, message: "boom" }),
        },
      },
      mcpTools: [
        {
          name: "echo",
          description: "Echo input",
          inputSchema: { type: "object", properties: { msg: { type: "string" } } },
          run: (_ctx, args) => ({ echoed: args["msg"] }),
        },
      ],
    });

    const store = new BridgeStore(makeTestConfig(), [{ manifest: demoPlugin, source: "builtin" }]);
    await store.start();

    const snap = store.getBridgeSnapshot();
    assert.equal(snap.agents.length, 2);
    // Attention-first sorting puts review ahead of working
    assert.equal(snap.agents[0]!.id, "a1");
    assert.equal(snap.attention.length, 1);
    assert.match(snap.attention[0]!.title, /Fix auth flow/);

    const mcp = new BridgeMcpServer(store);
    const tools = mcp.listTools();
    assert.ok(tools.some((t) => t.name === "attention_queue"));
    assert.ok(tools.some((t) => t.name === "demo-plugin__echo"));

    // Custom plugin MCP tool works
    const echo = await mcp.callTool("demo-plugin__echo", { msg: "hi" });
    assert.equal(echo.ok, true);
    assert.deepEqual(echo.data, { echoed: "hi" });

    // Allowlisted action succeeds
    const okAct = await mcp.callTool("run_action", { pluginId: "demo-plugin", actionId: "ping" });
    assert.equal(okAct.ok, true);

    // Non-allowlisted action is rejected
    const blockedAct = await mcp.callTool("run_action", { pluginId: "demo-plugin", actionId: "nuke" });
    assert.equal(blockedAct.ok, false);

    store.stop();
  });

  it("merges multi-machine usage snapshots across hub and spoke without double-counting quotas", async () => {
    const makeWindow = (tokens: number, sessions: number, est: number, rep: number) => ({
      key: "7d" as const,
      totalTokens: tokens,
      sessions,
      estimatedCostUsd: est,
      reportedCostUsd: rep,
      dailyTokens: [tokens * 0.4, tokens * 0.6],
      dailyLabels: ["Mon", "Tue"],
      providers: [
        {
          id: "claude",
          label: "Claude",
          tokens,
          sessions,
          estimatedCostUsd: est,
          reportedCostUsd: 0,
          quotaUsedPct: 12,
          quotaLabel: "Weekly",
          resetLabel: "4d",
        },
      ],
    });
    const makeSnap = (scopeLabel: string, tokens: number, sessions: number, est: number, rep: number) => ({
      generatedAt: Date.now(),
      scopeLabel,
      windows: {
        "24h": { ...makeWindow(tokens, sessions, est, rep), key: "24h" as const },
        "7d": makeWindow(tokens, sessions, est, rep),
        "30d": { ...makeWindow(tokens, sessions, est, rep), key: "30d" as const },
        "90d": { ...makeWindow(tokens, sessions, est, rep), key: "90d" as const },
      },
      sources: [{ id: "claude", label: "Claude", status: "ok" as const }],
    });

    const usagePlugin = definePlugin({
      id: "usage-test",
      name: "Usage Test",
      version: "0.1.0",
      description: "Test usage provider",
      kind: "usage-source",
      scope: "machine",
      pollIntervalMs: 30_000,
      collect: () => ({
        usage: makeSnap("hub-test", 1_000_000, 5, 10, 2),
      }),
    });

    const store = new BridgeStore(makeTestConfig(), [{ manifest: usagePlugin, source: "builtin" }]);
    await store.start();
    try {
      store.upsertRemoteNode({
        machine: {
          id: "spoke-1",
          hostname: "laptop-dev",
          os: "darwin",
          arch: "arm64",
          role: "spoke",
          online: true,
          lastSeenMs: Date.now(),
          agentCount: 0,
          attentionCount: 0,
        },
        generatedAt: Date.now(),
        agents: [],
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: makeSnap("laptop-dev", 500_000, 3, 5, 1),
        hostSections: [],
        customWidgets: [],
        attention: [],
        plugins: [],
      });

      const merged = store.getBridgeSnapshot();
      assert.ok(merged.usage);
      assert.equal(merged.usage.scopeLabel, "2 hosts");
      const r7 = merged.usage.windows["7d"];
      assert.equal(r7.totalTokens, 1_500_000);
      assert.equal(r7.sessions, 8);
      assert.equal(r7.estimatedCostUsd, 15);
      assert.equal(r7.reportedCostUsd, 3);
      assert.equal(r7.dailyTokens[0], 600_000);
      assert.equal(r7.providers[0]!.tokens, 1_500_000);
      // Account-wide quota should not be summed (still 12%, not 24%)
      assert.equal(r7.providers[0]!.quotaUsedPct, 12);
    } finally {
      store.stop();
    }
  });

  it("merges multiple local usage-emitting plugins on the hub without inflating host count", async () => {
    const makeWindow = (providerId: string, label: string, tokens: number, est: number, rep: number) => ({
      key: "7d" as const,
      totalTokens: tokens,
      sessions: providerId === "capy" ? 0 : 4,
      estimatedCostUsd: est,
      reportedCostUsd: rep,
      dailyTokens: [tokens * 0.3, tokens * 0.7],
      dailyLabels: ["2026-12-28", "2026-12-29"],
      providers: [
        {
          id: providerId,
          label,
          tokens,
          sessions: providerId === "capy" ? 0 : 4,
          estimatedCostUsd: est,
          reportedCostUsd: rep || null,
          quotaUsedPct: providerId === "capy" ? 91 : 40,
          quotaLabel: providerId === "capy" ? "VM min" : "Weekly",
          resetLabel: "resets 2d",
        },
      ],
    });
    const makeSnap = (
      scopeLabel: string,
      providerId: string,
      label: string,
      tokens: number,
      est: number,
      rep: number,
    ) => ({
      generatedAt: Date.now(),
      scopeLabel,
      windows: {
        "24h": { ...makeWindow(providerId, label, tokens, est, rep), key: "24h" as const },
        "7d": makeWindow(providerId, label, tokens, est, rep),
        "30d": { ...makeWindow(providerId, label, tokens, est, rep), key: "30d" as const },
        "90d": { ...makeWindow(providerId, label, tokens, est, rep), key: "90d" as const },
      },
      sources: [{ id: providerId, label, status: "ok" as const }],
    });

    const localAgg = definePlugin({
      id: "usage-aggregator",
      name: "Usage Agg",
      version: "0.1.0",
      description: "Local usage",
      kind: "usage-source",
      scope: "machine",
      pollIntervalMs: 30_000,
      collect: () => ({ usage: makeSnap("hub-test", "claude", "Claude", 1_000_000, 10, 0) }),
    });
    const capyUsage = definePlugin({
      id: "agents-capy",
      name: "Capy",
      version: "0.1.0",
      description: "Capy account usage",
      kind: "agent-source",
      scope: "account",
      pollIntervalMs: 30_000,
      collect: () => ({ usage: makeSnap("Capy", "capy", "Capy", 2_000_000, 25, 0.4) }),
    });

    const store = new BridgeStore(makeTestConfig(), [
      { manifest: localAgg, source: "builtin" },
      { manifest: capyUsage, source: "builtin" },
    ]);
    await store.start();
    try {
      store.upsertRemoteNode({
        machine: {
          id: "spoke-1",
          hostname: "laptop-dev",
          os: "darwin",
          arch: "arm64",
          role: "spoke",
          online: true,
          lastSeenMs: Date.now(),
          agentCount: 0,
          attentionCount: 0,
        },
        generatedAt: Date.now(),
        agents: [],
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: makeSnap("laptop-dev", "claude", "Claude", 500_000, 5, 0),
        hostSections: [],
        customWidgets: [],
        attention: [],
        plugins: [],
      });

      const merged = store.getBridgeSnapshot();
      assert.ok(merged.usage);
      // 1 hub (merging localAgg + capyUsage) + 1 spoke = "2 hosts", not "3 hosts"
      assert.equal(merged.usage.scopeLabel, "2 hosts");
      const w7 = merged.usage.windows["7d"];
      assert.equal(w7.totalTokens, 3_500_000);
      assert.equal(w7.estimatedCostUsd, 40);
      assert.equal(w7.reportedCostUsd, 0.4);
      assert.equal(w7.providers.length, 2);
      assert.equal(w7.providers[0]!.id, "capy");
      assert.equal(w7.providers[1]!.id, "claude");
      assert.equal(w7.providers[1]!.tokens, 1_500_000);
    } finally {
      store.stop();
    }
  });

  describe("HTTP Streamable MCP & Push-Spoke WS federation", () => {
    const port = 17742 + Math.floor(Math.random() * 1000);
    let daemon: BridgeDaemon;

    before(async () => {
      daemon = new BridgeDaemon(
        makeTestConfig({
          port,
          mcp: {
            enabled: true,
            allowActions: ["*"],
            authToken: "mcp-only-token",
            trustTailscaleUsers: ["alice@example.com"],
            tailscaleReadOnly: true,
          },
          plugins: {
            disabled: [
              "agents-herdr",
              "agents-t3",
              "agents-devin",
              "agents-cursor",
              "agents-rex",
              "agents-sessions",
              "work-calendar",
              "work-todoist",
              "work-github",
              "work-linear",
              "usage-aggregator",
              "desk-network",
              "desk-docker",
            ],
            userDirs: [],
            config: {},
          },
        }),
      );
      await daemon.start({ enableHttp: true, enableUnix: false });
    });

    after(async () => {
      await daemon.stop();
    });

    it("rejects unauthorized requests with self-describing 401 and serves Streamable HTTP MCP on /mcp", async () => {
      const unauth = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers.get("www-authenticate") || "", /Bearer/);
      const unauthJson = (await unauth.json()) as { oauth?: boolean; header?: string; hint?: string };
      assert.equal(unauthJson.oauth, false);
      assert.equal(unauthJson.header, "Authorization: Bearer <token>");
      assert.ok(unauthJson.hint && unauthJson.hint.includes("config.toml"));

      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-test-token",
      };
      const initResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        }),
      });
      assert.equal(initResp.status, 200);
      const initJson = (await initResp.json()) as {
        result?: { serverInfo?: { name?: string }; instructions?: string };
      };
      assert.equal(initJson.result?.serverInfo?.name, "tui-bridge");
      assert.match(initJson.result?.instructions ?? "", /board_task_claim/);
      assert.match(initJson.result?.instructions ?? "", /canonical thread ID/i);

      const callResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "machines_list", arguments: {} },
        }),
      });
      assert.equal(callResp.status, 200);
      const callJson = (await callResp.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      assert.equal(callJson.result?.isError, false);
      const payload = JSON.parse(callJson.result!.content![0]!.text) as { machines: Array<{ hostname: string }> };
      assert.equal(payload.machines[0]!.hostname, "hub-test");

      // fleet_search + refresh + MCP prompts/list & prompts/get
      const searchResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "fleet_search", arguments: { query: "hub-test" } },
        }),
      });
      assert.equal(searchResp.status, 200);
      const searchJson = (await searchResp.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      assert.equal(searchJson.result?.isError, false);
      const searchPayload = JSON.parse(searchJson.result!.content![0]!.text) as { counts: { machines: number } };
      assert.equal(searchPayload.counts.machines, 1);

      const promptsResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "prompts/list" }),
      });
      assert.equal(promptsResp.status, 200);
      const promptsJson = (await promptsResp.json()) as { result?: { prompts?: Array<{ name: string }> } };
      assert.ok(promptsJson.result?.prompts?.some((p) => p.name === "morning_briefing"));

      const getPromptResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "prompts/get",
          params: { name: "triage_blocked_agents" },
        }),
      });
      assert.equal(getPromptResp.status, 200);
      const getPromptJson = (await getPromptResp.json()) as { result?: { messages?: Array<{ content: { text: string } }> } };
      assert.match(getPromptJson.result!.messages![0]!.content.text, /agent_output/);
    });

    it("enforces scoped [mcp] auth_token and opt-in loopback Tailscale identity auth (read-only)", async () => {
      // Scoped [mcp] auth_token works on /mcp...
      const mcpResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer mcp-only-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
      });
      assert.equal(mcpResp.status, 200);

      // ...but does NOT unlock daemon /api/snapshot (Hub/Spoke mesh token required)
      const apiResp = await fetch(`http://127.0.0.1:${port}/api/snapshot`, {
        headers: { Authorization: "Bearer mcp-only-token" },
      });
      assert.equal(apiResp.status, 401);

      // Untrusted Tailscale-User-Login is rejected
      const badTs = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Tailscale-User-Login": "mallory@example.com",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
      });
      assert.equal(badTs.status, 401);

      // Trusted Tailscale-User-Login on loopback allows read-only MCP calls without a token...
      const goodTs = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Tailscale-User-Login": "alice@example.com",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "machines_list", arguments: {} },
        }),
      });
      assert.equal(goodTs.status, 200);
      const goodJson = (await goodTs.json()) as { result?: { isError?: boolean } };
      assert.equal(goodJson.result?.isError, false);

      // ...but blocks mutating run_action when tailscaleReadOnly is true (default)
      const mutTs = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Tailscale-User-Login": "alice@example.com",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "run_action", arguments: { pluginId: "work-todoist", actionId: "complete" } },
        }),
      });
      assert.equal(mutTs.status, 200);
      const mutJson = (await mutTs.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      assert.equal(mutJson.result?.isError, true);
      assert.match(mutJson.result!.content![0]!.text, /Bearer token auth/);
    });

    it("ingests remote spoke snapshots over WS, forwards actions, and detects offline disconnect", async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/spoke`, {
        headers: { Authorization: "Bearer secret-test-token" },
      });

      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const remoteSnapshot: NodeSnapshot = {
        machine: {
          id: "mbp-remote-1",
          hostname: "laptop-dev",
          os: "darwin",
          arch: "arm64",
          role: "spoke",
          tailscaleIp: "100.64.0.99",
          online: true,
          lastSeenMs: Date.now(),
          cpuPct: 18,
          memPct: 44,
          batteryPct: 87,
          agentCount: 1,
          attentionCount: 1,
        },
        generatedAt: Date.now(),
        agents: [
          {
            id: "remote-a1",
            name: "Build iOS widget",
            kind: "claude",
            kindLabel: "Claude",
            workspace: "mobile",
            host: "laptop-dev",
            status: "blocked",
            statusLabel: "APPROVAL",
            activity: "Waiting",
            latest: "Needs permission",
            sinceMs: Date.now() - 60_000,
          },
        ],
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: null,
        hostSections: [],
        customWidgets: [],
        attention: [
          {
            id: "attn-remote-1",
            severity: "critical",
            category: "agent",
            title: "APPROVAL: Build iOS widget",
            subtitle: "Claude · mobile",
            host: "laptop-dev",
            pluginId: "agents-sessions",
          },
        ],
        plugins: [],
      };

      // Handle forwarded action from hub on the spoke side
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; requestId?: string; actionId?: string };
        if (msg.type === "action" && msg.requestId) {
          ws.send(
            JSON.stringify({
              type: "action_result",
              requestId: msg.requestId,
              result: { ok: true, message: `Ran ${msg.actionId} on laptop-dev` },
            }),
          );
        }
      });

      ws.send(JSON.stringify({ type: "snapshot", snapshot: remoteSnapshot }));
      await new Promise((r) => setTimeout(r, 120));

      const merged = daemon.store.getBridgeSnapshot();
      assert.equal(merged.machines.length, 2);
      assert.ok(merged.agents.some((a) => a.host === "laptop-dev" && a.name === "Build iOS widget"));

      // Forward an action from Hub to remote spoke
      const forwarded = await daemon.store.runAction("agents-herdr", "focus", { target: "p1" }, "laptop-dev");
      assert.equal(forwarded.ok, true);
      assert.match(forwarded.message, /laptop-dev/);

      // Disconnect spoke -> hub marks node offline
      ws.close();
      await new Promise((r) => setTimeout(r, 120));
      const afterClose = daemon.store.getBridgeSnapshot();
      const mbp = afterClose.machines.find((m) => m.hostname === "laptop-dev");
      assert.equal(mbp?.online, false);
      assert.ok(afterClose.attention.some((a) => a.title.includes("laptop-dev is offline")));
    });

    it("supports MCP 2026-07-28 protocol validation, resources, structuredContent, and subscriptions/listen SSE", async () => {
      // 1. Initialize negotiates 2026-07-28 + declares resources.subscribe & logging
      const initRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-test-token",
          "MCP-Protocol-Version": "2026-07-28",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: { protocolVersion: "2026-07-28" },
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        }),
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.headers.get("mcp-protocol-version"), "2026-07-28");
      const sessionId = initRes.headers.get("mcp-session-id") || "";
      assert.ok(sessionId.length > 0);
      const initBody = (await initRes.json()) as {
        result: { protocolVersion: string; capabilities: { resources?: { subscribe?: boolean } } };
      };
      assert.equal(initBody.result.protocolVersion, "2026-07-28");
      assert.equal(initBody.result.capabilities.resources?.subscribe, true);

      // 2. Reject header vs _meta protocolVersion mismatch with 400
      const mismatchRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-test-token",
          "MCP-Protocol-Version": "2026-07-28",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "ping",
          _meta: { "io.modelcontextprotocol/protocolVersion": "2025-11-25" },
        }),
      });
      assert.equal(mismatchRes.status, 400);

      // 3. resources/list & resources/read + tools/call structuredContent
      const resList = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "resources/list" }),
      });
      const resListJson = (await resList.json()) as { result: { resources: Array<{ uri: string }> } };
      assert.ok(resListJson.result.resources.some((r) => r.uri === "tui-bridge://attention"));
      assert.ok(resListJson.result.resources.some((r) => r.uri === "tui-bridge://config/ui"));

      const cfgCall = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer secret-test-token" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "config_summary", arguments: {} },
        }),
      });
      const cfgBody = (await cfgCall.json()) as {
        result: { structuredContent?: { machineName?: string }; content: Array<{ text: string }> };
      };
      assert.equal(cfgBody.result.structuredContent?.machineName, "hub-test");

      // 4. 2026 subscriptions/listen upgrades POST to SSE and emits ack + subscriptionId
      const ac = new AbortController();
      const subRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-test-token",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 14,
          method: "subscriptions/listen",
          params: { notifications: { resourceSubscriptions: ["tui-bridge://attention"] } },
        }),
        signal: ac.signal,
      });
      assert.equal(subRes.status, 200);
      assert.match(subRes.headers.get("content-type") || "", /text\/event-stream/);
      const reader = subRes.body!.getReader();
      const firstChunk = await reader.read();
      const text = new TextDecoder().decode(firstChunk.value);
      assert.match(text, /io\.modelcontextprotocol\/subscriptionId/);
      ac.abort();

      // 5. DELETE /mcp tears down session cleanly
      const delRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "DELETE",
        headers: { Authorization: "Bearer secret-test-token", "Mcp-Session-Id": sessionId },
      });
      assert.equal(delRes.status, 204);
    });
  });

  it("collects bridge version/update telemetry and exposes bridge_versions across hub and spokes", async () => {
    // 1. Parse update log tail (including an earlier failure followed by a clean noop)
    const parsed = parseUpdateLogTail([
      "[2026-12-10T12:00:00.000Z] update failed: git fetch failed: fatal: could not resolve host",
      "[2026-12-10T12:00:01.000Z] auto-update end rc=1 (at 60dbe87)",
      "[2026-12-10T13:11:29.546Z] already up to date at d69a62b",
      "[2026-12-10 08:11:29 EST] auto-update end rc=0 (at d69a62b)",
    ].join("\n"));
    assert.equal(parsed.lastUpdateResult, "noop");
    assert.ok(parsed.lastUpdateAt && parsed.lastUpdateAt > 0);
    assert.match(parsed.lastLogError ?? "", /rc=1|git fetch failed/);

    // 2. collectBridgeVersionInfo reads update-status.json, pending markers, and update log
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-ver-"));
    try {
      const logPath = join(dir, "update.log");
      writeFileSync(
        logPath,
        "[2026-12-10T12:05:00.000Z] dependency install failed: ERR_PNPM_FETCH\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "update-status.json"),
        JSON.stringify({
          at: Date.parse("2026-12-10T13:15:00.000Z"),
          iso: "2026-12-10T13:15:00.000Z",
          ok: true,
          result: "updated",
          before: "60dbe87",
          after: "d69a62b",
          install: "skipped",
          restarted: true,
          error: null,
        }),
        "utf8",
      );
      writeFileSync(join(dir, "update-restart-pending"), "d69a62b\n", "utf8");

      const info = collectBridgeVersionInfo({ stateDirectory: dir, logPaths: [logPath] });
      assert.equal(info.lastUpdateResult, "updated");
      assert.equal(info.lastUpdateBefore, "60dbe87");
      assert.equal(info.lastUpdateAfter, "d69a62b");
      assert.equal(info.lastUpdateError, null);
      assert.match(info.lastLogError ?? "", /ERR_PNPM_FETCH/);
      assert.equal(info.pendingInstall, false);
      assert.equal(info.pendingRestart, true);
      assert.ok(info.commit && info.commit !== "unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. MCP bridge_versions reports hub + spokes and detects commit drift (`inSync: false`)
    const store = new BridgeStore(makeTestConfig(), []);
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      store.upsertRemoteNode({
        machine: {
          id: "spoke-mini",
          hostname: "spoke-a",
          os: "darwin",
          arch: "arm64",
          role: "spoke",
          online: true,
          lastSeenMs: Date.now(),
          agentCount: 0,
          attentionCount: 0,
          bridge: {
            version: "0.2.0",
            commit: "0000001",
            branch: "main",
            dirty: false,
            lastUpdateAt: 1796900000000,
            lastUpdateIso: "2026-12-10T12:00:00.000Z",
            lastUpdateResult: "failed",
            lastUpdateError: "update failed: git fetch failed",
            lastLogError: "[2026-12-10T12:00:00.000Z] update failed: git fetch failed",
            pendingInstall: false,
            pendingRestart: false,
          },
        },
        generatedAt: Date.now(),
        agents: [],
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: null,
        hostSections: [],
        customWidgets: [],
        attention: [],
        plugins: [],
      });

      const res = await mcp.callTool("bridge_versions", {});
      assert.equal(res.ok, true);
      const data = res.data as {
        local: string;
        inSync: boolean;
        commits: string[];
        machines: Array<{
          hostname: string;
          commit: string;
          lastUpdateResult: string;
          lastUpdateError: string | null;
          lastLogError: string | null;
        }>;
      };
      assert.equal(data.local, "hub-test");
      assert.equal(data.machines.length, 2);
      assert.equal(data.inSync, false, "different commit SHAs across online machines should mark inSync=false");
      const spokeRow = data.machines.find((m) => m.hostname === "spoke-a")!;
      assert.equal(spokeRow.commit, "0000001");
      assert.equal(spokeRow.lastUpdateResult, "failed");
      assert.match(spokeRow.lastUpdateError ?? "", /git fetch failed/);
      assert.match(spokeRow.lastLogError ?? "", /git fetch failed/);

      // Host filter narrows to single machine
      const filtered = await mcp.callTool("bridge_versions", { host: "spoke-a" });
      assert.equal(filtered.ok, true);
      assert.equal((filtered.data as { machines: unknown[] }).machines.length, 1);
    } finally {
      mcp.stop();
      store.stop();
    }
  });
});
