import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { BridgeConfig } from "@tui-bridge/sdk";
import {
  BoardEngine,
  BridgeMcpServer,
  BridgeStore,
  matchesChannelPatterns,
  matchesLabelFilter,
  type XorSqlTransport,
} from "../src/index.ts";

function makeInMemoryXorTransport(opts: { readOnly?: boolean } = {}): {
  transport: XorSqlTransport;
  remoteDb: DatabaseSync;
  batches: Array<Array<{ sql: string; params?: unknown[] }>>;
} {
  const remoteDb = new DatabaseSync(":memory:");
  const batches: Array<Array<{ sql: string; params?: unknown[] }>> = [];
  const transport: XorSqlTransport = {
    async ensureDatabase() {
      return { ok: true };
    },
    async sqlRead(_project, _db, sql, params = []) {
      const rows = remoteDb.prepare(sql).all(...(params as (string | number | null)[])) as Record<string, unknown>[];
      return { ok: true, rows };
    },
    async sqlWriteBatch(_project, _db, statements) {
      if (opts.readOnly) return { ok: false, error: "Read-only access key" };
      batches.push(statements);
      remoteDb.exec("BEGIN");
      try {
        for (const s of statements) {
          if (s.params && s.params.length > 0) {
            remoteDb.prepare(s.sql).run(...(s.params as (string | number | null)[]));
          } else {
            remoteDb.exec(s.sql);
          }
        }
        remoteDb.exec("COMMIT");
        return { ok: true };
      } catch (err) {
        remoteDb.exec("ROLLBACK");
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
  return { transport, remoteDb, batches };
}

describe("@tui-bridge/daemon Coordination Board", () => {
  it("enforces atomic task claim leases, lease expiry, DAG dependency unblocking, proposals, and schedules", async () => {
    const firedSchedules: string[] = [];
    const board = new BoardEngine({
      config: {
        dbPath: ":memory:",
        backend: "sqlite",
        defaultLeaseSec: 60,
        humanActor: "alice",
        channels: [{ name: "dev/mobile", description: "iOS & Android work", mode: "queue", autoDispatch: true }],
      },
      onScheduleFired: (sch) => firedSchedules.push(sch.id),
    });
    await board.start();

    try {
      // Default channels + custom configured [[board.channels]] seeded
      const channels = board.listChannels();
      assert.deepEqual(
        channels.map((c) => c.name),
        ["tasks", "lounge", "ops", "general", "dev/mobile"],
      );
      assert.equal(channels.find((c) => c.name === "dev/mobile")?.autoDispatch, true);

      // 1. Task + dependent downstream task (DAG)
      const t1 = board.createThread({
        channel: "dev/api",
        title: "Fix cache invalidation race",
        kind: "task",
        author: "alice",
        priority: 10,
        labels: { kind: "bug", repo: "api" },
      });
      assert.equal(t1.thread.status, "ready");

      const t2 = board.createThread({
        channel: "dev/api",
        title: "Deploy patched API build",
        kind: "task",
        author: "alice",
        dependsOn: [t1.thread.id],
      });
      assert.equal(t2.thread.status, "blocked");

      // 2. Atomic claim: first agent wins, second gets task_claimed
      const c1 = board.claimTask({ channel: "dev/", labels: { kind: "bug" }, actor: "claude@box", leaseSec: 120 });
      assert.equal(c1.ok, true);
      assert.equal(c1.thread?.id, t1.thread.id);
      assert.equal(c1.thread?.claimedBy, "claude@box");

      const c2 = board.claimTask({ threadId: t1.thread.id, actor: "codex@mac" });
      assert.equal(c2.ok, false);
      assert.equal(c2.reason, "task_claimed");
      assert.equal(c2.claimedBy, "claude@box");

      // 3. Lease expiry automatically returns task to ready
      const expired = board.expireStaleLeases(Date.now() + 180_000);
      assert.equal(expired, 1);
      assert.equal(board.getThread(t1.thread.id)?.thread.status, "ready");

      // Re-claim and complete -> automatically unblocks t2!
      const c3 = board.claimTask({ threadId: t1.thread.id, actor: "codex@mac" });
      assert.equal(c3.ok, true);
      const settled = board.settleTask(t1.thread.id, {
        action: "complete",
        actor: "codex@mac",
        summary: "Merged PR #42",
      });
      assert.equal(settled.ok, true);
      assert.equal(board.getThread(t2.thread.id)?.thread.status, "ready");

      // 4. Lounge proposal -> Attention Queue -> Approve into ready task
      const prop = board.createThread({
        channel: "lounge",
        title: "Add bundle size budget check in CI",
        body: "Noticed build assets grew 18% this week — want me to wire a budget check?",
        kind: "proposal",
        author: "sre-bot",
      });
      const attn = board.getAttentionItems("dev-box");
      assert.ok(attn.some((a) => a.id === `board-proposal:${prop.thread.id}`));

      const approved = board.approveProposal(prop.thread.id, { actor: "alice", targetChannel: "tasks" });
      assert.equal(approved.ok, true);
      assert.equal(approved.thread?.kind, "task");
      assert.equal(approved.thread?.status, "ready");
      assert.equal(approved.thread?.channel, "tasks");

      // 5. Scheduled follow-up fires and appends internal reminder note
      const sch = board.scheduleFollowUp({
        threadId: t2.thread.id,
        actor: "codex@mac",
        prompt: "Verify preview health check",
        runAtMs: Date.now() - 1000,
      });
      assert.equal(sch.ok, true);
      const fired = board.fireDueSchedules();
      assert.equal(fired.length, 1);
      assert.deepEqual(firedSchedules, [sch.schedule!.id]);
      const t2Full = board.getThread(t2.thread.id);
      assert.ok(t2Full?.messages.some((m) => m.author === "scheduler" && m.noSync === true));

      // 6. Monotonic cursor event log
      const events = board.readEvents({ sinceCursor: 0, limit: 100 });
      assert.ok(events.some((e) => e.type === "task.claimed"));
      assert.ok(events.some((e) => e.type === "task.ready"));
      assert.ok(events.some((e) => e.type === "proposal.approved"));
      assert.ok(events.some((e) => e.type === "schedule.fired"));
    } finally {
      board.stop();
    }
  });

  it("syncs bidirectionally with XOR SQLite transport and gracefully falls back when XOR is read-only", async () => {
    const { transport, remoteDb, batches } = makeInMemoryXorTransport();
    const board = new BoardEngine({
      config: { dbPath: ":memory:", backend: "xor", xorProject: "board", xorDb: "default" },
      xorTransport: transport,
    });
    await board.start();

    try {
      assert.equal(board.getSnapshot().backendActive, "xor");
      const created = board.createThread({
        channel: "tasks",
        title: "Verify edge cache headers",
        kind: "task",
        author: "claude@box",
      });
      const claimed = board.claimTask({ threadId: created.thread.id, actor: "claude@box" });
      assert.equal(claimed.ok, true);
      await board.flushXor();

      // Verify local write mirrored into remote XOR SQLite using guarded `changes() > 0` claim
      const remoteRow = remoteDb.prepare(`SELECT status, claimed_by FROM board_threads WHERE id = ?`).get(created.thread.id) as Record<string, unknown>;
      assert.equal(remoteRow["status"], "claimed");
      assert.equal(remoteRow["claimed_by"], "claude@box");
      assert.ok(batches.some((b) => b.some((s) => s.sql.includes("changes() > 0"))));

      // Simulate a remote cloud/mobile agent writing directly into XOR SQLite
      const now = Date.now();
      remoteDb
        .prepare(
          `INSERT INTO board_threads (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
           VALUES ('th_remote01', 'lounge', 'Idea from mobile ChatGPT', 'proposal', 'open', 'chatgpt-ios', '', '', NULL, 40, '{}', '[]', '', '', ?, ?)`,
        )
        .run(now, now);
      remoteDb
        .prepare(
          `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
           VALUES ('msg_remote01', 'th_remote01', 'chatgpt-ios', 'We should add weekly cost digests.', '{}', 0, ?)`,
        )
        .run(now);
      remoteDb
        .prepare(
          `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at)
           VALUES ('proposal.created', 'lounge', 'th_remote01', 'msg_remote01', 'chatgpt-ios', '{}', ?)`,
        )
        .run(now);

      const syncRes = await board.syncFromXor();
      assert.equal(syncRes.error, undefined);
      assert.ok(syncRes.merged >= 1);
      const syncedThread = board.getThread("th_remote01");
      assert.equal(syncedThread?.thread.title, "Idea from mobile ChatGPT");
      assert.equal(syncedThread?.messages[0]?.author, "chatgpt-ios");
    } finally {
      board.stop();
    }

    // Read-only XOR key falls back gracefully to local sqlite without crashing
    const ro = makeInMemoryXorTransport({ readOnly: true });
    const fallbackBoard = new BoardEngine({
      config: { dbPath: ":memory:", backend: "auto", xorProject: "board", xorDb: "default" },
      xorTransport: ro.transport,
    });
    await fallbackBoard.start();
    try {
      const snap = fallbackBoard.getSnapshot();
      assert.equal(snap.backendActive, "sqlite");
      assert.match(snap.xorError || "", /read-only/i);
    } finally {
      fallbackBoard.stop();
    }
  });

  it("exposes Board MCP tools and enforces readOnlyOnly guard", async () => {
    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/nonexistent-board-test.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: [] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 20_000,
        defaultLeaseSec: 600,
        humanActor: "alice",
      },
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      const toolNames = mcp.listTools().map((t) => t.name);
      assert.ok(toolNames.includes("board_channels"));
      assert.ok(toolNames.includes("board_read"));
      assert.ok(toolNames.includes("board_post"));
      assert.ok(toolNames.includes("board_task_claim"));

      const denied = await mcp.callTool("board_post", { channel: "tasks", title: "Blocked write" }, { readOnlyOnly: true });
      assert.equal(denied.ok, false);

      const posted = await mcp.callTool("board_post", {
        channel: "tasks",
        title: "MCP task",
        kind: "task",
        actor: "codex",
      });
      assert.equal(posted.ok, true);
      const threadId = ((posted.data as { thread?: { id?: string } }).thread?.id ?? "");
      assert.ok(threadId.startsWith("th_"));

      const claimed = await mcp.callTool("board_task_claim", { threadId, actor: "claude" });
      assert.equal(claimed.ok, true);

      const res = mcp.readResource("tui-bridge://board");
      assert.equal(res.ok, true);
      assert.match(res.text, /MCP task/);

      // board_inbox is read-only and works even when readOnlyOnly=true
      const inboxRes = await mcp.callTool(
        "board_inbox",
        { actor: "claude" },
        { readOnlyOnly: true },
      );
      assert.equal(inboxRes.ok, true);
      const inbox = inboxRes.data as { hasWork: boolean; counts: { assigned: number } };
      assert.equal(inbox.hasWork, true);
      assert.equal(inbox.counts.assigned, 1);

      // board_labels enforces readOnlyOnly and optimistic ifMatch
      const lblDenied = await mcp.callTool(
        "board_labels",
        { threadId, set: { state: "review" }, actor: "claude" },
        { readOnlyOnly: true },
      );
      assert.equal(lblDenied.ok, false);

      const lblSet = await mcp.callTool("board_labels", {
        threadId,
        set: { state: "open", pr: "101" },
        actor: "claude",
      });
      assert.equal(lblSet.ok, true);

      const lblConflict = await mcp.callTool("board_labels", {
        threadId,
        set: { state: "merged" },
        ifMatch: { state: "review" },
        actor: "codex",
      });
      assert.equal(lblConflict.ok, false);
      assert.equal((lblConflict.data as { reason?: string }).reason, "label_mismatch");

      const lblOk = await mcp.callTool("board_labels", {
        threadId,
        set: { state: "review" },
        ifMatch: { state: "open|draft", pr: "*" },
        actor: "claude",
      });
      assert.equal(lblOk.ok, true);
      assert.equal((lblOk.data as { labels?: Record<string, string> }).labels?.["state"], "review");
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("supports smart label filters (OR / exists), zero-waste board_inbox, optimistic ifMatch, and zero-token watchers", async () => {
    // 1. Label & channel match helpers
    assert.equal(matchesLabelFilter({ state: "draft", pr: "42", repo: "api" }, { state: "open|draft", pr: "*" }), true);
    assert.equal(matchesLabelFilter({ state: "merged", pr: "42" }, { state: "open|draft" }), false);
    assert.equal(matchesLabelFilter({ state: "open" }, { pr: "*" }), false);
    assert.equal(matchesChannelPatterns("dev/api", ["dev/"]), true);
    assert.equal(matchesChannelPatterns("ops", ["dev/"]), false);
    assert.equal(matchesChannelPatterns("anything", ["*"]), true);

    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/nonexistent-board-watcher-test.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: [] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 20_000,
        defaultLeaseSec: 600,
        humanActor: "alice",
        watchers: [
          {
            name: "ops-alerts",
            events: ["task.created", "message.posted"],
            channels: ["ops", "dev/"],
            labels: { severity: "p0|p1" },
            ignoreActors: ["self-bot"],
            targetKind: "attention",
            target: "cmd",
            cooldownSec: 60,
          },
        ],
      },
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    try {
      const board = store.board!;
      // Task in dev/api matching worker's labels & channels
      const tApi = board.createThread({
        channel: "dev/api",
        title: "Fix P1 latency regression",
        kind: "task",
        author: "alice",
        labels: { repo: "api", state: "open", severity: "p1" },
      });
      // Task in dev/mobile (should NOT show up in api worker's inbox)
      board.createThread({
        channel: "dev/mobile",
        title: "iOS icon tweak",
        kind: "task",
        author: "alice",
        labels: { repo: "mobile", state: "open" },
      });
      // Task directly assigned to worker in another channel (SHOULD show up in assigned!)
      const tAssigned = board.createThread({
        channel: "tasks",
        title: "Audit API keys",
        kind: "task",
        author: "alice",
        assignee: "worker-api",
      });
      // Mention in #lounge
      const lounge = board.createThread({
        channel: "lounge",
        title: "Architecture RFC",
        body: "Hey @worker-api can you check this migration plan?",
        kind: "discussion",
        author: "grok",
      });

      const first = board.getInbox({
        actor: "worker-api",
        channels: ["dev/api"],
        labels: { state: "open|draft" },
        sinceCursor: 0,
      });
      assert.equal(first.hasWork, true);
      assert.equal(first.counts.assigned, 1);
      assert.equal(first.assigned[0]?.id, tAssigned.thread.id);
      assert.equal(first.counts.ready, 1);
      assert.equal(first.ready[0]?.id, tApi.thread.id);
      assert.equal(first.counts.mentions, 1);
      assert.equal(first.mentions[0]?.id, lounge.thread.id);

      // Advancing sinceCursor suppresses already-seen mentions while keeping open assigned/ready work
      const second = board.getInbox({
        actor: "worker-api",
        channels: ["dev/api"],
        labels: { state: "open|draft" },
        sinceCursor: first.cursor,
      });
      assert.equal(second.counts.mentions, 0);
      assert.equal(second.counts.assigned, 1);
      assert.equal(second.counts.ready, 1);

      // Optimistic label update prevents double-handoff race
      const bad = board.updateLabels(tApi.thread.id, {
        set: { state: "in_review" },
        ifMatch: { state: "blocked" },
        actor: "worker-api",
      });
      assert.equal(bad.ok, false);
      assert.equal(bad.reason, "label_mismatch");

      // Zero-token watcher fired on tApi (dev/ + severity: p1) and surfaced in Attention Queue
      const snap = store.getBridgeSnapshot();
      assert.ok(snap.attention.some((a) => a.id.startsWith("board-watcher:ops-alerts:")));

      // Cooldown prevents re-firing for the same thread immediately
      const replyEv = board.reply(tApi.thread.id, { author: "grok", body: "Following up" });
      assert.equal(replyEv.ok, true);
      assert.equal(board.matchWatchers(replyEv.event!).length, 0);

      // ignoreActors prevents self-loops even on brand new threads
      const selfTask = board.createThread({
        channel: "ops",
        title: "Self-posted P0 note",
        kind: "task",
        author: "self-bot",
        labels: { severity: "p0" },
      });
      assert.equal(board.matchWatchers(selfTask.event).length, 0);

      // Canonical agent deduplication across Hub SSH + Spoke local collection
      store.upsertRemoteNode({
        machine: {
          id: "m-mac",
          hostname: "studio-mac",
          os: "darwin",
          arch: "arm64",
          role: "spoke",
          online: true,
          lastSeenMs: Date.now(),
          agentCount: 1,
          attentionCount: 0,
        },
        generatedAt: Date.now(),
        agents: [
          {
            id: "herdr-core:studio-mac/t4",
            name: "Local Spoke Agent",
            kind: "codex",
            kindLabel: "Codex · Herdr",
            workspace: "api",
            host: "studio-mac",
            status: "working",
            statusLabel: "WORKING",
            activity: "Working",
            latest: "Running tests",
            sinceMs: Date.now(),
          },
        ],
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: null,
        hostSections: [],
        customWidgets: [],
        attention: [],
        plugins: [],
      });
      // Re-ingesting the same canonical id keeps count at 1 (no duplicates)
      const dedupSnap = store.getBridgeSnapshot();
      assert.equal(dedupSnap.agents.filter((a) => a.id === "herdr-core:studio-mac/t4").length, 1);
    } finally {
      store.stop();
    }
  });
});
