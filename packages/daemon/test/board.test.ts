import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { parseBoardFilterQuery, type AgentItem, type BridgeConfig } from "@tui-bridge/sdk";
import {
  BoardEngine,
  BoardProgressMirror,
  BridgeMcpServer,
  BridgeStore,
  checkBoardWriterLock,
  extractSessionRefs,
  formatMirroredSummary,
  isLocalTempMessageId,
  isTrivialTurnSummary,
  matchesChannelPatterns,
  matchesLabelFilter,
  normalizeWorkspaceSlug,
  redactSecrets,
  signStandardWebhook,
  type XorBoardStreamOptions,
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

  it("mirrors local mutations via blessed XOR board_* ops with ID parity and zero duplicates on sync", async () => {
    const { transport: baseTransport, remoteDb, batches } = makeInMemoryXorTransport();
    const opsCalled: Array<{ op: string; params: Record<string, unknown> }> = [];
    let remoteSeq = 0;

    const blessedTransport: XorSqlTransport = {
      ...baseTransport,
      async boardOp(_project, _db, op, params) {
        opsCalled.push({ op, params });
        const now = Date.now() + 25;
        if (op === "board_channel_create") {
          remoteDb
            .prepare(`INSERT OR IGNORE INTO board_channels (name, description, mode, auto_dispatch, created_at) VALUES (?, ?, ?, ?, ?)`)
            .run(
              String(params["name"]),
              String(params["description"] ?? ""),
              String(params["mode"] ?? "queue"),
              params["auto_dispatch"] ? 1 : 0,
              now,
            );
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('channel.created', ?, '', '', ?, '{}', ?)`)
            .run(String(params["name"]), String(params["actor"] ?? "agent"), now);
          return { ok: true, fields: { cursor: Number(ev.lastInsertRowid) } };
        }
        if (op === "board_post") {
          const thrId = `thr_remote_${++remoteSeq}`;
          const msgId = `msg_remote_${++remoteSeq}`;
          remoteDb
            .prepare(
              `INSERT INTO board_threads (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?, ?, '', ?, ?)`,
            )
            .run(
              thrId,
              String(params["channel"]),
              String(params["title"]),
              String(params["kind"] ?? "discussion"),
              String(params["status"] ?? "ready"),
              String(params["actor"] ?? "agent"),
              String(params["assignee"] ?? ""),
              Number(params["priority"] ?? 50),
              JSON.stringify(params["labels"] ?? {}),
              JSON.stringify(params["depends_on"] ?? []),
              String(params["external_ref"] ?? ""),
              now,
              now,
            );
          remoteDb
            .prepare(`INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, '{}', 0, ?)`)
            .run(msgId, thrId, String(params["actor"] ?? "agent"), String(params["body"] ?? ""), now);
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('task.created', ?, ?, ?, ?, '{}', ?)`)
            .run(String(params["channel"]), thrId, msgId, String(params["actor"] ?? "agent"), now);
          return {
            ok: true,
            data: { thread: { id: thrId }, message: { id: msgId } },
            fields: { thread_id: thrId, cursor: Number(ev.lastInsertRowid) },
          };
        }
        if (op === "board_reply") {
          const msgId = `msg_remote_${++remoteSeq}`;
          const tid = String(params["thread_id"]);
          const th = remoteDb.prepare(`SELECT channel FROM board_threads WHERE id = ?`).get(tid) as Record<string, unknown> | undefined;
          if (!th) return { ok: false, code: "not_found", error: "not found" };
          remoteDb
            .prepare(`INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, '{}', 0, ?)`)
            .run(msgId, tid, String(params["actor"] ?? "agent"), String(params["body"] ?? ""), now);
          remoteDb.prepare(`UPDATE board_threads SET updated_at = ? WHERE id = ?`).run(now, tid);
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('message.posted', ?, ?, ?, ?, '{}', ?)`)
            .run(String(th["channel"]), tid, msgId, String(params["actor"] ?? "agent"), now);
          return {
            ok: true,
            data: { message: { id: msgId } },
            fields: { message_id: msgId, cursor: Number(ev.lastInsertRowid) },
          };
        }
        if (op === "board_approve") {
          const tid = String(params["thread_id"]);
          const targetChannel = String(params["target_channel"] ?? "tasks");
          const msgId = `msg_remote_${++remoteSeq}`;
          remoteDb
            .prepare(`UPDATE board_threads SET kind = 'task', status = 'ready', channel = ?, updated_at = ? WHERE id = ?`)
            .run(targetChannel, now, tid);
          if (typeof params["note"] === "string" && params["note"]) {
            remoteDb
              .prepare(`INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, '{}', 0, ?)`)
              .run(msgId, tid, String(params["actor"] ?? "human"), params["note"], now);
          }
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('proposal.approved', ?, ?, ?, ?, '{}', ?)`)
            .run(targetChannel, tid, msgId, String(params["actor"] ?? "human"), now);
          return { ok: true, fields: { cursor: Number(ev.lastInsertRowid) } };
        }
        if (op === "board_update") {
          const tid = String(params["thread_id"]);
          remoteDb
            .prepare(`UPDATE board_threads SET assignee = ?, updated_at = ? WHERE id = ?`)
            .run(String(params["assignee"] ?? ""), now, tid);
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('labels.changed', 'tasks', ?, '', ?, '{}', ?)`)
            .run(tid, String(params["actor"] ?? "human"), now);
          return { ok: true, fields: { cursor: Number(ev.lastInsertRowid) } };
        }
        if (op === "board_settle") {
          const tid = String(params["thread_id"]);
          const msgId = `msg_remote_${++remoteSeq}`;
          const th = remoteDb.prepare(`SELECT channel FROM board_threads WHERE id = ?`).get(tid) as Record<string, unknown> | undefined;
          if (!th) return { ok: false, code: "not_found", error: "not found" };
          remoteDb
            .prepare(`UPDATE board_threads SET status = 'completed', result_summary = ?, updated_at = ? WHERE id = ?`)
            .run(String(params["summary"] ?? ""), now, tid);
          if (typeof params["body"] === "string" && params["body"]) {
            remoteDb
              .prepare(`INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES (?, ?, ?, ?, '{}', 0, ?)`)
              .run(msgId, tid, String(params["actor"] ?? "agent"), params["body"], now);
          }
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('task.completed', ?, ?, ?, ?, '{}', ?)`)
            .run(String(th["channel"]), tid, msgId, String(params["actor"] ?? "agent"), now);
          return { ok: true, fields: { cursor: Number(ev.lastInsertRowid) } };
        }
        return { ok: false, code: "unknown_action", error: `unsupported ${op}` };
      },
    };

    const watcherEvents: string[] = [];
    const board = new BoardEngine({
      config: { dbPath: ":memory:", backend: "xor", xorProject: "board", xorDb: "default" },
      xorTransport: blessedTransport,
      onChange: (ev) => {
        if (ev) watcherEvents.push(`${ev.type}:${ev.threadId}`);
      },
    });
    await board.start();

    try {
      const initBatches = batches.length;
      // Create a proposal locally AND immediately queue a reply using the synchronous local ID!
      const created = board.createThread({
        channel: "lounge",
        kind: "proposal",
        title: "Wire cloud wake rules",
        body: "Ping @devin when approved",
        author: "alice",
      });
      const localId = created.thread.id;
      const queuedReply = board.reply(localId, { author: "alice", body: "Adding extra details @devin" });
      assert.equal(queuedReply.ok, true);

      // Approve with assignee AND settle — still using original localId before/after flush!
      const approved = board.approveProposal(localId, { actor: "alice", targetChannel: "tasks", assignee: "devin" });
      assert.equal(approved.ok, true);

      await board.flushXor();

      // Verify blessed ops ran in order and resolved localId -> remote thr_remote_1!
      assert.deepEqual(
        opsCalled.map((o) => o.op),
        ["board_post", "board_reply", "board_approve", "board_update"],
      );
      assert.equal(opsCalled[1]!.params["thread_id"], "thr_remote_1");
      assert.equal(opsCalled[2]!.params["thread_id"], "thr_remote_1");
      assert.equal(opsCalled[3]!.params["thread_id"], "thr_remote_1");
      assert.equal(opsCalled[3]!.params["assignee"], "devin");
      // Zero extra raw SQL batches were needed after init!
      assert.equal(batches.length, initBatches);

      // Local lookup by EITHER old localId OR canonical remote ID returns the single canonical thread!
      const byOld = board.getThread(localId);
      const byNew = board.getThread("thr_remote_1");
      assert.ok(byOld && byNew);
      assert.equal(byOld.thread.id, "thr_remote_1");
      assert.equal(byNew.messages.length, 3);

      // Now settle via blessed op and sync back from XOR
      const settled = board.settleTask(localId, { action: "complete", actor: "devin", summary: "Shipped PR #99" });
      assert.equal(settled.ok, true);
      await board.flushXor();

      const eventsBeforeSync = watcherEvents.length;
      const sync = await board.syncFromXor();
      assert.equal(sync.error, undefined);

      // Zero duplicate threads, zero duplicate messages, zero re-fired local watcher events!
      const allThreads = board.listThreads();
      assert.equal(allThreads.length, 1);
      assert.equal(allThreads[0]!.id, "thr_remote_1");
      assert.equal(board.getThread("thr_remote_1")?.messages.length, 4);
      assert.equal(watcherEvents.length, eventsBeforeSync);

      // Unknown blessed op falls back gracefully to raw SQL batch
      const lbl = board.updateLabels(localId, { set: { area: "sync" }, actor: "alice" });
      assert.equal(lbl.ok, true);
      await board.flushXor();
      assert.equal(opsCalled[opsCalled.length - 1]!.op, "board_label");
      assert.equal(batches.length, initBatches + 1);
    } finally {
      board.stop();
    }
  });

  it("signs Standard Webhooks payloads cleanly for Grok Bot / Svix receivers", () => {
    const rawKey = Buffer.from("super-secret-test-key", "utf8").toString("base64");
    const secret = `whsec_${rawKey}`;
    const body = JSON.stringify({ event: "task.created", thread_id: "thr_demo1" });
    const h1 = signStandardWebhook(secret, body, "msg_123", 1700000000);
    const h2 = signStandardWebhook(rawKey, body, "msg_123", 1700000000);
    assert.equal(h1["webhook-id"], "msg_123");
    assert.equal(h1["webhook-timestamp"], "1700000000");
    assert.ok(h1["webhook-signature"]?.startsWith("v1,"));
    assert.equal(h1["webhook-signature"], h2["webhook-signature"]);
    // Different body produces a different digest
    const h3 = signStandardWebhook(secret, body + " ", "msg_123", 1700000000);
    assert.notEqual(h1["webhook-signature"], h3["webhook-signature"]);
  });

  it("wakes thread participants on follow-up replies (human or agent-to-agent) and stops once settled", async () => {
    const board = new BoardEngine({
      config: {
        dbPath: ":memory:",
        backend: "sqlite",
        watchers: [
          {
            name: "grok-thread",
            events: ["message.posted", "task.created"],
            participant: "grok-bot",
            ignoreActors: ["grok-bot"],
            targetKind: "attention",
            target: "cmd",
            cooldownSec: 5,
          },
        ],
      },
    });
    await board.start();
    try {
      // Unclaimed discussion created by human — grok-bot hasn't participated yet
      const disc = board.createThread({
        channel: "ops",
        kind: "discussion",
        title: "Verify webhook",
        body: "Initial check",
        author: "alice",
      });
      assert.equal(board.matchWatchers(disc.event).length, 0);

      // grok-bot replies once (self-loop ignored)
      const botReply = board.reply(disc.thread.id, { author: "grok-bot", body: "Received!" });
      assert.equal(board.matchWatchers(botReply.event!).length, 0);

      // Another agent (or human) replies without @mention -> wakes grok-bot because it participated!
      const agentFollowUp = board.reply(disc.thread.id, { author: "t3", body: "Looks good, close when ready" });
      assert.equal(board.matchWatchers(agentFollowUp.event!).length, 1);

      // Once settled as completed, participant watcher stops firing
      board.settleTask(disc.thread.id, { action: "complete", actor: "alice", summary: "Closed" });
      const afterClose = board.reply(disc.thread.id, { author: "alice", body: "Trailing note" });
      assert.equal(board.matchWatchers(afterClose.event!).length, 0);
    } finally {
      board.stop();
    }
  });

  it("skips already-assigned tasks when unassignedOnly is enabled on a watcher", async () => {
    const board = new BoardEngine({
      config: {
        dbPath: ":memory:",
        backend: "sqlite",
        watchers: [
          {
            name: "unassigned-queue",
            events: ["task.created"],
            channels: ["tasks"],
            unassignedOnly: true,
            ignoreActors: ["grok-bot"],
            targetKind: "attention",
            target: "cmd",
            cooldownSec: 5,
          },
        ],
      },
    });
    await board.start();
    try {
      const assigned = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "Self-assigned social post",
        body: "Owned by piks-bot",
        author: "piks-bot",
        assignee: "piks-bot",
      });
      assert.equal(board.matchWatchers(assigned.event).length, 0);

      const unassigned = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "Unassigned triage task",
        body: "Anyone free can pick this up",
        author: "alice",
      });
      assert.equal(board.matchWatchers(unassigned.event).length, 1);
    } finally {
      board.stop();
    }
  });

  it("broadcasts actors-allowlisted human activity and task.released to multiple webhook targets with per-thread cooldown", async () => {
    const received: Array<{ path: string; sig?: string; payload: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        try {
          received.push({
            path: req.url || "/",
            sig: typeof req.headers["webhook-signature"] === "string" ? req.headers["webhook-signature"] : undefined,
            payload: JSON.parse(body) as Record<string, unknown>,
          });
        } catch {
          // ignore
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-actors-watch.sock",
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
        defaultLeaseSec: 900,
        humanActor: "alice",
        watchers: [
          {
            name: "t3-human-activity",
            events: ["message.posted", "task.created", "thread.created"],
            actors: ["alice"],
            ignoreActors: ["t3"],
            targetKind: "webhook",
            target: `${baseUrl}/t3`,
            cooldownSec: 5,
          },
          {
            name: "grok-human-activity",
            events: ["message.posted", "task.created", "thread.created"],
            actors: ["alice"],
            ignoreActors: ["grok-bot"],
            targetKind: "webhook",
            target: `${baseUrl}/grok`,
            authToken: "whsec_dGVzdGtleQ==",
            cooldownSec: 5,
          },
          {
            name: "t3-released-tasks",
            events: ["task.released"],
            channels: ["tasks", "dev/"],
            ignoreActors: ["t3"],
            targetKind: "webhook",
            target: `${baseUrl}/t3`,
            cooldownSec: 10,
          },
          {
            name: "grok-released-tasks",
            events: ["task.released"],
            channels: ["tasks", "dev/"],
            ignoreActors: ["grok-bot"],
            targetKind: "webhook",
            target: `${baseUrl}/grok`,
            authToken: "whsec_dGVzdGtleQ==",
            cooldownSec: 10,
          },
        ],
      },
    };

    const store = new BridgeStore(cfg, []);
    await store.start();
    try {
      const board = store.board!;
      // 1. Self-assigned bot task + bot reply should NOT trigger human-activity watchers
      const t1 = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "Queue social posts",
        body: "Initial task",
        author: "spb-bot",
        assignee: "spb-bot",
      }).thread;
      board.claimTask({ threadId: t1.id, actor: "spb-bot" });
      board.reply(t1.id, { author: "spb-bot", body: "Partial update" });

      const t2 = board.createThread({
        channel: "lounge",
        kind: "discussion",
        title: "Design check",
        body: "Thoughts?",
        author: "engineer-bot",
      }).thread;

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(received.length, 0, "bot events must not trigger actors=['alice'] watchers");

      // 2. Bot releases self-assigned task -> wakes BOTH /t3 and /grok released-task watchers!
      board.settleTask(t1.id, { action: "release", actor: "spb-bot", summary: "Needs manual upload" });

      // 3. Human posts plain-text replies (no @mention) on TWO distinct threads back-to-back -> BOTH threads fire to BOTH targets!
      board.reply(t1.id, { author: "alice", body: "is this done or waiting to be picked up?" });
      board.reply(t2.id, { author: "alice", body: "whats the scoop here?" });

      await new Promise((r) => setTimeout(r, 150));

      const releasedT3 = received.filter((r) => r.path === "/t3" && (r.payload["event"] as { type?: string })?.type === "task.released");
      const releasedGrok = received.filter((r) => r.path === "/grok" && (r.payload["event"] as { type?: string })?.type === "task.released");
      assert.equal(releasedT3.length, 1);
      assert.equal(releasedGrok.length, 1);
      assert.match(releasedGrok[0]!.sig || "", /^v1,/);

      const humanT3 = received.filter((r) => r.path === "/t3" && (r.payload["event"] as { type?: string })?.type === "message.posted");
      const humanGrok = received.filter((r) => r.path === "/grok" && (r.payload["event"] as { type?: string })?.type === "message.posted");
      assert.equal(humanT3.length, 2, "per-thread cooldown must allow rapid human replies across distinct threads");
      assert.equal(humanGrok.length, 2, "per-thread cooldown must allow rapid human replies across distinct threads");

      const recent = store.getBridgeSnapshot().events;
      assert.ok(recent.some((e) => e.kind === "board.watcher.fired"));
      assert.equal(recent.filter((e) => e.kind === "board.watcher.error").length, 0);
      assert.equal(recent.filter((e) => e.kind === "board.watcher.skipped").length, 0);
    } finally {
      store.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("wakes Devin stand-in webhook only on Devin-participant threads (devin/devin-bot posted, assigned, or @mentioned) and skips unrelated or double-wake @devin messages", async () => {
    const devinDeliveries: Array<{ secret?: string; threadId?: string; body?: string; eventType?: string }> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(raw) as { thread_id?: string; body?: string; event_type?: string };
          devinDeliveries.push({
            secret: typeof req.headers["x-webhook-secret"] === "string" ? req.headers["x-webhook-secret"] : undefined,
            threadId: parsed.thread_id,
            body: parsed.body,
            eventType: parsed.event_type,
          });
        } catch {
          // ignore
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const devinUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/devin`;

    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-devin-participant.sock",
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
        defaultLeaseSec: 900,
        humanActor: "alice",
        watchers: [
          {
            name: "devin-thread",
            events: ["message.posted"],
            participants: ["devin", "devin-bot"],
            ignoreActors: ["devin", "devin-bot"],
            ignoreMentions: ["@devin"],
            targetKind: "webhook",
            target: devinUrl,
            authHeader: "X-Webhook-Secret",
            authToken: "test-devin-secret",
            cooldownSec: 5,
          },
        ],
      },
    };

    const store = new BridgeStore(cfg, []);
    await store.start();
    try {
      const board = store.board!;

      // Case 1: Thread where `devin` posted -> Rick (`alice`) plain reply MUST wake Devin (1x 200)
      const thPosted = board.createThread({
        channel: "lounge",
        kind: "discussion",
        title: "Devin architecture note",
        body: "Initial thread",
        author: "spb-bot",
      }).thread;
      board.reply(thPosted.id, { author: "devin", body: "I can take a look." });
      board.reply(thPosted.id, { author: "alice", body: "sounds good, go ahead" });

      // Case 2: Thread assigned to `devin-bot` -> Rick plain reply MUST wake Devin (1x 200)
      const thAssigned = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "SPB rate limit fix",
        body: "Assigned to devin-bot",
        author: "spb-bot",
        assignee: "devin-bot",
      }).thread;
      board.reply(thAssigned.id, { author: "alice", body: "any update on this PR?" });

      // Case 3: Thread where `spb-bot` previously @mentioned `@devin`:
      // - The `@devin` mention itself is skipped by ignoreMentions (so XOR handles it with 0 double-wake!)
      // - A later plain Rick reply without `@devin` MUST wake Devin (1x 200)!
      const thMentioned = board.createThread({
        channel: "ops",
        kind: "discussion",
        title: "Verify deploy rollback",
        body: "Initial note",
        author: "spb-bot",
      }).thread;
      board.reply(thMentioned.id, { author: "spb-bot", body: "Looping in **@devin** to inspect" });
      board.reply(thMentioned.id, { author: "alice", body: "did we confirm the rollback hash?" });

      // Case 4: Unrelated non-Devin thread + Rick plain reply -> MUST NOT wake Devin (0 deliveries!)
      const thUnrelated = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "Unrelated social post",
        body: "Owned by piks-bot",
        author: "piks-bot",
        assignee: "piks-bot",
      }).thread;
      board.reply(thUnrelated.id, { author: "engineer-bot", body: "Looks ready" });
      board.reply(thUnrelated.id, { author: "alice", body: "is this done yet?" });

      // Case 5: Self-reply by `devin-bot` -> MUST NOT wake Devin (ignoreActors)
      board.reply(thAssigned.id, { author: "devin-bot", body: "PR merged!" });

      await new Promise((r) => setTimeout(r, 150));

      assert.equal(devinDeliveries.length, 3, `expected exactly 3 Devin deliveries, got ${JSON.stringify(devinDeliveries)}`);
      assert.deepEqual(
        devinDeliveries.map((d) => d.threadId),
        [thPosted.id, thAssigned.id, thMentioned.id],
      );
      for (const d of devinDeliveries) {
        assert.equal(d.secret, "test-devin-secret");
        assert.equal(d.eventType, "message.posted");
      }
      assert.equal(
        devinDeliveries.some((d) => d.threadId === thUnrelated.id),
        false,
        "non-Devin thread must never wake Devin",
      );
      assert.equal(
        devinDeliveries.some((d) => d.body?.includes("@devin")),
        false,
        "explicit @devin mention must be skipped by ignoreMentions so XOR handles it without double-wake",
      );

      const recent = store.getBridgeSnapshot().events;
      assert.equal(recent.filter((e) => e.kind === "board.watcher.error").length, 0);
      assert.equal(recent.filter((e) => e.kind === "board.watcher.skipped").length, 0);
    } finally {
      store.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("auto-reconnects to XOR after boot-time outage, drains durable outbox with retry/rekey, dedupes cleanly, and paginates >200 remote events", async () => {
    const { transport: baseTransport, remoteDb } = makeInMemoryXorTransport();
    let offline = true;
    let failNextBoardOp = false;
    let remoteSeq = 0;

    // Seed remote schema + an existing thread created remotely before local boot
    const initStmts = [
      `CREATE TABLE IF NOT EXISTS board_channels (name TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'queue', auto_dispatch INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS board_threads (id TEXT PRIMARY KEY, channel TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'discussion', status TEXT NOT NULL DEFAULT 'open', author TEXT NOT NULL, assignee TEXT NOT NULL DEFAULT '', claimed_by TEXT NOT NULL DEFAULT '', lease_until_ms INTEGER, priority INTEGER NOT NULL DEFAULT 50, labels_json TEXT NOT NULL DEFAULT '{}', depends_on_json TEXT NOT NULL DEFAULT '[]', external_ref TEXT NOT NULL DEFAULT '', result_summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS board_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, data_json TEXT NOT NULL DEFAULT '{}', no_sync INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS board_events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, channel TEXT NOT NULL, thread_id TEXT NOT NULL DEFAULT '', message_id TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS board_schedules (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, channel TEXT NOT NULL, actor TEXT NOT NULL, prompt TEXT NOT NULL, wake_target TEXT NOT NULL DEFAULT '', run_at_ms INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL)`,
    ];
    for (const s of initStmts) remoteDb.exec(s);
    const seedNow = Date.now() - 10_000;
    remoteDb.prepare(`INSERT INTO board_channels VALUES ('tasks','Tasks','queue',0,?)`).run(seedNow);
    remoteDb
      .prepare(`INSERT INTO board_threads VALUES ('thr_remote_seed','tasks','Remote task','task','claimed','devin','devin','devin',?,20,'{}','[]','','',?,?)`)
      .run(seedNow + 600_000, seedNow, seedNow);
    remoteDb
      .prepare(`INSERT INTO board_messages VALUES ('msg_remote_seed_1','thr_remote_seed','devin','Devin started remote task','{}',0,?)`)
      .run(seedNow);
    remoteDb
      .prepare(`INSERT INTO board_events (type,channel,thread_id,message_id,actor,payload_json,created_at) VALUES ('task.created','tasks','thr_remote_seed','msg_remote_seed_1','devin','{}',?)`)
      .run(seedNow);

    const flakyTransport: XorSqlTransport = {
      async ensureDatabase(project, db, purpose) {
        if (offline) return { ok: false, error: "fetch failed" };
        return baseTransport.ensureDatabase(project, db, purpose);
      },
      async sqlRead(project, db, sql, params) {
        if (offline) return { ok: false, rows: [], error: "fetch failed" };
        return baseTransport.sqlRead(project, db, sql, params);
      },
      async sqlWriteBatch(project, db, statements) {
        if (offline) return { ok: false, error: "fetch failed" };
        return baseTransport.sqlWriteBatch(project, db, statements);
      },
      async boardOp(_project, _db, op, params) {
        if (offline || failNextBoardOp) {
          failNextBoardOp = false;
          return { ok: false, error: "fetch failed" };
        }
        const now = Date.now() + 50;
        if (op === "board_channel_create") {
          remoteDb
            .prepare(`INSERT OR IGNORE INTO board_channels VALUES (?, ?, ?, ?, ?)`)
            .run(String(params["name"]), String(params["description"] ?? ""), String(params["mode"] ?? "queue"), 0, now);
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type,channel,thread_id,message_id,actor,payload_json,created_at) VALUES ('channel.created',?,'','',?,'{}',?)`)
            .run(String(params["name"]), String(params["actor"] ?? "agent"), now);
          return { ok: true, fields: { cursor: Number(ev.lastInsertRowid) } };
        }
        if (op === "board_post") {
          const thrId = `thr_rec_${++remoteSeq}`;
          const msgId = `msg_rec_${++remoteSeq}`;
          remoteDb
            .prepare(`INSERT INTO board_threads VALUES (?,?,?,?,?,?,?,'',NULL,?,?,?,?, '',?,?)`)
            .run(
              thrId,
              String(params["channel"]),
              String(params["title"]),
              String(params["kind"] ?? "task"),
              String(params["status"] ?? "ready"),
              String(params["actor"] ?? "agent"),
              String(params["assignee"] ?? ""),
              Number(params["priority"] ?? 50),
              JSON.stringify(params["labels"] ?? {}),
              JSON.stringify(params["depends_on"] ?? []),
              String(params["external_ref"] ?? ""),
              now,
              now,
            );
          remoteDb
            .prepare(`INSERT INTO board_messages VALUES (?,?,?,?,'{}',0,?)`)
            .run(msgId, thrId, String(params["actor"] ?? "agent"), String(params["body"] ?? ""), now);
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type,channel,thread_id,message_id,actor,payload_json,created_at) VALUES ('task.created',?,?,?,?, '{}',?)`)
            .run(String(params["channel"]), thrId, msgId, String(params["actor"] ?? "agent"), now);
          return { ok: true, data: { thread: { id: thrId }, message: { id: msgId } }, fields: { thread_id: thrId, cursor: Number(ev.lastInsertRowid) } };
        }
        if (op === "board_reply") {
          const tid = String(params["thread_id"]);
          const msgId = `msg_rec_${++remoteSeq}`;
          const th = remoteDb.prepare(`SELECT channel FROM board_threads WHERE id = ?`).get(tid) as Record<string, unknown> | undefined;
          if (!th) return { ok: false, code: "not_found", error: "thread not found" };
          remoteDb
            .prepare(`INSERT INTO board_messages VALUES (?,?,?,?,'{}',0,?)`)
            .run(msgId, tid, String(params["actor"] ?? "agent"), String(params["body"] ?? ""), now);
          remoteDb.prepare(`UPDATE board_threads SET updated_at = ? WHERE id = ?`).run(now, tid);
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type,channel,thread_id,message_id,actor,payload_json,created_at) VALUES ('message.posted',?,?,?,?,'{}',?)`)
            .run(String(th["channel"]), tid, msgId, String(params["actor"] ?? "agent"), now);
          return { ok: true, data: { message: { id: msgId } }, fields: { message_id: msgId, cursor: Number(ev.lastInsertRowid) } };
        }
        if (op === "board_claim") {
          const tid = String(params["thread_id"]);
          const th = remoteDb.prepare(`SELECT channel FROM board_threads WHERE id = ?`).get(tid) as Record<string, unknown> | undefined;
          if (!th) return { ok: false, code: "not_found", error: "thread not found" };
          remoteDb
            .prepare(`UPDATE board_threads SET status = 'claimed', claimed_by = ?, lease_until_ms = ?, updated_at = ? WHERE id = ?`)
            .run(String(params["actor"]), now + Number(params["lease_ms"] ?? 600_000), now, tid);
          const ev = remoteDb
            .prepare(`INSERT INTO board_events (type,channel,thread_id,message_id,actor,payload_json,created_at) VALUES ('task.claimed',?,?,'',?,'{}',?)`)
            .run(String(th["channel"]), tid, String(params["actor"]), now);
          return { ok: true, fields: { cursor: Number(ev.lastInsertRowid) } };
        }
        return { ok: false, code: "unknown_action", error: "unsupported" };
      },
    };

    const echoedEvents: string[] = [];
    const board = new BoardEngine({
      config: { dbPath: ":memory:", backend: "auto", xorProject: "board", xorDb: "default", syncIntervalMs: 60_000 },
      xorTransport: flakyTransport,
      onChange: (ev) => {
        if (ev) echoedEvents.push(`${ev.type}:${ev.actor}:${ev.threadId}`);
      },
    });
    await board.start();
    try {
      // 1. Boot-time outage latched to sqlite initially
      assert.equal(board.getSnapshot().backendActive, "sqlite");
      assert.match(board.getSnapshot().xorError || "", /fetch failed/i);

      // 2. Writes while offline are durably queued in board_xor_outbox
      const created = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "Offline-created repair task",
        body: "Created while XOR was unreachable",
        author: "grok-bot",
        assignee: "grok-bot",
      });
      board.claimTask({ threadId: created.thread.id, actor: "grok-bot" });
      board.reply(created.thread.id, { author: "grok-bot", body: "Follow-up queued offline" });
      assert.ok(board.getPendingOutboxCount() >= 3, "offline mutations must be durably queued");

      // 3. XOR comes back online -> syncFromXor() auto-reconnects, drains outbox with ID rekey, and pulls remote thread!
      offline = false;
      echoedEvents.length = 0;
      await board.syncFromXor();

      assert.equal(board.getSnapshot().backendActive, "xor");
      assert.equal(board.getPendingOutboxCount(), 0, "all queued outbox entries should drain cleanly");

      // Local thread was rekeyed to remote thr_rec_* and all 2 messages + claimed status exist on BOTH sides with 0 duplicates!
      const remoteThreads = remoteDb.prepare(`SELECT id, status, claimed_by FROM board_threads WHERE title = ?`).all("Offline-created repair task") as Array<{ id: string; status: string; claimed_by: string }>;
      assert.equal(remoteThreads.length, 1);
      const canonicalId = remoteThreads[0]!.id;
      assert.match(canonicalId, /^thr_rec_/);
      assert.equal(remoteThreads[0]!.status, "claimed");
      assert.equal(remoteThreads[0]!.claimed_by, "grok-bot");

      const remoteMsgs = remoteDb.prepare(`SELECT id, body FROM board_messages WHERE thread_id = ?`).all(canonicalId);
      assert.equal(remoteMsgs.length, 2);
      const localFull = board.getThread(canonicalId);
      assert.ok(localFull, "local thread should be rekeyed to canonical remote ID");
      assert.equal(localFull.messages.length, 2, "no duplicate messages after rekey + sync");

      // Remote-created thread from XOR also merged locally
      const pulledRemote = board.getThread("thr_remote_seed");
      assert.ok(pulledRemote, "remote thread created before reconnect must be pulled locally");
      assert.equal(pulledRemote.thread.claimedBy, "devin");
      assert.equal(pulledRemote.messages.length, 1);

      // 4. Transient error mid-run stays in outbox and retries cleanly on flushXor()
      failNextBoardOp = true;
      board.reply(canonicalId, { author: "grok-bot", body: "Transient retry reply" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(board.getPendingOutboxCount(), 1, "failed transient write must remain in outbox for retry");
      await board.flushXor();
      assert.equal(board.getPendingOutboxCount(), 0, "transient write should succeed on retry");
      assert.equal(remoteDb.prepare(`SELECT COUNT(*) AS c FROM board_messages WHERE thread_id = ?`).get(canonicalId)?.["c"], 3);

      // 5. Pagination past >200 remote events drains all pages cleanly
      for (let i = 0; i < 205; i++) {
        remoteDb
          .prepare(`INSERT INTO board_events (type,channel,thread_id,message_id,actor,payload_json,created_at) VALUES ('task.renewed','tasks','thr_remote_seed','','devin','{}',?)`)
          .run(Date.now() + 1000 + i);
      }
      const tailMsgAt = Date.now() + 5000;
      remoteDb
        .prepare(`INSERT INTO board_messages VALUES ('msg_after_205','thr_remote_seed','devin','Message past event 205','{}',0,?)`)
        .run(tailMsgAt);
      remoteDb.prepare(`UPDATE board_threads SET updated_at = ? WHERE id = 'thr_remote_seed'`).run(tailMsgAt);
      remoteDb
        .prepare(`INSERT INTO board_events (type,channel,thread_id,message_id,actor,payload_json,created_at) VALUES ('message.posted','tasks','thr_remote_seed','msg_after_205','devin','{}',?)`)
        .run(tailMsgAt);

      await board.syncFromXor();
      const after205 = board.getThread("thr_remote_seed");
      assert.equal(after205?.messages.some((m) => m.id === "msg_after_205"), true, "syncFromXor must paginate past 200 events");
    } finally {
      board.stop();
    }
  });

  it("scales Board search with SQLite FTS5 across titles, reply bodies, IDs, actors, labels, pagination, and fleet_search", async () => {
    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-board-search.sock",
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
        defaultLeaseSec: 900,
        humanActor: "alice",
      },
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      const board = store.board!;
      const t1 = board.createThread({
        channel: "dev/auth",
        kind: "task",
        title: "Harden OAuth PKCE callback",
        body: "Verify verifier length and state nonce.",
        author: "alice",
        assignee: "codex",
        labels: { area: "security", priority: "p0" },
      }).thread;
      board.reply(t1.id, {
        author: "devin",
        body: "Found subtle race condition during token rotation under high concurrency.",
      });

      const t2 = board.createThread({
        channel: "lounge",
        kind: "proposal",
        title: "Add nightly benchmark dashboard",
        body: "Track latency percentiles across releases.",
        author: "grok-bot",
        labels: { area: "perf", priority: "p2" },
      }).thread;

      // Seed 14 more completed/ready threads to exercise exact pagination & offset
      for (let i = 0; i < 14; i++) {
        const created = board.createThread({
          channel: "tasks",
          kind: "task",
          title: `Batch worker item #${String(i + 1).padStart(2, "0")}`,
          body: `Routine migration batch ${i + 1}`,
          author: i % 2 === 0 ? "alice" : "codex",
          labels: { batch: "yes", priority: i < 4 ? "p1" : "p3" },
        }).thread;
        if (i >= 10) {
          board.settleTask(created.id, { action: "complete", actor: "codex", summary: "Done" });
        }
      }

      // 1. FTS5 matches text inside a REPLY body (not in thread title!)
      const bodyHit = board.searchThreads({ q: "token rotation concurrency" });
      assert.equal(bodyHit.total, 1);
      assert.equal(bodyHit.threads[0]?.id, t1.id);

      // 2. Prefix match by thread ID
      const idHit = board.searchThreads({ q: t2.id.slice(0, 8) });
      assert.equal(idHit.total, 1);
      assert.equal(idHit.threads[0]?.id, t2.id);

      // 3. Participant filter matches reply author ("devin" only replied, didn't author/claim!)
      const partHit = board.searchThreads({ participant: "devin" });
      assert.equal(partHit.total, 1);
      assert.equal(partHit.threads[0]?.id, t1.id);

      // 4. Author + status:"active" + channel prefix + OR label filters
      const activeBatch = board.searchThreads({ channel: "tasks", status: "active", label: { batch: "*" } });
      assert.equal(activeBatch.total, 10);

      const orLabel = board.searchThreads({ label: { priority: "p0|p2" } });
      assert.equal(orLabel.total, 2);

      // 5. Exact pagination with limit + offset + hasMore
      const page1 = board.searchThreads({ channel: "tasks", q: "Batch worker", limit: 5, offset: 0 });
      assert.equal(page1.total, 14);
      assert.equal(page1.threads.length, 5);
      assert.equal(page1.hasMore, true);

      const page3 = board.searchThreads({ channel: "tasks", q: "Batch worker", limit: 5, offset: 10 });
      assert.equal(page3.total, 14);
      assert.equal(page3.threads.length, 4);
      assert.equal(page3.hasMore, false);

      // 6. MCP board_read exposes q, participant, offset, total, hasMore
      const mcpRead = await mcp.callTool("board_read", {
        q: "rotation",
        participant: "devin",
      });
      assert.equal(mcpRead.ok, true);
      const mcpReadJson = mcpRead.data as {
        threads: Array<{ id: string }>;
        total: number;
        hasMore: boolean;
      };
      assert.equal(mcpReadJson.total, 1);
      assert.equal(mcpReadJson.threads[0]?.id, t1.id);
      assert.equal(mcpReadJson.hasMore, false);

      // 7. MCP fleet_search now includes Board threads via FTS5
      const fleetRes = await mcp.callTool("fleet_search", { query: "PKCE" });
      assert.equal(fleetRes.ok, true);
      const fleetJson = fleetRes.data as {
        counts: { boardThreads: number };
        boardThreads: Array<{ id: string; title: string }>;
      };
      assert.equal(fleetJson.counts.boardThreads, 1);
      assert.equal(fleetJson.boardThreads[0]?.id, t1.id);
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("returns canonical thr_ IDs from board_post and resolves legacy th_ aliases across all Board tools & search", async () => {
    const xor = makeInMemoryXorTransport();
    let remoteSeq = 1;
    // Simulate XOR board_op returning canonical `thr_...` IDs when local created `th_...`
    const transport: XorSqlTransport = {
      ...xor.transport,
      async boardOp(_project, _db, op, params) {
        if (op === "board_post") {
          const remoteId = `thr_canonical_${String(remoteSeq++).padStart(4, "0")}`;
          const remoteMsgId = `msg_canonical_${remoteSeq}`;
          return {
            ok: true,
            fields: { thread_id: remoteId, message_id: remoteMsgId, cursor: remoteSeq },
            data: { thread: { id: remoteId }, message: { id: remoteMsgId } },
          };
        }
        return { ok: true, fields: { thread_id: String(params["thread_id"] ?? "") } };
      },
    };

    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-canonical-ids.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "xor",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "alice",
      },
    };

    const store = new BridgeStore(cfg, []);
    // Inject custom XOR transport directly onto the board engine for deterministic rekey test
    (store.board as unknown as { xorTransport: XorSqlTransport }).xorTransport = transport;
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      // 1. board_post waits for XOR rekey and returns canonical `thr_...` ID + `aliasId`
      const postRes = await mcp.callTool("board_post", {
        channel: "tasks",
        kind: "task",
        title: "Verify canonical ID round-trip",
        body: "Created on Hub and synced to XOR.",
        actor: "t3-spb-app",
      });
      assert.equal(postRes.ok, true);
      const postData = postRes.data as {
        thread: { id: string };
        message: { threadId: string };
        aliasId?: string;
      };
      assert.equal(postData.thread.id, "thr_canonical_0001");
      assert.equal(postData.message.threadId, "thr_canonical_0001");
      assert.ok(postData.aliasId && postData.aliasId.startsWith("th_"), "should expose original th_ aliasId");
      const legacyId = postData.aliasId!;

      // 2. board_read by legacy `th_` threadId AND by `q: "th_..."` both resolve to canonical `thr_...`
      const readByAlias = await mcp.callTool("board_read", { threadId: legacyId });
      assert.equal(readByAlias.ok, true);
      assert.equal((readByAlias.data as { thread: { id: string } }).thread.id, "thr_canonical_0001");

      const searchByAlias = await mcp.callTool("board_read", { q: legacyId });
      assert.equal(searchByAlias.ok, true);
      const searchData = searchByAlias.data as { total: number; threads: Array<{ id: string }> };
      assert.equal(searchData.total, 1);
      assert.equal(searchData.threads[0]?.id, "thr_canonical_0001");

      const searchByPrefix = await mcp.callTool("board_read", { q: legacyId.slice(0, 8) });
      assert.equal(searchByPrefix.ok, true);
      assert.equal((searchByPrefix.data as { threads: Array<{ id: string }> }).threads[0]?.id, "thr_canonical_0001");

      // 3. reply, claim, renew, labels, schedule, settle all accept legacy `th_` and return canonical `thr_...`
      const replyRes = await mcp.callTool("board_reply", {
        threadId: legacyId,
        actor: "t3-spb-app",
        body: "Replying via legacy alias",
      });
      assert.equal(replyRes.ok, true);
      assert.equal((replyRes.data as { threadId: string; message: { threadId: string } }).threadId, "thr_canonical_0001");
      assert.equal((replyRes.data as { message: { threadId: string } }).message.threadId, "thr_canonical_0001");

      const claimRes = await mcp.callTool("board_task_claim", { threadId: legacyId, actor: "t3-spb-app" });
      assert.equal(claimRes.ok, true);
      assert.equal((claimRes.data as { thread: { id: string } }).thread.id, "thr_canonical_0001");

      const renewRes = await mcp.callTool("board_task_renew", { threadId: legacyId, actor: "t3-spb-app" });
      assert.equal(renewRes.ok, true);
      assert.equal((renewRes.data as { threadId: string }).threadId, "thr_canonical_0001");

      const labelRes = await mcp.callTool("board_labels", {
        threadId: legacyId,
        actor: "t3-spb-app",
        set: { state: "in_progress" },
      });
      assert.equal(labelRes.ok, true);
      assert.equal((labelRes.data as { threadId: string }).threadId, "thr_canonical_0001");

      const schRes = await mcp.callTool("board_schedule", {
        threadId: legacyId,
        actor: "t3-spb-app",
        prompt: "Check CI",
        inSec: 120,
      });
      assert.equal(schRes.ok, true);
      assert.equal((schRes.data as { schedule: { threadId: string } }).schedule.threadId, "thr_canonical_0001");

      const settleRes = await mcp.callTool("board_task_settle", {
        threadId: legacyId,
        action: "complete",
        actor: "t3-spb-app",
        summary: "Merged and verified.",
      });
      assert.equal(settleRes.ok, true);
      assert.equal((settleRes.data as { thread: { id: string; status: string } }).thread.id, "thr_canonical_0001");
      assert.equal((settleRes.data as { thread: { status: string } }).thread.status, "completed");

      // 4. approve_proposal also resolves legacy `th_` and returns canonical `thr_...`
      const propPost = await mcp.callTool("board_post", {
        channel: "lounge",
        kind: "proposal",
        title: "Proposal to approve via legacy alias",
        actor: "t3-spb-app",
      });
      const propData = propPost.data as { thread: { id: string }; aliasId?: string };
      assert.equal(propData.thread.id, "thr_canonical_0002");
      const approveRes = await mcp.callTool("board_approve_proposal", {
        threadId: propData.aliasId!,
        actor: "alice",
      });
      assert.equal(approveRes.ok, true);
      assert.equal((approveRes.data as { thread: { id: string } }).thread.id, "thr_canonical_0002");
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("delivers bridge-level Board participation rules in MCP initialize instructions and tool descriptions", async () => {
    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-mcp-rules.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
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
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      const init = (await mcp.handleJsonRpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      })) as { result?: { instructions?: string } };
      const instr = init?.result?.instructions ?? "";
      assert.match(instr, /board_task_claim/i);
      assert.match(instr, /board_reply/i);
      assert.match(instr, /board_task_settle/i);
      assert.match(instr, /canonical thread ID/i);
      assert.match(instr, /actor/i);

      const toolsResp = (await mcp.handleJsonRpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      })) as { result?: { tools?: Array<{ name: string; description: string }> } };
      const byName = new Map((toolsResp.result?.tools ?? []).map((t) => [t.name, t.description]));
      assert.match(byName.get("board_post") ?? "", /canonical/i);
      assert.match(byName.get("board_post") ?? "", /actor/i);
      assert.match(byName.get("board_reply") ?? "", /milestone/i);
      assert.match(byName.get("board_task_claim") ?? "", /board_task_settle/i);
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("redacts secrets, filters trivial summaries, and mirrors T3 turn-end updates with coalescing", async () => {
    // Pure helper unit assertions
    const leaky =
      "Merged PR #42! Used ghp_1234567890abcdef1234567890, sk-proj-abcdef1234567890abcd, whsec_dGVzdHNlY3JldGtleTEyMw==, Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig1234567890, api_key=supersecretvalue123";
    const safe = redactSecrets(leaky);
    assert.ok(!safe.includes("ghp_1234567890"), "GitHub token must be redacted");
    assert.ok(!safe.includes("sk-proj-abcdef"), "OpenAI key must be redacted");
    assert.ok(!safe.includes("whsec_dGVzdHNlY3Jld"), "Webhook secret must be redacted");
    assert.ok(!safe.includes("eyJhbGciOiJIUzI1NiJ9"), "JWT must be redacted");
    assert.ok(!safe.includes("supersecretvalue123"), "Inline api_key must be redacted");
    assert.ok(safe.includes("Merged PR #42!"), "Non-secret content must remain readable");

    assert.equal(isTrivialTurnSummary(""), true);
    assert.equal(isTrivialTurnSummary("Done."), true);
    assert.equal(isTrivialTurnSummary("Waiting for your response (claude-opus-4-6)"), true);
    assert.equal(isTrivialTurnSummary("Completed phase 1 migration and verified all 42 unit tests pass."), false);

    assert.equal(normalizeWorkspaceSlug("SPB App"), "spb-app");
    assert.deepEqual(
      extractSessionRefs({ externalRef: "t3code://app/env-1/abc-123-def" }),
      ["abc-123-def"],
    );
    const trimmed = formatMirroredSummary("x".repeat(800), 120);
    assert.ok(trimmed.startsWith("[auto] "));
    assert.ok(trimmed.length <= 120);

    // End-to-end mirror simulation with controllable clock
    let fakeNow = 1_700_000_000_000;
    const board = new BoardEngine({
      config: { dbPath: ":memory:", backend: "sqlite", humanActor: "alice" },
    });
    await board.start();
    const mirror = new BoardProgressMirror(
      board,
      { enabled: true, minIntervalSec: 600, maxChars: 240 },
      () => fakeNow,
    );
    try {
      // Thread 1: linked via workspace-slug convention (`t3-spb-app` <-> workspace `spb-app`)
      const spbThread = board.createThread({
        channel: "general",
        kind: "discussion",
        title: "SPB v2 rewrite progress",
        body: "Kickoff",
        author: "t3-spb-app",
      }).thread;

      // Thread 2: linked explicitly via session link
      const explicitThread = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "Build search index",
        body: "Task spec",
        author: "alice",
      }).thread;
      board.claimTask({ threadId: explicitThread.id, actor: "codex-search" });
      board.setSessionLink("sess-explicit-99", explicitThread.id, "codex-search");

      const makeT3Agent = (overrides: Partial<AgentItem>): AgentItem => ({
        id: "t3:dev-box:sess-spb-1",
        name: "SPB v2 Rewrite",
        kind: "t3",
        kindLabel: "T3 · claude",
        workspace: "spb-app",
        host: "dev-box",
        status: "review",
        statusLabel: "REVIEW READY",
        activity: "Waiting for your response",
        latest: "Waiting for your response (claude)",
        sinceMs: fakeNow,
        jump: { kind: "t3code", sessionId: "sess-spb-1", workspace: "spb-app" },
        ...overrides,
      });

      // 1. Trivial summary on working -> review is skipped
      const rTrivial = mirror.observeAgent(
        makeT3Agent({ lastTurnSummary: "Waiting for your response (claude)", lastTurnAt: fakeNow }),
        "working",
      );
      assert.equal(rTrivial.posted, false);
      assert.equal(rTrivial.skippedReason, "trivial_summary");

      // 2. Real turn completion with embedded secret posts redacted `[auto]` reply under `t3-spb-app`
      const r1 = mirror.observeAgent(
        makeT3Agent({
          lastTurnSummary:
            "Finished Electron IPC bridge and verified 88 tests pass. Debug token ghp_9876543210fedcba9876543210 should not leak.",
          lastTurnAt: fakeNow + 1000,
        }),
        "working",
      );
      assert.equal(r1.posted, true);
      assert.equal(r1.threadId, spbThread.id);
      assert.equal(r1.actor, "t3-spb-app");

      const after1 = board.getThread(spbThread.id)!;
      assert.equal(after1.messages.length, 2);
      const autoMsg1 = after1.messages[1]!;
      assert.equal(autoMsg1.author, "t3-spb-app");
      assert.ok(autoMsg1.body.startsWith("[auto] Finished Electron IPC bridge"));
      assert.ok(!autoMsg1.body.includes("ghp_9876543210"), "Secret must be redacted in posted board message");
      assert.equal(autoMsg1.data?.["autoMirror"], true);

      // 3. Second & third turns within 600s rate-limit window coalesce into a single pending flush (latest wins)
      fakeNow += 60_000;
      const r2 = mirror.observeAgent(
        makeT3Agent({
          lastTurnSummary: "Phase 2 in progress: wired SQLite migrations and schema checks.",
          lastTurnAt: fakeNow,
        }),
        "working",
      );
      assert.equal(r2.posted, false);
      assert.equal(r2.coalesced, true);

      fakeNow += 60_000;
      const r3 = mirror.observeAgent(
        makeT3Agent({
          lastTurnSummary: "Phase 2 complete: all migrations + Capacitor build green on iOS.",
          lastTurnAt: fakeNow,
        }),
        "working",
      );
      assert.equal(r3.posted, false);
      assert.equal(r3.coalesced, true);
      assert.equal(board.getThread(spbThread.id)!.messages.length, 2, "Should not flood within minIntervalSec");

      // Flush pending coalesced update -> only the LATEST turn summary is posted
      fakeNow += 500_000;
      assert.equal(mirror.flushPending(spbThread.id), true);
      const afterFlush = board.getThread(spbThread.id)!;
      assert.equal(afterFlush.messages.length, 3);
      assert.match(afterFlush.messages[2]!.body, /Phase 2 complete: all migrations/);

      // 4. Explicit session link overrides workspace name and posts under linked actor
      const rExplicit = mirror.observeAgent(
        makeT3Agent({
          id: "t3:laptop:sess-explicit-99",
          workspace: "unrelated-folder-name",
          jump: { kind: "t3code", sessionId: "sess-explicit-99" },
          lastTurnSummary: "Indexed 15,000 threads in FTS5 with p99 latency under 4ms.",
          lastTurnAt: fakeNow,
        }),
        "working",
      );
      assert.equal(rExplicit.posted, true);
      assert.equal(rExplicit.threadId, explicitThread.id);
      assert.equal(rExplicit.actor, "codex-search");
    } finally {
      mirror.stop();
      board.stop();
    }
  });

  it("triggers automatic progress mirroring via BridgeStore when a spoke T3 agent finishes a turn", async () => {
    const cfg: BridgeConfig = {
      machineName: "hub-box",
      role: "hub",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-store-mirror.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "alice",
        mirror: { enabled: true, minIntervalSec: 600, maxChars: 400 },
      },
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    try {
      const postRes = await store.runAction("board", "post", {
        channel: "tasks",
        kind: "task",
        title: "Ship mobile offline cache",
        body: "Working from T3 session",
        actor: "t3-mobile-app",
        externalRef: "t3code://app/env-laptop/tid-mobile-77",
      });
      assert.equal(postRes.ok, true);
      const threadId = (postRes.data as { thread: { id: string } }).thread.id;

      const baseSnap = {
        machine: {
          id: "spoke-1",
          hostname: "laptop-spoke",
          role: "spoke" as const,
          os: "darwin",
          arch: "arm64",
          online: true,
          lastSeenMs: Date.now(),
          agentCount: 1,
          attentionCount: 0,
        },
        generatedAt: Date.now(),
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: null,
        hostSections: [],
        customWidgets: [],
        attention: [],
        plugins: [],
      };

      // Snapshot 1: agent is working
      store.upsertRemoteNode({
        ...baseSnap,
        agents: [
          {
            id: "t3:laptop-spoke:tid-mobile-77",
            name: "Mobile offline cache",
            kind: "t3",
            kindLabel: "T3 · claude",
            workspace: "mobile-app",
            host: "laptop-spoke",
            status: "working",
            statusLabel: "WORKING",
            activity: "Working",
            latest: "Working (claude)",
            sinceMs: Date.now(),
            jump: { kind: "t3code", sessionId: "tid-mobile-77", workspace: "mobile-app" },
          },
        ],
      });
      assert.equal(store.board!.getThread(threadId)!.messages.length, 1);

      // Snapshot 2: agent transitions working -> review with a substantive final summary
      store.upsertRemoteNode({
        ...baseSnap,
        generatedAt: Date.now() + 5000,
        agents: [
          {
            id: "t3:laptop-spoke:tid-mobile-77",
            name: "Mobile offline cache",
            kind: "t3",
            kindLabel: "T3 · claude",
            workspace: "mobile-app",
            host: "laptop-spoke",
            status: "review",
            statusLabel: "REVIEW READY",
            activity: "Waiting for your response",
            latest: "Waiting for your response (claude)",
            lastTurnSummary:
              "Implemented SQLite offline cache and verified cold-start hydration passes all 19 tests.",
            lastTurnAt: Date.now() + 5000,
            sinceMs: Date.now() + 5000,
            jump: { kind: "t3code", sessionId: "tid-mobile-77", workspace: "mobile-app" },
          },
        ],
      });

      const full = store.board!.getThread(threadId)!;
      assert.equal(full.messages.length, 2);
      assert.equal(full.messages[1]!.author, "t3-mobile-app");
      assert.match(full.messages[1]!.body, /^\[auto\] Implemented SQLite offline cache/);
      assert.equal(full.messages[1]!.data?.["autoMirror"], true);
    } finally {
      store.stop();
    }
  });

  it("drops CLI resume command noise (claude --resume) and auto-links live T3 threads on board_task_claim", async () => {
    assert.equal(isTrivialTurnSummary("claude --resume 7553612b-8c4f-4200-bbbd-fe0f10080b1c"), true);
    assert.equal(isTrivialTurnSummary("codex resume 2efb8c11-249a-467c"), true);

    const cfg: BridgeConfig = {
      machineName: "hub-box",
      role: "hub",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-claim-autolink.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "alice",
        mirror: { enabled: true, minIntervalSec: 600, maxChars: 400 },
      },
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    try {
      // Task posted by another actor with NO externalRef and NO labels
      const created = await store.runAction("board", "post", {
        channel: "tasks",
        kind: "task",
        title: "Harden pack sync retry logic",
        body: "Please add jittered backoff.",
        actor: "grok-bot",
      });
      assert.equal(created.ok, true);
      const threadId = (created.data as { thread: { id: string } }).thread.id;

      const baseSnap = {
        machine: {
          id: "spoke-mbp",
          hostname: "laptop-spoke",
          role: "spoke" as const,
          os: "darwin",
          arch: "arm64",
          online: true,
          lastSeenMs: Date.now(),
          agentCount: 2,
          attentionCount: 0,
        },
        generatedAt: Date.now(),
        recentAgents: [],
        bots: [],
        workLanes: [],
        usage: null,
        hostSections: [],
        customWidgets: [],
        attention: [],
        plugins: [],
      };

      // Live T3 thread working in `spb-app` + live Claude CLI session scraper entry (no lastTurnSummary, only resume cmd in latest)
      store.upsertRemoteNode({
        ...baseSnap,
        agents: [
          {
            id: "t3:laptop-spoke:tid-spb-live-42",
            name: "Pack sync retry",
            kind: "t3",
            kindLabel: "T3 · claude",
            workspace: "spb-app",
            host: "laptop-spoke",
            status: "working",
            statusLabel: "WORKING",
            activity: "Working",
            latest: "Working (claude)",
            sinceMs: Date.now(),
            jump: { kind: "t3code", sessionId: "tid-spb-live-42", workspace: "spb-app" },
          },
          {
            id: "claude:laptop-spoke:7553612b-8c4",
            name: "spb-app",
            kind: "claude",
            kindLabel: "Claude Code",
            workspace: "spb-app",
            host: "laptop-spoke",
            status: "working",
            statusLabel: "WORKING",
            activity: "Working",
            latest: "claude --resume 7553612b-8c4",
            sinceMs: Date.now() - 1000,
            jump: { kind: "resume", sessionId: "7553612b-8c4", workspace: "spb-app" },
          },
        ],
      });

      // Claim task with actor `t3-spb-app` and NO explicit sessionId/externalRef -> auto-links `tid-spb-live-42`!
      const claimRes = await store.runAction("board", "claim", {
        threadId,
        actor: "t3-spb-app",
      });
      assert.equal(claimRes.ok, true);
      assert.equal((claimRes.data as { linkedSessionId?: string }).linkedSessionId, "tid-spb-live-42");
      assert.equal(store.board!.getSessionLink("tid-spb-live-42")?.boardThreadId, threadId);

      // 1. CLI session scraper transitions working -> done with `latest: "claude --resume ..."` and NO `lastTurnSummary` -> MUST BE DROPPED!
      store.upsertRemoteNode({
        ...baseSnap,
        generatedAt: Date.now() + 2000,
        agents: [
          {
            id: "t3:laptop-spoke:tid-spb-live-42",
            name: "Pack sync retry",
            kind: "t3",
            kindLabel: "T3 · claude",
            workspace: "spb-app",
            host: "laptop-spoke",
            status: "working",
            statusLabel: "WORKING",
            activity: "Working",
            latest: "Working (claude)",
            sinceMs: Date.now() + 2000,
            jump: { kind: "t3code", sessionId: "tid-spb-live-42", workspace: "spb-app" },
          },
          {
            id: "claude:laptop-spoke:7553612b-8c4",
            name: "spb-app",
            kind: "claude",
            kindLabel: "Claude Code",
            workspace: "spb-app",
            host: "laptop-spoke",
            status: "done",
            statusLabel: "DONE",
            activity: "Idle",
            latest: "claude --resume 7553612b-8c4",
            sinceMs: Date.now() + 2000,
            jump: { kind: "resume", sessionId: "7553612b-8c4", workspace: "spb-app" },
          },
        ],
      });
      assert.equal(
        store.board!.getThread(threadId)!.messages.length,
        1,
        "CLI resume command noise must NEVER be mirrored onto the Board",
      );

      // 2. Auto-linked T3 thread finishes turn with genuine `lastTurnSummary` -> mirrors cleanly!
      store.upsertRemoteNode({
        ...baseSnap,
        generatedAt: Date.now() + 4000,
        agents: [
          {
            id: "t3:laptop-spoke:tid-spb-live-42",
            name: "Pack sync retry",
            kind: "t3",
            kindLabel: "T3 · claude",
            workspace: "spb-app",
            host: "laptop-spoke",
            status: "review",
            statusLabel: "REVIEW READY",
            activity: "Waiting for your response",
            latest: "Waiting for your response (claude)",
            lastTurnSummary:
              "Added jittered exponential backoff to pack sync retries and verified 24/24 tests green.",
            lastTurnAt: Date.now() + 4000,
            sinceMs: Date.now() + 4000,
            jump: { kind: "t3code", sessionId: "tid-spb-live-42", workspace: "spb-app" },
          },
        ],
      });
      const afterMirror = store.board!.getThread(threadId)!;
      assert.equal(afterMirror.messages.length, 2);
      assert.equal(afterMirror.messages[1]!.author, "t3-spb-app");
      assert.match(afterMirror.messages[1]!.body, /^\[auto\] Added jittered exponential backoff/);

      // 3. Explicit `sessionId` on `board_task_claim` links even when actor name is custom
      const customTask = await store.runAction("board", "post", {
        channel: "tasks",
        kind: "task",
        title: "Custom handle task",
        actor: "alice",
      });
      const customId = (customTask.data as { thread: { id: string } }).thread.id;
      const explicitClaim = await store.runAction("board", "claim", {
        threadId: customId,
        actor: "devin-cli",
        sessionId: "custom-session-88",
      });
      assert.equal(explicitClaim.ok, true);
      assert.equal((explicitClaim.data as { linkedSessionId?: string }).linkedSessionId, "custom-session-88");
      assert.equal(store.board!.getSessionLink("custom-session-88")?.actor, "devin-cli");
    } finally {
      store.stop();
    }
  });

  it("replays remote thread.deleted and channel.deleted events from XOR and removes stale local rows & FTS entries", async () => {
    const xor = makeInMemoryXorTransport();
    const board = new BoardEngine({
      config: { dbPath: ":memory:", backend: "xor", xorProject: "board", xorDb: "default" },
      xorTransport: xor.transport,
    });
    await board.start();
    try {
      // Seed a `#demo` channel + thread remotely on XOR and sync into local mirror
      const now = Date.now();
      xor.remoteDb
        .prepare(`INSERT INTO board_channels (name, description, mode, auto_dispatch, created_at) VALUES ('demo', 'Demo', 'queue', 0, ?)`)
        .run(now);
      xor.remoteDb
        .prepare(
          `INSERT INTO board_threads (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
           VALUES ('thr_demo_001', 'demo', 'Pip finds the puddle', 'task', 'ready', 'alice', '', '', NULL, 50, '{}', '[]', '', '', ?, ?)`,
        )
        .run(now, now);
      xor.remoteDb
        .prepare(`INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at) VALUES ('msg_demo_001', 'thr_demo_001', 'alice', 'Draft page 3', '{}', 0, ?)`)
        .run(now);
      xor.remoteDb
        .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('task.created', 'demo', 'thr_demo_001', 'msg_demo_001', 'alice', '{}', ?)`)
        .run(now);

      await board.syncFromXor();
      assert.ok(board.getThread("thr_demo_001"), "thread should be synced into local mirror");
      assert.equal(board.searchThreads({ q: "puddle" }).total, 1);
      assert.ok(board.listChannels().some((c) => c.name === "demo"));

      // Remote XOR deletes the thread and empty channel and appends thread.deleted + channel.deleted events
      xor.remoteDb.prepare(`DELETE FROM board_messages WHERE thread_id = 'thr_demo_001'`).run();
      xor.remoteDb.prepare(`DELETE FROM board_threads WHERE id = 'thr_demo_001'`).run();
      xor.remoteDb.prepare(`DELETE FROM board_channels WHERE name = 'demo'`).run();
      xor.remoteDb
        .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('thread.deleted', 'demo', 'thr_demo_001', '', 'alice', '{}', ?)`)
        .run(now + 1000);
      xor.remoteDb
        .prepare(`INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at) VALUES ('channel.deleted', 'demo', '', '', 'alice', '{}', ?)`)
        .run(now + 1001);

      await board.syncFromXor();
      assert.equal(board.getThread("thr_demo_001"), null, "deleted thread must be removed locally");
      assert.equal(board.searchThreads({ q: "puddle" }).total, 0, "deleted thread must be purged from FTS5");
      assert.equal(
        board.listChannels().some((c) => c.name === "demo"),
        false,
        "deleted empty channel must be removed locally",
      );
    } finally {
      board.stop();
    }
  });

  it("deduplicates overlapping watchers targeting the same URL and wakes thread participants on schedule.fired", async () => {
    const firedEvents: Array<{ type: string; actor: string; matchedNames: string[] }> = [];
    const board = new BoardEngine({
      config: {
        dbPath: ":memory:",
        backend: "sqlite",
        watchers: [
          {
            name: "spb-thread",
            events: ["message.posted", "schedule.fired"],
            participants: ["spb-bot"],
            ignoreActors: ["spb-bot"],
            targetKind: "webhook",
            target: "https://example.com/hooks/spb",
            cooldownSec: 15,
          },
          {
            name: "spb-human-overlap",
            events: ["message.posted"],
            actors: ["alice"],
            ignoreActors: ["spb-bot"],
            targetKind: "webhook",
            target: "https://example.com/hooks/spb",
            cooldownSec: 15,
          },
          {
            name: "grok-human",
            events: ["message.posted"],
            actors: ["alice"],
            ignoreActors: ["grok-bot"],
            targetKind: "webhook",
            target: "https://example.com/hooks/grok",
            cooldownSec: 15,
          },
        ],
      },
      onChange: (ev) => {
        if (!ev) return;
        const matches = board.matchWatchers(ev);
        firedEvents.push({
          type: ev.type,
          actor: ev.actor,
          matchedNames: matches.map((m) => m.watcher.name),
        });
      },
    });
    await board.start();
    try {
      const th = board.createThread({
        channel: "tasks",
        kind: "task",
        title: "Queue Dec 30 recap",
        body: "Deferred until Dec 29",
        author: "spb-bot",
        assignee: "spb-bot",
      }).thread;

      firedEvents.length = 0;

      // 1. Human reply matches BOTH spb-thread AND spb-human-overlap (same URL) + grok-human (different URL)
      //    -> target dedupe must fire spb ONCE and grok ONCE (never double-firing spb!)
      board.reply(th.id, { author: "alice", body: "manage this please" });
      assert.equal(firedEvents.length, 1);
      assert.deepEqual(firedEvents[0]!.matchedNames, ["spb-thread", "grok-human"]);

      // 2. Schedule follow-up set by spb-bot -> when due, schedule.fired emits actor="scheduler"
      //    so spb-thread wakes spb-bot cleanly despite ignoreActors=["spb-bot"]!
      firedEvents.length = 0;
      const runAtMs = Date.now() - 1000;
      board.scheduleFollowUp({
        threadId: th.id,
        actor: "spb-bot",
        prompt: "Re-pull 2026 numbers and queue Dec 30 recap",
        runAtMs,
      });
      firedEvents.length = 0;
      const due = board.fireDueSchedules(Date.now());
      assert.equal(due.length, 1);
      assert.equal(firedEvents.length, 1);
      assert.equal(firedEvents[0]!.type, "schedule.fired");
      assert.equal(firedEvents[0]!.actor, "scheduler");
      assert.deepEqual(firedEvents[0]!.matchedNames, ["spb-thread"]);
    } finally {
      board.stop();
    }
  });

  it("enforces exclusive single-writer lock on file-backed board.db and cleans up stale locks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-board-lock-"));
    const dbPath = join(dir, "board.db");
    try {
      // Stale lockfile with a dead PID should be automatically recovered
      writeFileSync(
        `${dbPath}.writer.lock`,
        JSON.stringify({ pid: 999999999, instanceId: "dead:0000", acquiredAt: Date.now() - 60_000 }),
        "utf8",
      );
      assert.equal(checkBoardWriterLock(dbPath).locked, false);

      const primary = new BoardEngine({ config: { enabled: true, backend: "sqlite", dbPath } });
      await primary.start();
      assert.equal(primary.hasWriterLock(), true);
      assert.equal(checkBoardWriterLock(dbPath).locked, true);
      assert.equal(checkBoardWriterLock(dbPath).pid, process.pid);

      // Non-strict second instance opens without writer lock (cannot drain/mirror/watch)
      const secondary = new BoardEngine({ config: { enabled: true, backend: "sqlite", dbPath } });
      assert.equal(secondary.hasWriterLock(), false);
      secondary.stop();

      // Strict second instance throws immediately
      assert.throws(
        () => new BoardEngine({ config: { enabled: true, backend: "sqlite", dbPath }, strictWriterLock: true }),
        /single-writer lock/i,
      );

      // Primary stop releases lock cleanly
      primary.stop();
      assert.equal(checkBoardWriterLock(dbPath).locked, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves identical canonical 16-char XOR messages without over-rekeying while still rekeying 10-char temp IDs", async () => {
    const xor = makeInMemoryXorTransport();
    const board = new BoardEngine({
      config: { enabled: true, backend: "xor", dbPath: ":memory:" },
      xorTransport: xor.transport,
    });
    await board.start();
    try {
      const now = Date.now();
      assert.equal(isLocalTempMessageId("msg_a1b2c3d4e5"), true);
      assert.equal(isLocalTempMessageId("msg_e1e3a24f32734db8"), false);

      // Seed remote XOR with a thread and TWO identical canonical 16-char messages 173ms apart
      // (reproducing the exact Dec 16 Isengard bug where findLocalDup overwrote copy #1 with copy #2!)
      xor.remoteDb
        .prepare(
          `INSERT INTO board_threads (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
           VALUES ('thr_3776ee2af9cb4d5a', 'tasks', 'Isengard', 'task', 'completed', 'codex-hobbiton', '', '', NULL, 50, '{}', '[]', '', '', ?, ?)`,
        )
        .run(now - 5000, now);
      xor.remoteDb
        .prepare(
          `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
           VALUES ('msg_e1e3a24f32734db8', 'thr_3776ee2af9cb4d5a', 'codex-hobbiton', '50c997d is on origin/greater-shire.', '{}', 0, ?)`,
        )
        .run(now - 200);
      xor.remoteDb
        .prepare(
          `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
           VALUES ('msg_621f5478c4cd4ff9', 'thr_3776ee2af9cb4d5a', 'codex-hobbiton', '50c997d is on origin/greater-shire.', '{}', 0, ?)`,
        )
        .run(now - 27);
      xor.remoteDb
        .prepare(
          `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at)
           VALUES ('message.posted', 'tasks', 'thr_3776ee2af9cb4d5a', 'msg_e1e3a24f32734db8', 'codex-hobbiton', '{}', ?)`,
        )
        .run(now - 200);
      xor.remoteDb
        .prepare(
          `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at)
           VALUES ('message.posted', 'tasks', 'thr_3776ee2af9cb4d5a', 'msg_621f5478c4cd4ff9', 'codex-hobbiton', '{}', ?)`,
        )
        .run(now - 27);

      await board.syncFromXor();

      const full = board.getThread("thr_3776ee2af9cb4d5a");
      assert.ok(full);
      const ids = full.messages.map((m) => m.id).sort();
      assert.deepEqual(ids, ["msg_621f5478c4cd4ff9", "msg_e1e3a24f32734db8"]);
    } finally {
      board.stop();
    }
  });

  it("serializes two-process outbox drains via atomic claim/lease and deduplicates retries by clientMessageId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-outbox-race-"));
    const dbPath = join(dir, "board.db");
    const xor = makeInMemoryXorTransport();
    let replyCalls = 0;
    let failFirstWithCommit = false;
    let msgSeq = 1;

    const transport: XorSqlTransport = {
      ...xor.transport,
      async boardOp(_project, _db, op, params) {
        if (op === "board_post") {
          const tid = "thr_race000000000001";
          const mid = "msg_0000000000000001";
          const now = Date.now();
          xor.remoteDb
            .prepare(
              `INSERT OR IGNORE INTO board_threads (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
               VALUES (?, ?, ?, 'discussion', 'open', ?, '', '', NULL, 50, '{}', '[]', '', '', ?, ?)`,
            )
            .run(tid, String(params["channel"]), String(params["title"]), String(params["actor"]), now, now);
          xor.remoteDb
            .prepare(
              `INSERT OR IGNORE INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
               VALUES (?, ?, ?, ?, ?, 0, ?)`,
            )
            .run(mid, tid, String(params["actor"]), String(params["body"]), JSON.stringify(params["data"] ?? {}), now);
          return { ok: true, fields: { thread_id: tid, message_id: mid, cursor: 1 }, data: { thread: { id: tid }, message: { id: mid } } };
        }
        if (op === "board_reply") {
          replyCalls++;
          // Simulate slow network round-trip so concurrent drainers overlap in time
          await new Promise((r) => setTimeout(r, 80));
          const mid = `msg_${String(++msgSeq).padStart(16, "0")}`;
          const now = Date.now();
          xor.remoteDb
            .prepare(
              `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
               VALUES (?, ?, ?, ?, ?, 0, ?)`,
            )
            .run(
              mid,
              String(params["thread_id"]),
              String(params["actor"]),
              String(params["body"]),
              JSON.stringify(params["data"] ?? {}),
              now,
            );
          if (failFirstWithCommit) {
            // Simulate response timeout AFTER XOR already committed the row!
            failFirstWithCommit = false;
            return { ok: false, error: "fetch failed: timeout" };
          }
          return { ok: true, fields: { message_id: mid, cursor: msgSeq }, data: { message: { id: mid } } };
        }
        return { ok: true };
      },
    };

    const procA = new BoardEngine({
      config: { enabled: true, backend: "xor", dbPath },
      xorTransport: transport,
      acquireWriterLock: false,
      outboxLeaseMs: 10_000,
    });
    const procB = new BoardEngine({
      config: { enabled: true, backend: "xor", dbPath },
      xorTransport: transport,
      acquireWriterLock: false,
      outboxLeaseMs: 10_000,
    });
    await procA.start();
    await procB.start();
    try {
      const created = procA.createThread({ channel: "tasks", title: "Race test", body: "Root", author: "codex" });
      await procA.flushXor();

      // 1. Enqueue one reply on procA and race procA + procB draining the SAME board.db concurrently
      procA.reply(created.thread.id, { author: "codex", body: "Single reply under concurrent drain" });
      await Promise.all([procA.flushXor(), procB.flushXor()]);

      assert.equal(replyCalls, 1, "atomic claim/lease must ensure only one drainer sends the outbox row");
      assert.equal(procA.getPendingOutboxCount(), 0);

      // 2. Simulate timeout AFTER XOR commits -> retry must detect clientMessageId and NOT post a 2nd copy
      failFirstWithCommit = true;
      procA.reply(created.thread.id, { author: "codex", body: "Committed before timeout" });
      await (procA as unknown as { xorWriteQueue: Promise<void> }).xorWriteQueue; // attempt 1 commits to XOR then returns transient timeout
      assert.equal(replyCalls, 2);
      assert.equal(procA.getPendingOutboxCount(), 1);

      // Force retry: findAlreadyCommittedXorWrite finds clientMessageId and rekeys WITHOUT calling boardOp again!
      await procA.flushXor();
      assert.equal(replyCalls, 2, "idempotency pre-flight lookup must prevent duplicate XOR post on retry");
      assert.equal(procA.getPendingOutboxCount(), 0);

      const remoteRows = xor.remoteDb
        .prepare(`SELECT id FROM board_messages WHERE thread_id = 'thr_race000000000001' AND body = 'Committed before timeout'`)
        .all();
      assert.equal(remoteRows.length, 1);
    } finally {
      procA.stop();
      procB.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists BoardProgressMirror dedupe state across restarts and blocks non-writer mirroring", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-mirror-persist-"));
    const dbPath = join(dir, "board.db");
    let nowMs = 1_700_000_000_000;
    try {
      const board1 = new BoardEngine({ config: { enabled: true, backend: "sqlite", dbPath } });
      await board1.start();
      const th = board1.createThread({
        channel: "general",
        title: "Hobbiton",
        body: "Start",
        author: "codex-hobbiton",
      }).thread;
      board1.setSessionLink("sess-hob-1", th.id, "codex-hobbiton");

      const agent: AgentItem = {
        id: "t3:arch1:sess-hob-1",
        name: "Hobbiton",
        kind: "t3",
        kindLabel: "T3",
        host: "arch1",
        workspace: "hobbiton",
        status: "review",
        statusLabel: "Review",
        activity: "Idle",
        latest: "Done",
        sinceMs: nowMs - 5000,
        lastTurnAt: nowMs,
        lastTurnSummary: "The Orc overhaul is finished and pushed to greater-shire.",
        jump: { kind: "t3code", sessionId: "sess-hob-1", cwd: "/repos/hobbiton" },
      };

      const mirror1 = new BoardProgressMirror(board1, { enabled: true, minIntervalSec: 600, maxChars: 600 }, () => nowMs);
      const first = mirror1.observeAgent(agent, "working", nowMs - 5000);
      assert.equal(first.posted, true);

      // Non-writer second engine on the same DB must NOT mirror at all
      const nonWriter = new BoardEngine({ config: { enabled: true, backend: "sqlite", dbPath } });
      const mirrorNonWriter = new BoardProgressMirror(nonWriter, { enabled: true, minIntervalSec: 600, maxChars: 600 }, () => nowMs + 100);
      const blocked = mirrorNonWriter.observeAgent(agent, "working", nowMs - 5000);
      assert.equal(blocked.posted, false);
      assert.equal(blocked.skippedReason, "not_writer");
      mirrorNonWriter.stop();
      nonWriter.stop();

      // Simulate clean daemon restart: new BoardEngine + new BoardProgressMirror reading persisted mirror_state
      mirror1.stop();
      board1.stop();

      const board2 = new BoardEngine({ config: { enabled: true, backend: "sqlite", dbPath } });
      await board2.start();
      const mirror2 = new BoardProgressMirror(board2, { enabled: true, minIntervalSec: 600, maxChars: 600 }, () => nowMs + 15_000);
      const afterRestart = mirror2.observeAgent(agent, "working", nowMs - 5000);
      assert.equal(afterRestart.posted, false);
      assert.equal(afterRestart.skippedReason, "duplicate");

      const full = board2.getThread(th.id);
      assert.equal(full?.messages.length, 2, "must contain only root + 1 mirrored message");
      mirror2.stop();
      board2.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("additively reconciles missing XOR messages by ID and exposes steward sync status via board_status and bridge_versions", async () => {
    const xor = makeInMemoryXorTransport();
    const cfg: BridgeConfig = {
      machineName: "arch1",
      role: "hub",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-reconcile.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "xor",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "rblalock",
      },
    };

    const store = new BridgeStore(cfg, []);
    (store.board as unknown as { xorTransport: XorSqlTransport }).xorTransport = xor.transport;
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      const now = Date.now();
      // Seed XOR with an existing thread + 2 messages AND an orphaned message whose thread was deleted
      xor.remoteDb
        .prepare(
          `INSERT INTO board_threads (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
           VALUES ('thr_reconcile00001', 'tasks', 'Drift test', 'task', 'open', 'grok-bot', '', '', NULL, 50, '{}', '[]', '', '', ?, ?)`,
        )
        .run(now - 2000, now - 1000);
      xor.remoteDb
        .prepare(
          `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
           VALUES ('msg_reconcile00001', 'thr_reconcile00001', 'grok-bot', 'First message', '{}', 0, ?),
                  ('msg_reconcile00002', 'thr_reconcile00001', 'grok-bot', 'Missed historical message', '{}', 0, ?),
                  ('msg_orphan_demo01', 'thr_deleted_demo01', 'grok-bot', 'Deleted demo orphan', '{}', 0, ?)`,
        )
        .run(now - 2000, now - 1000, now - 5000);

      // Even with NO board_events (simulating cursor already past historical drift), reconcile heals both messages!
      const statusRes = await mcp.callTool("board_status", { reconcile: true });
      assert.equal(statusRes.ok, true);
      const rec = statusRes.data as {
        ok: boolean;
        repairedThreads: number;
        repairedMessages: number;
        diffCount: number;
        sync: {
          xorLastCursor: number;
          outboxPending: number;
          reconcileDiffCount: number;
          localThreadCount: number;
          localMessageCount: number;
          writerLocked: boolean;
        };
      };
      assert.equal(rec.repairedThreads, 1);
      assert.equal(rec.repairedMessages, 2);
      assert.equal(rec.diffCount, 0);
      assert.equal(rec.sync.outboxPending, 0);
      assert.equal(rec.sync.reconcileDiffCount, 0);
      assert.equal(rec.sync.localThreadCount, 1);
      assert.equal(rec.sync.localMessageCount, 2, "deleted-thread orphan must NOT be imported");
      assert.equal(rec.sync.writerLocked, true);

      // bridge_versions also exposes boardSync for steward check
      const verRes = await mcp.callTool("bridge_versions", {});
      assert.equal(verRes.ok, true);
      const verData = verRes.data as { boardSync: { reconcileDiffCount: number; outboxPending: number; xorLastCursor: number } };
      assert.equal(verData.boardSync.reconcileDiffCount, 0);
      assert.equal(verData.boardSync.outboxPending, 0);
      assert.equal(typeof verData.boardSync.xorLastCursor, "number");
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("syncs session_link labels to Board threads and delivers human/coordinator replies back to linked local T3 sessions", async () => {
    const delivered: Array<{ sessionId: string; text: string }> = [];
    const mockT3Plugin = {
      source: "builtin" as const,
      path: "mock-t3",
      manifest: {
        id: "agents-t3",
        name: "Mock T3",
        version: "0.1.0",
        description: "Mock T3 plugin for two-way Board reply delivery test",
        kind: "agent-source" as const,
        scope: "machine" as const,
        pollIntervalMs: 60_000,
        collect: () => ({
          agents: [
            {
              id: "t3:arch1:11111111-2222-3333-4444-555555555555",
              name: "Hobbiton",
              kind: "t3",
              kindLabel: "T3",
              host: "arch1",
              workspace: "hobbiton",
              status: "review" as const,
              statusLabel: "REVIEW READY",
              activity: "Waiting",
              latest: "Waiting",
              sinceMs: Date.now() - 1000,
              jump: {
                kind: "t3code" as const,
                sessionId: "11111111-2222-3333-4444-555555555555",
                cwd: "/repos/hobbiton",
              },
            },
          ],
        }),
        actions: {
          send: {
            id: "send",
            description: "Send to mock T3 thread",
            mutating: true,
            run: (_ctx: unknown, args: Record<string, unknown>) => {
              delivered.push({ sessionId: String(args["sessionId"]), text: String(args["text"]) });
              return { ok: true, message: "sent" };
            },
          },
        },
      },
    };

    const cfg: BridgeConfig = {
      machineName: "arch1",
      role: "hub",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-session-wake.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "rblalock",
      },
    };

    const store = new BridgeStore(cfg, [mockT3Plugin]);
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      const postRes = await mcp.callTool("board_post", {
        channel: "tasks",
        kind: "task",
        title: "Hobbiton Orc silhouettes",
        body: "Working on Isengard.",
        actor: "codex-hobbiton",
      });
      const tid = (postRes.data as { thread: { id: string } }).thread.id;

      // Claiming automatically links the live T3 session AND syncs session_* + t3_thread labels onto the Board thread!
      const claimRes = await mcp.callTool("board_task_claim", {
        threadId: tid,
        actor: "codex-hobbiton",
      });
      assert.equal(claimRes.ok, true);
      const threadAfterClaim = store.board!.getThread(tid)!.thread;
      assert.equal(threadAfterClaim.labels["session_id"], "11111111-2222-3333-4444-555555555555");
      assert.equal(threadAfterClaim.labels["session_kind"], "t3");
      assert.equal(threadAfterClaim.labels["session_host"], "arch1");
      assert.equal(threadAfterClaim.labels["t3_thread"], "11111111-2222-3333-4444-555555555555");

      // 1. Self reply from owning actor must NOT echo back to session
      await mcp.callTool("board_reply", { threadId: tid, actor: "codex-hobbiton", body: "Self update" });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(delivered.length, 0);

      // 2. [auto] mirror reply must NOT echo back to session
      store.board!.reply(tid, { author: "grok-bot", body: "[auto] mirrored noise", data: { autoMirror: true } });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(delivered.length, 0);

      // 3. Human/coordinator reply delivers directly to linked local T3 thread exactly once!
      await mcp.callTool("board_reply", { threadId: tid, actor: "grok-bot", body: "Rick picked Variant B — ship it." });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.sessionId, "11111111-2222-3333-4444-555555555555");
      assert.match(delivered[0]!.text, /Rick picked Variant B/);
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("Phase 0 fault-injection: 30-worker claim fencing, zombie-lease rejection, persistent loop breaker, and /halt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-phase0-"));
    const dbPath = join(dir, "board.db");
    let fakeNow = 1_750_000_000_000;
    const firedSchedules: string[] = [];

    const makeBoard = () =>
      new BoardEngine({
        config: {
          dbPath,
          backend: "sqlite",
          defaultLeaseSec: 60,
          humanActor: "alice",
          watchers: [
            {
              name: "bot-a-watch",
              events: ["message.posted"],
              channels: ["tasks", "ops"],
              ignoreActors: ["bot-a"],
              targetKind: "webhook",
              target: "http://127.0.0.1:9999/a",
              cooldownSec: 5,
              maxHops: 4,
              hopWindowSec: 600,
            },
          ],
        },
        nowFn: () => fakeNow,
        acquireWriterLock: false,
        onScheduleFired: (sch) => firedSchedules.push(sch.id),
      });

    let board = makeBoard();
    await board.start();

    try {
      // 1. 30 workers race to claim 10 tasks (each with a blocked downstream dependent)
      const roots: string[] = [];
      const dependents: string[] = [];
      for (let i = 0; i < 10; i++) {
        const r = board.createThread({
          channel: "tasks",
          title: `Root task ${i}`,
          kind: "task",
          author: "alice",
          priority: 10 + i,
        });
        const d = board.createThread({
          channel: "tasks",
          title: `Dependent task ${i}`,
          kind: "task",
          author: "alice",
          dependsOn: [r.thread.id],
        });
        roots.push(r.thread.id);
        dependents.push(d.thread.id);
      }

      const winners = new Map<string, { worker: string; epoch: number }>();
      for (let w = 0; w < 30; w++) {
        const worker = `worker-${w}`;
        const claim = board.claimTask({ channel: "tasks", actor: worker, leaseSec: 60 });
        if (claim.ok && claim.thread) {
          assert.equal(winners.has(claim.thread.id), false, "No task may ever be double-claimed");
          assert.equal(claim.claimEpoch, 1);
          assert.equal(claim.thread.claimEpoch, 1);
          winners.set(claim.thread.id, { worker, epoch: claim.claimEpoch! });
        }
      }
      assert.equal(winners.size, 10, "Exactly 10 of 30 workers win the 10 ready tasks");

      // 2. Non-holder cannot settle another worker's claimed task
      const firstRoot = roots[0]!;
      const firstDep = dependents[0]!;
      const firstWinner = winners.get(firstRoot)!;
      const hijack = board.settleTask(firstRoot, {
        action: "complete",
        actor: "rogue-worker",
        summary: "Dishonest complete",
      });
      assert.equal(hijack.ok, false);
      assert.equal(hijack.reason, "not_lease_holder");
      assert.equal(board.getThread(firstDep)?.thread.status, "blocked");

      // 3. Lease expires -> epoch increments -> zombie original worker is fenced out!
      fakeNow += 61_000;
      const zombieSettleWithEpoch = board.settleTask(firstRoot, {
        action: "complete",
        actor: firstWinner.worker,
        claimEpoch: firstWinner.epoch,
        summary: "Late zombie complete with stale epoch",
      });
      assert.equal(zombieSettleWithEpoch.ok, false);
      assert.equal(zombieSettleWithEpoch.reason, "stale_epoch");
      assert.equal(board.getThread(firstDep)?.thread.status, "blocked");

      const zombieSettleNoEpoch = board.settleTask(firstRoot, {
        action: "complete",
        actor: firstWinner.worker,
        summary: "Late zombie complete without epoch",
      });
      assert.equal(zombieSettleNoEpoch.ok, false);
      assert.equal(zombieSettleNoEpoch.reason, "lease_expired");
      assert.equal(board.getThread(firstDep)?.thread.status, "blocked");

      // Replacement worker claims -> gets incremented epoch (3: 1 initial, 2 expiry, 3 new claim) -> settles cleanly!
      const replacement = board.claimTask({ threadId: firstRoot, actor: "worker-replacement", leaseSec: 120 });
      assert.equal(replacement.ok, true);
      assert.equal(replacement.claimEpoch, 3);
      assert.equal(board.renewLease(firstRoot, "worker-replacement", 120, 1).reason, "stale_epoch");
      assert.equal(board.renewLease(firstRoot, "worker-replacement", 120, 3).ok, true);

      const goodSettle = board.settleTask(firstRoot, {
        action: "complete",
        actor: "worker-replacement",
        claimEpoch: 3,
        summary: "Verified cleanly",
      });
      assert.equal(goodSettle.ok, true);
      assert.equal(board.getThread(firstDep)?.thread.status, "ready", "Valid fenced settlement unblocks dependent");

      // 4. Persistent watcher loop breaker survives daemon restart and resets on human reply
      const pingThread = board.createThread({
        channel: "ops",
        title: "Ping-pong canary",
        kind: "discussion",
        author: "bot-b",
      });
      let fires = 0;
      for (let hop = 0; hop < 8; hop++) {
        fakeNow += 10_000; // past 5s cooldown
        const rep = board.reply(pingThread.thread.id, { author: "bot-b", body: `Automated reply #${hop + 1}` });
        const matched = board.matchWatchers(rep.event!);
        fires += matched.length;
      }
      assert.equal(fires, 4, "Loop breaker must cap watcher fires at maxHops=4");
      assert.equal(board.getWatcherHopCount(pingThread.thread.id, "bot-a-watch").tripped, true);
      assert.equal(board.getThread(pingThread.thread.id)?.thread.status, "held", "Tripped loop auto-holds thread");

      // Simulate daemon restart on same SQLite file: loop breaker remains tripped!
      board.stop();
      board = makeBoard();
      await board.start();
      fakeNow += 10_000;
      const afterRestartRep = board.reply(pingThread.thread.id, { author: "bot-b", body: "Still looping after restart" });
      assert.equal(board.matchWatchers(afterRestartRep.event!).length, 0, "Tripped loop must persist across restart");

      // Human posts a reply -> resets hop counter so watcher can resume cleanly
      fakeNow += 10_000;
      const humanRep = board.reply(pingThread.thread.id, { author: "alice", body: "I stepped in — proceed with option A" });
      assert.equal(board.getWatcherHopCount(pingThread.thread.id, "bot-a-watch").hopCount, 0);
      assert.equal(board.matchWatchers(humanRep.event!).length, 1);

      // 5. Global /halt freezes claims, watchers, schedules, and agent settlements — persists across restart
      const schedThread = roots[1]!;
      board.scheduleFollowUp({ threadId: schedThread, actor: "bot-a", prompt: "Check CI", inSec: 5 });
      const halted = board.halt("alice", "Investigating prod deploy");
      assert.equal(halted.halted, true);
      assert.equal(board.getSnapshot().halted, true);

      // Reopen DB to prove /halt persists across daemon restart
      board.stop();
      board = makeBoard();
      await board.start();
      assert.equal(board.isHalted(), true);
      assert.equal(board.claimTask({ channel: "tasks", actor: "worker-x" }).reason, "board_halted");
      const haltedAgentSettle = board.settleTask(roots[2]!, { action: "complete", actor: "worker-2", summary: "Nope" });
      assert.equal(haltedAgentSettle.ok, false);
      assert.equal(haltedAgentSettle.reason, "board_halted");
      fakeNow += 20_000;
      assert.equal(board.fireDueSchedules(fakeNow).length, 0, "Schedules must not fire while halted");
      const haltedReply = board.reply(pingThread.thread.id, { author: "bot-b", body: "Ping during halt" });
      assert.equal(board.matchWatchers(haltedReply.event!).length, 0, "Watchers must not fire while halted");

      // Human operator can still override while halted
      assert.equal(board.settleTask(roots[2]!, { action: "hold", actor: "alice", summary: "Paused manually" }).ok, true);

      // Resume restores normal operations
      board.resume("alice");
      assert.equal(board.isHalted(), false);
      assert.equal(board.fireDueSchedules(fakeNow).length, 1, "Schedules resume cleanly after /resume");
      assert.equal(firedSchedules.length, 1);
      assert.equal(board.claimTask({ threadId: firstDep, actor: "worker-after-resume" }).ok, true);
    } finally {
      board.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Phase 2 proof gate: blocks self-completion, enforces :::result, bounces on blocking :::finding, gates blast=prod, and runs verify_url probes", async () => {
    const board = new BoardEngine({
      config: {
        dbPath: ":memory:",
        backend: "sqlite",
        defaultLeaseSec: 120,
        humanActor: "alice",
      },
    });
    await board.start();

    try {
      // 1. Acceptance criteria check
      const vague = board.createThread({
        channel: "tasks",
        title: "Vague task without criteria",
        kind: "task",
        author: "alice",
      });
      assert.equal(board.hasAcceptanceCriteria(vague.thread.id), false);

      const repoTask = board.createThread({
        channel: "tasks",
        title: "Add webhook retry cap",
        body: "Cap retries at 3.\n\n:::plan\ntitle: Acceptance criteria\n- [ ] pnpm test passes\n:::",
        kind: "task",
        author: "alice",
        labels: { blast: "repo" },
      });
      assert.equal(board.hasAcceptanceCriteria(repoTask.thread.id), true);

      const downstream = board.createThread({
        channel: "tasks",
        title: "Notify docs team",
        kind: "task",
        author: "alice",
        dependsOn: [repoTask.thread.id],
      });
      assert.equal(downstream.thread.status, "blocked");

      // Worker claims task
      const c1 = board.claimTask({ threadId: repoTask.thread.id, actor: "worker-a" });
      assert.equal(c1.ok, true);

      // 2. Worker tries to self-complete without proof -> proof_required
      const noProof = board.settleTask(repoTask.thread.id, {
        action: "complete",
        actor: "worker-a",
        claimEpoch: c1.claimEpoch,
        summary: "Looks good to me!",
      });
      assert.equal(noProof.ok, false);
      assert.equal(noProof.reason, "proof_required");
      assert.equal(board.getThread(downstream.thread.id)?.thread.status, "blocked");

      // 3. Worker attaches :::result but still tries to self-complete -> self_verification_forbidden
      const goodProof = [
        "Capped webhook retries at 3. Ready for verification.",
        "",
        ":::result",
        "category: code",
        "repo: acme-api",
        "sha: 8f31c9a",
        "- [x] pnpm test (214/214)",
        ":::",
      ].join("\n");
      const selfComplete = board.settleTask(repoTask.thread.id, {
        action: "complete",
        actor: "worker-a",
        claimEpoch: c1.claimEpoch,
        summary: goodProof,
      });
      assert.equal(selfComplete.ok, false);
      assert.equal(selfComplete.reason, "self_verification_forbidden");

      // 4. Worker submits request_verification -> moves to verifying
      const reqVer = board.settleTask(repoTask.thread.id, {
        action: "request_verification",
        actor: "worker-a",
        claimEpoch: c1.claimEpoch,
        summary: goodProof,
      });
      assert.equal(reqVer.ok, true);
      assert.equal(reqVer.thread?.status, "verifying");
      assert.equal(board.getThread(downstream.thread.id)?.thread.status, "blocked");

      // 5. Verifier posts a blocking :::finding -> automatically bounces verifying task back to ready!
      board.reply(repoTask.thread.id, {
        author: "verifier-bot",
        body: "Missing dead-letter queue test.\n\n:::finding\nseverity: blocking\ntitle: Add DLQ test\n:::",
      });
      assert.equal(board.getThread(repoTask.thread.id)?.thread.status, "ready");

      // Worker re-claims, submits updated proof, and independent verifier completes -> unblocks downstream!
      const c2 = board.claimTask({ threadId: repoTask.thread.id, actor: "worker-a" });
      assert.equal(c2.ok, true);
      const reqVer2 = board.settleTask(repoTask.thread.id, {
        action: "request_verification",
        actor: "worker-a",
        claimEpoch: c2.claimEpoch,
        summary: goodProof,
      });
      assert.equal(reqVer2.ok, true);
      assert.equal(reqVer2.thread?.status, "verifying");

      // Same worker still cannot self-verify in verifying state
      const stillForbidden = board.settleTask(repoTask.thread.id, {
        action: "complete",
        actor: "worker-a",
        summary: "Self-approving now",
      });
      assert.equal(stillForbidden.ok, false);
      assert.equal(stillForbidden.reason, "self_verification_forbidden");

      // Independent verifier settles complete -> unblocks downstream!
      const verified = board.settleTask(repoTask.thread.id, {
        action: "complete",
        actor: "verifier-bot",
        summary: "Independent verification passed on 8f31c9a.",
      });
      assert.equal(verified.ok, true);
      assert.equal(verified.thread?.status, "completed");
      assert.equal(board.getThread(downstream.thread.id)?.thread.status, "ready");

      // 6. blast=prod blocks even an independent verifier and requires human approval
      const prodTask = board.createThread({
        channel: "ops",
        title: "Deploy webhook cap to prod",
        kind: "task",
        author: "alice",
        labels: { blast: "prod", verify_url: "https://example.test/health" },
      });
      const cp = board.claimTask({ threadId: prodTask.thread.id, actor: "deploy-bot" });
      assert.equal(cp.ok, true);
      assert.equal(
        board.settleTask(prodTask.thread.id, {
          action: "request_verification",
          actor: "deploy-bot",
          claimEpoch: cp.claimEpoch,
          summary: goodProof,
        }).ok,
        true,
      );
      const botProdComplete = board.settleTask(prodTask.thread.id, {
        action: "complete",
        actor: "verifier-bot",
      });
      assert.equal(botProdComplete.ok, false);
      assert.equal(botProdComplete.reason, "prod_requires_human");

      // Deterministic probe on blast=prod passes -> posts :::result and keeps verifying for human approval
      const prodProbe = await board.runDeterministicVerify(prodTask.thread.id, {
        fetchFn: (async () => new Response("ok", { status: 200 })) as typeof fetch,
      });
      assert.equal(prodProbe.ok, true);
      assert.equal(prodProbe.verified, true);
      assert.equal(prodProbe.status, "verifying");

      // Human approves -> completes!
      const humanOk = board.settleTask(prodTask.thread.id, { action: "complete", actor: "alice" });
      assert.equal(humanOk.ok, true);
      assert.equal(humanOk.thread?.status, "completed");

      // 7. Deterministic verify_url probe on reversible task: 500 bounces -> 200 auto-completes!
      const probeTask = board.createThread({
        channel: "ops",
        title: "Restore docs health endpoint",
        kind: "task",
        author: "alice",
        labels: { blast: "repo", verify_url: "https://docs.example.test/health" },
      });
      const cProbe = board.claimTask({ threadId: probeTask.thread.id, actor: "docs-bot" });
      board.settleTask(probeTask.thread.id, {
        action: "request_verification",
        actor: "docs-bot",
        claimEpoch: cProbe.claimEpoch,
        summary: goodProof,
      });
      const failProbe = await board.runDeterministicVerify(probeTask.thread.id, {
        fetchFn: (async () => new Response("err", { status: 503 })) as typeof fetch,
      });
      assert.equal(failProbe.verified, false);
      assert.equal(failProbe.status, "ready");

      const cProbe2 = board.claimTask({ threadId: probeTask.thread.id, actor: "docs-bot" });
      board.settleTask(probeTask.thread.id, {
        action: "request_verification",
        actor: "docs-bot",
        claimEpoch: cProbe2.claimEpoch,
        summary: goodProof,
      });
      const passProbe = await board.runDeterministicVerify(probeTask.thread.id, {
        fetchFn: (async () => new Response("ok", { status: 200 })) as typeof fetch,
      });
      assert.equal(passProbe.ok, true);
      assert.equal(passProbe.verified, true);
      assert.equal(passProbe.status, "completed");
    } finally {
      board.stop();
    }
  });

  it("Phase 3 & 4: opt-in spawn dispatcher, active file overlaps, :::steer, perpetual outcome schedules, and 4-number scorecard auto-downgrade", async () => {
    let fakeNow = 1_750_100_000_000;
    const spawnedCalls: Array<{ pluginId: string; actionId: string; args: Record<string, unknown> }> = [];

    const mockT3 = {
      source: "builtin" as const,
      manifest: {
        id: "agents-t3",
        name: "T3",
        version: "0.1.0",
        description: "Mock T3",
        pollIntervalMs: 60_000,
        kind: "agent-source" as const,
        scope: "machine" as const,
        detect: async () => true,
        collect: async () => ({ agents: [] }),
        actions: {
          start: {
            id: "start",
            description: "Start T3 session",
            run: async (_ctx: unknown, args: Record<string, unknown>) => {
              spawnedCalls.push({ pluginId: "agents-t3", actionId: "start", args });
              return { ok: true, message: "Started T3", data: { threadId: "t3-spawn-1", host: "dev-box" } };
            },
          },
        },
      },
    };

    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      hubUrl: "",
      socketPath: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "alice",
        autopilot: { enabled: true, mode: "supervised", maxReworkRate: 0.3, defaultBudgetMin: 20 },
        watchers: [
          {
            name: "auto-t3-dispatcher",
            events: ["task.created", "task.ready"],
            channels: ["tasks"],
            targetKind: "spawn",
            target: "t3:acme-api",
            cooldownSec: 5,
          },
        ],
      },
    };

    const store = new BridgeStore(cfg, [mockT3]);
    await store.start();
    try {
      // 1. Vague task without acceptance criteria is held cleanly (zero spawns!)
      const vague = store.board!.createThread({
        channel: "tasks",
        title: "Make API faster somehow",
        kind: "task",
        author: "alice",
      });
      assert.equal(spawnedCalls.length, 0);
      assert.equal(store.board!.getThread(vague.thread.id)?.thread.status, "held");
      assert.equal(store.board!.getDispatchDecisions()[0]?.action, "held_no_criteria");

      // 2. blast=prod task with criteria is held for human decision before auto-dispatch
      const prod = store.board!.createThread({
        channel: "tasks",
        title: "Rotate prod DB password",
        body: ":::plan\ntitle: Steps\n- [ ] Rotate secret\n:::",
        kind: "task",
        author: "alice",
        labels: { blast: "prod" },
      });
      assert.equal(spawnedCalls.length, 0);
      assert.equal(store.board!.getThread(prod.thread.id)?.thread.status, "held");
      assert.equal(store.board!.getDispatchDecisions()[0]?.action, "held_blast_prod");

      // 3. Reversible task with acceptance criteria auto-claims and spawns T3!
      const good = store.board!.createThread({
        channel: "tasks",
        title: "Fix pagination off-by-one",
        body: ":::plan\ntitle: Criteria\n- [ ] pnpm test passes\n:::",
        kind: "task",
        author: "alice",
        labels: { blast: "repo", files: "src/pagination.ts, src/api.ts" },
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(spawnedCalls.length, 1);
      const afterSpawn = store.board!.getThread(good.thread.id)!.thread;
      assert.equal(afterSpawn.status, "claimed");
      assert.equal(afterSpawn.claimedBy, "auto-t3-dispatcher");
      assert.equal(afterSpawn.labels["t3_thread"], "t3-spawn-1");

      // 4. Durable :::steer action posts structured block on thread
      const steerRes = await store.runAction("board", "steer", {
        threadId: good.thread.id,
        actor: "alice",
        checkpoint: 2,
        directive: "Keep page size capped at 100",
      });
      assert.equal(steerRes.ok, true);
      const steerMsgs = store.board!.getThread(good.thread.id)!.messages;
      assert.ok(steerMsgs.some((m) => m.body.includes(":::steer") && m.body.includes("checkpoint: 2")));

      // 5. Active-only file overlap detector fires ONLY when >= 2 active runs touch same file
      assert.equal(store.board!.detectActiveOverlaps().length, 0);
      const second = store.board!.createThread({
        channel: "ops",
        title: "Refactor API error codes",
        kind: "task",
        author: "alice",
        labels: { files: "src/api.ts, src/errors.ts" },
      });
      store.board!.claimTask({ threadId: second.thread.id, actor: "worker-b" });
      const overlaps = store.board!.detectActiveOverlaps();
      assert.equal(overlaps.length, 1);
      assert.equal(overlaps[0]?.file, "src/api.ts");
      assert.equal(overlaps[0]?.threadIds.length, 2);

      // 6. Perpetual recurring outcome schedule re-arms automatically on fire
      const recurring = new BoardEngine({
        config: { dbPath: ":memory:", backend: "sqlite", humanActor: "alice" },
        nowFn: () => fakeNow,
      });
      await recurring.start();
      try {
        const outcome = recurring.createThread({
          channel: "ops",
          title: "Docs stay 100% live",
          kind: "task",
          author: "alice",
          labels: { verify_url: "https://docs.example.test" },
        });
        const sch = recurring.scheduleFollowUp({
          threadId: outcome.thread.id,
          actor: "alice",
          prompt: "Verify docs health",
          intervalSec: 300,
        });
        assert.equal(sch.ok, true);
        assert.equal(sch.schedule?.intervalSec, 300);

        fakeNow += 305_000;
        const firstFire = recurring.fireDueSchedules(fakeNow);
        assert.equal(firstFire.length, 1);
        assert.equal(firstFire[0]?.status, "pending", "Recurring outcome schedule must re-arm");

        fakeNow += 305_000;
        const secondFire = recurring.fireDueSchedules(fakeNow);
        assert.equal(secondFire.length, 1, "Recurring outcome schedule fires again after intervalSec");

        // 7. Four-number scorecard auto-downgrades to propose when rework rate > 30% (>=5 samples)
        for (let i = 0; i < 3; i++) {
          const t = recurring.createThread({ channel: "tasks", title: `Pass ${i}`, kind: "task", author: "alice" });
          recurring.settleTask(t.thread.id, { action: "complete", actor: "worker-1", force: true });
        }
        for (let i = 0; i < 3; i++) {
          const t = recurring.createThread({ channel: "tasks", title: `Fail ${i}`, kind: "task", author: "alice" });
          recurring.settleTask(t.thread.id, { action: "fail", actor: "worker-1", force: true });
        }
        const card = recurring.getAutopilotScorecard();
        assert.equal(card.verifiedOutcomes, 3);
        assert.equal(card.reworkRate, 0.5);
        assert.equal(card.downgradedToPropose, true);
      } finally {
        recurring.stop();
      }
    } finally {
      store.stop();
    }
  });

  it("Judge hardening: blocks MCP gate bypasses, SSRF verify_url, protected label edits, halt lease expiry, and passive-webhook false holds", async () => {
    let fakeNow = 1_750_200_000_000;
    const cfg: BridgeConfig = {
      machineName: "dev-box",
      role: "standalone",
      port: 0,
      bindHost: "127.0.0.1",
      hubUrl: "",
      socketPath: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 60,
        humanActor: "alice",
        watchers: [
          {
            // Passive webhook without explicit maxHops MUST NOT auto-hold healthy threads
            name: "passive-notify",
            events: ["message.posted"],
            channels: ["tasks"],
            targetKind: "webhook",
            target: "http://127.0.0.1:9999/notify",
            cooldownSec: 5,
          },
        ],
      },
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      const prod = store.board!.createThread({
        channel: "tasks",
        title: "Ship prod billing change",
        kind: "task",
        author: "alice",
        labels: { blast: "prod" },
      });

      // 1. MCP cannot bypass gates via force:true, omitted actor, human actor spoofing, or smuggled action
      const forceTry = await mcp.callTool("board_task_settle", {
        threadId: prod.thread.id,
        action: "complete",
        actor: "rogue-bot",
        force: true,
      });
      assert.equal(forceTry.ok, false);

      const omittedActor = await mcp.callTool("board_task_settle", {
        threadId: prod.thread.id,
        action: "complete",
      });
      assert.equal(omittedActor.ok, false);

      const spoofHuman = await mcp.callTool("board_task_settle", {
        threadId: prod.thread.id,
        action: "complete",
        actor: "Alice",
      });
      assert.equal(spoofHuman.ok, false);

      const smuggleResume = await mcp.callTool("board_task_settle", {
        threadId: prod.thread.id,
        action: "resume",
        actor: "rogue-bot",
      });
      assert.equal(smuggleResume.ok, false);

      // 2. Non-human MCP agent cannot mutate protected policy labels (verify_url, blast, require_proof)
      const labelAttack = await mcp.callTool("board_labels", {
        threadId: prod.thread.id,
        actor: "rogue-bot",
        set: { verify_url: "http://169.254.169.254/latest/meta-data" },
      });
      assert.equal(labelAttack.ok, false);

      // 3. SSRF protection rejects loopback / private / link-local / tailnet / file:// verify_url
      const ssrfThread = store.board!.createThread({
        channel: "ops",
        title: "SSRF test",
        kind: "task",
        author: "alice",
        labels: { verify_url: "http://169.254.169.254/latest/meta-data" },
      });
      const ssrfRes = await store.board!.runDeterministicVerify(ssrfThread.thread.id);
      assert.equal(ssrfRes.ok, false);
      assert.match(ssrfRes.error || "", /blocked/i);

      // 4. Passive webhook without maxHops does NOT force-hold a healthy claimed task after 12 replies
      const healthy = store.board!.createThread({
        channel: "tasks",
        title: "Long-running healthy build",
        kind: "task",
        author: "alice",
      });
      store.board!.claimTask({ threadId: healthy.thread.id, actor: "worker-1" });
      for (let i = 0; i < 12; i++) {
        const rep = store.board!.reply(healthy.thread.id, { author: "worker-1", body: `Progress ${i}` });
        store.board!.matchWatchers(rep.event!);
      }
      assert.equal(store.board!.getThread(healthy.thread.id)?.thread.status, "claimed");

      // 5. /halt pauses lease expiry and extends leases on /resume; perpetual probe is silent on completed pass
      const clockBoard = new BoardEngine({
        config: { dbPath: ":memory:", backend: "sqlite", defaultLeaseSec: 60, humanActor: "alice" },
        nowFn: () => fakeNow,
      });
      await clockBoard.start();
      try {
        const t = clockBoard.createThread({
          channel: "tasks",
          title: "In-flight task during halt",
          kind: "task",
          author: "alice",
          labels: { verify_url: "https://docs.example.test/ok" },
        });
        const cl = clockBoard.claimTask({ threadId: t.thread.id, actor: "worker-1", leaseSec: 60 });
        assert.equal(cl.ok, true);

        clockBoard.halt("alice", "Quick pause");
        fakeNow += 120_000; // 2m passes while halted (> 60s lease)
        assert.equal(clockBoard.expireStaleLeases(fakeNow), 0, "Leases must not expire while halted");
        assert.equal(clockBoard.getThread(t.thread.id)?.thread.status, "claimed");

        clockBoard.resume("alice");
        assert.equal(clockBoard.expireStaleLeases(fakeNow + 10_000), 0, "Lease extended by halt duration");
        assert.equal(clockBoard.getThread(t.thread.id)?.thread.status, "claimed");

        // request_verification rejects non-claimed tasks
        const badReq = clockBoard.settleTask(t.thread.id, {
          action: "complete",
          actor: "alice",
        });
        assert.equal(badReq.ok, true);
        const verOnCompleted = clockBoard.settleTask(t.thread.id, {
          action: "request_verification",
          actor: "worker-1",
          summary: ":::result\n- [x] ok\n:::",
        });
        assert.equal(verOnCompleted.ok, false);
        assert.equal(verOnCompleted.reason, "invalid_status");

        // Perpetual probe on completed thread is silent on 200 (no spam messages!) and reopens once on 500
        const msgCountBefore = clockBoard.getThread(t.thread.id)!.messages.length;
        const okProbe = await clockBoard.runDeterministicVerify(t.thread.id, {
          fetchFn: (async () => new Response("ok", { status: 200 })) as typeof fetch,
        });
        assert.equal(okProbe.ok, true);
        assert.equal(okProbe.verified, true);
        assert.equal(clockBoard.getThread(t.thread.id)!.messages.length, msgCountBefore);

        const driftProbe = await clockBoard.runDeterministicVerify(t.thread.id, {
          fetchFn: (async () => new Response("down", { status: 503 })) as typeof fetch,
        });
        assert.equal(driftProbe.verified, false);
        assert.equal(driftProbe.status, "ready");
      } finally {
        clockBoard.stop();
      }
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("Board Hub v2: wakes immediately via /v1/board/stream, refreshes owners on owners.updated, and falls back on close", async () => {
    const base = makeInMemoryXorTransport();
    const streamRef: { opts: XorBoardStreamOptions | null } = { opts: null };
    let streamClosedCount = 0;
    let streamOpen = false;
    let remoteOwners: Record<string, string> = { billing: "devin-billing-gm" };

    const transport: XorSqlTransport = {
      ...base.transport,
      async boardReadOp(_project, _db, op) {
        if (op === "board_owners_list") {
          return { ok: true, data: { owners: { ...remoteOwners } } };
        }
        return { ok: false, code: "unknown_action", error: `Unknown op ${op}` };
      },
      async boardOp(_project, _db, op, params) {
        if (op === "board_owners_set") {
          const next = params["owners"]
            ? { ...(params["owners"] as Record<string, string>) }
            : { ...remoteOwners };
          if (params["set"] && typeof params["set"] === "object") {
            for (const [k, v] of Object.entries(params["set"] as Record<string, string>)) {
              if (v) next[k] = v;
              else delete next[k];
            }
          }
          if (Array.isArray(params["unset"])) {
            for (const k of params["unset"] as string[]) delete next[k];
          }
          remoteOwners = next;
          return { ok: true, data: { owners: { ...remoteOwners } } };
        }
        return { ok: false, code: "unknown_action", error: `Unknown op ${op}` };
      },
      openBoardStream(opts) {
        streamRef.opts = opts;
        streamOpen = true;
        return {
          close() {
            streamOpen = false;
            streamClosedCount += 1;
          },
          isOpen() {
            return streamOpen;
          },
        };
      },
    };

    const board = new BoardEngine({
      config: { dbPath: ":memory:", backend: "xor", humanActor: "alice", syncIntervalMs: 60_000 },
      xorTransport: transport,
    });
    await board.start();
    try {
      assert.equal(board.getSyncStatus().backendActive, "xor");
      assert.ok(streamRef.opts, "openBoardStream should be called once XOR backend initializes");
      assert.deepEqual(board.getOwners(), { billing: "devin-billing-gm" });

      // Simulate stream hello -> xorStreamConnected flips true
      streamRef.opts.onHello?.({ cursor: 0, project: "board", database: "default" });
      assert.equal(board.getSyncStatus().xorStreamConnected, true);
      assert.equal(board.getSnapshot().xorStreamConnected, true);

      // Insert a remote thread + message + event directly into XOR remote DB (simulating another cloud agent)
      const now = Date.now();
      base.remoteDb
        .prepare(
          `INSERT INTO board_threads (id, channel, title, kind, status, author, assignee, claimed_by, lease_until_ms, priority, labels_json, depends_on_json, external_ref, result_summary, created_at, updated_at)
           VALUES ('thr_remote_ws_1', 'tasks', 'Remote stream task', 'task', 'ready', 'cloud-agent', 'devin-billing-gm', '', NULL, 20, '{"product":"billing"}', '[]', '', '', ?, ?)`,
        )
        .run(now, now);
      base.remoteDb
        .prepare(
          `INSERT INTO board_messages (id, thread_id, author, body, data_json, no_sync, created_at)
           VALUES ('msg_remote_ws_0001', 'thr_remote_ws_1', 'cloud-agent', 'Created over XOR', '{}', 0, ?)`,
        )
        .run(now);
      const evInfo = base.remoteDb
        .prepare(
          `INSERT INTO board_events (type, channel, thread_id, message_id, actor, payload_json, created_at)
           VALUES ('task.created', 'tasks', 'thr_remote_ws_1', 'msg_remote_ws_0001', 'cloud-agent', '{}', ?)`,
        )
        .run(now);
      const remoteCursor = Number(evInfo.lastInsertRowid);

      // Emit stream event -> triggers coalesced pull without waiting for HTTP poll timer
      streamRef.opts.onEvent?.({
        cursor: remoteCursor,
        event_type: "task.created",
        channel: "tasks",
        thread_id: "thr_remote_ws_1",
        message_id: "msg_remote_ws_0001",
        actor: "cloud-agent",
        created_at: now,
      });

      // Wait briefly for 80ms debounce + async pull
      for (let i = 0; i < 20; i++) {
        if (board.getThread("thr_remote_ws_1")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const pulled = board.getThread("thr_remote_ws_1");
      assert.ok(pulled, "Thread should be pulled immediately after stream event");
      assert.equal(pulled.thread.product, "billing");

      // Emit owners.updated -> refreshes Owner Map from XOR
      remoteOwners = { billing: "devin-billing-gm", web: "t3-web-app" };
      streamRef.opts.onEvent?.({
        cursor: remoteCursor + 1,
        event_type: "owners.updated",
        channel: "general",
        actor: "alice",
      });
      for (let i = 0; i < 20; i++) {
        if (board.getOwners()["web"] === "t3-web-app") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(board.getOwners(), { billing: "devin-billing-gm", web: "t3-web-app" });

      // Simulate stream disconnect -> xorStreamConnected drops to false cleanly
      streamRef.opts.onClose?.({ code: 1006, reason: "network drop" });
      assert.equal(board.getSyncStatus().xorStreamConnected, false);

      // Verify clean stop() tears down stream without errors
      assert.equal(streamClosedCount, 0);
    } finally {
      board.stop();
      base.remoteDb.close();
    }
  });

  it("Board Hub v2: supports first-class product field, Owner Map auto-routing, query parser, and MCP tools", async () => {
    const parsed = parseBoardFilterQuery("product:billing|payments #tasks status:ready invoice");
    assert.equal(parsed.channel, "tasks");
    assert.equal(parsed.status, "ready");
    assert.equal(parsed.labels?.["product"], "billing|payments");
    assert.equal(parsed.q, "invoice");

    const cfg: BridgeConfig = {
      machineName: "hub-box",
      role: "hub",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-product-owners.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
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
    };
    const store = new BridgeStore(cfg, []);
    await store.start();
    const mcp = new BridgeMcpServer(store);
    try {
      // Read-only MCP caller cannot mutate owners
      const denied = await mcp.callTool("board_owners_set", { set: { billing: "devin-billing" } }, { readOnlyOnly: true });
      assert.equal(denied.ok, false);

      // Set Owner Map via MCP
      const setRes = await mcp.callTool("board_owners_set", {
        set: { billing: "devin-billing", search: "codex-search" },
        actor: "alice",
      });
      assert.equal(setRes.ok, true);
      assert.deepEqual((setRes.data as { owners: Record<string, string> }).owners, {
        billing: "devin-billing",
        search: "codex-search",
      });

      const listRes = await mcp.callTool("board_owners_list", {});
      assert.equal(listRes.ok, true);
      assert.deepEqual((listRes.data as { owners: Record<string, string> }).owners, {
        billing: "devin-billing",
        search: "codex-search",
      });

      // Posting an unassigned task with product auto-routes to Owner Map owner
      const tBilling = store.board!.createThread({
        channel: "tasks",
        title: "Fix invoice tax rounding",
        kind: "task",
        author: "alice",
        product: "billing",
      });
      assert.equal(tBilling.thread.product, "billing");
      assert.equal(tBilling.thread.labels["product"], "billing");
      assert.equal(tBilling.thread.assignee, "devin-billing");

      // Posting an unassigned task with an unmapped product stays unassigned & claimable by product filter
      const tDocs = store.board!.createThread({
        channel: "tasks",
        title: "Update API quickstart",
        kind: "task",
        author: "alice",
        product: "docs",
      });
      assert.equal(tDocs.thread.product, "docs");
      assert.equal(tDocs.thread.assignee, "");

      // Filter searchThreads by product & products
      const byBilling = store.board!.searchThreads({ product: "billing" });
      assert.equal(byBilling.total, 1);
      assert.equal(byBilling.threads[0]!.id, tBilling.thread.id);

      const byMulti = store.board!.searchThreads({ products: ["billing", "docs"] });
      assert.equal(byMulti.total, 2);

      // Filter getInbox by product
      const inboxDocs = store.board!.getInbox({ actor: "worker-docs", product: "docs" });
      assert.equal(inboxDocs.counts.ready, 1);
      assert.equal(inboxDocs.ready[0]!.product, "docs");
      assert.equal(inboxDocs.ready[0]!.id, tDocs.thread.id);

      // Claim by product filter
      const claimRes = store.board!.claimTask({ actor: "worker-docs", product: "docs" });
      assert.equal(claimRes.ok, true);
      assert.equal(claimRes.thread?.id, tDocs.thread.id);
      assert.equal(claimRes.thread?.product, "docs");

      // Unset owner via MCP
      const unsetRes = await mcp.callTool("board_owners_set", { unset: ["search"], actor: "alice" });
      assert.equal(unsetRes.ok, true);
      assert.deepEqual((unsetRes.data as { owners: Record<string, string> }).owners, {
        billing: "devin-billing",
      });
    } finally {
      mcp.stop();
      store.stop();
    }
  });

  it("Capy coordination: extracts capy_thread refs, redacts capy_ tokens, and delivers Board replies to linked Capy threads", async () => {
    const refs = extractSessionRefs({
      externalRef: "https://capy.ai/threads/jam_01CAPYREF",
      labels: { capy_thread: "jam_01CAPYLABEL" },
      body: "See capy://captains/cap_01CAPTAIN for follow-up",
    });
    assert.ok(refs.includes("jam_01CAPYREF"));
    assert.ok(refs.includes("jam_01CAPYLABEL"));
    assert.ok(refs.includes("cap_01CAPTAIN"));
    assert.equal(redactSecrets("token=capy_secret_abcdef123456"), "token=[REDACTED]");

    const delivered: Array<{ actionId: string; args: Record<string, unknown> }> = [];
    const mockCapyPlugin = {
      id: "agents-capy",
      name: "Capy Mock",
      version: "0.1.0",
      kind: "agent-source" as const,
      scope: "account" as const,
      actions: {
        send: {
          id: "send",
          description: "mock send",
          mutating: true,
          async run(_ctx: unknown, args: Record<string, unknown>) {
            delivered.push({ actionId: "send", args });
            return { ok: true, message: "delivered" };
          },
        },
        start: {
          id: "start",
          description: "mock start",
          mutating: true,
          async run(_ctx: unknown, args: Record<string, unknown>) {
            delivered.push({ actionId: "start", args });
            return { ok: true, message: "started", data: { threadId: "jam_01SPAWNED" } };
          },
        },
      },
    };

    const cfg: BridgeConfig = {
      machineName: "hub-box",
      role: "hub",
      port: 0,
      bindHost: "127.0.0.1",
      socketPath: "/tmp/tui-bridge-test-capy-board.sock",
      hubUrl: "",
      authToken: "",
      mcp: { enabled: true, allowActions: ["*"] },
      plugins: { disabled: [], userDirs: [], config: {} },
      ui: { tabs: [], placement: {}, themes: {} },
      board: {
        enabled: true,
        backend: "sqlite",
        dbPath: ":memory:",
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "alice",
        watchers: [
          {
            name: "capy-billing",
            events: ["task.created"],
            channels: ["tasks"],
            assignee: "capy-billing",
            targetKind: "capy",
            target: "spawn:billing-api",
          },
        ],
      },
    };
    const store = new BridgeStore(cfg, [
      { manifest: mockCapyPlugin, source: "builtin", enabled: true } as any,
    ]);
    await store.start();
    try {
      // 1. Watcher spawns Capy thread and stamps capy_thread label on Board task
      const postRes = await store.runAction("board", "post", {
        channel: "tasks",
        kind: "task",
        title: "Investigate billing webhook timeout",
        body: "Please inspect retries and open a PR",
        actor: "alice",
        assignee: "capy-billing",
      });
      assert.equal(postRes.ok, true);
      const boardThreadId = (postRes.data as { thread: { id: string } }).thread.id;
      for (let i = 0; i < 20; i++) {
        if (delivered.some((d) => d.actionId === "start")) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(delivered[0]?.actionId, "start");
      assert.equal(delivered[0]?.args["project"], "billing-api");
      assert.equal(store.board!.getThread(boardThreadId)?.thread.labels["capy_thread"], "jam_01SPAWNED");

      // 2. Human reply on Board auto-delivers to the linked Capy thread via steer
      const repRes = await store.runAction("board", "reply", {
        threadId: boardThreadId,
        actor: "alice",
        body: "Also add an integration test for 429 backoff.",
      });
      assert.equal(repRes.ok, true);
      for (let i = 0; i < 20; i++) {
        if (delivered.some((d) => d.actionId === "send")) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const sendCall = delivered.find((d) => d.actionId === "send");
      assert.ok(sendCall, "Board reply should auto-deliver to linked Capy thread");
      assert.equal(sendCall.args["threadId"], "jam_01SPAWNED");
      assert.equal(sendCall.args["delivery"], "steer");
    } finally {
      store.stop();
    }
  });
});
