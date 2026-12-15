import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { BoardConfig } from "@tui-bridge/sdk";
import {
  BoardEngine,
  ThymerBoardSync,
  extractThymerPropertyString,
  mapThymerStatusToSettleAction,
  resolveCorsOrigin,
} from "../src/index.ts";

interface MockRecord {
  guid: string;
  name: string;
  properties: Record<string, unknown>;
  markdownChunks: string[];
  trashed?: boolean;
}

async function startMockThymerMcp() {
  const records = new Map<string, MockRecord>();
  let nextRecNum = 1;
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const sessionId = "sess-test-123";

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const msg = JSON.parse(raw || "{}") as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };

      if (msg.method === "initialize") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Mcp-Session-Id": sessionId,
        });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-03-26", capabilities: {} },
          })}\n\n`,
        );
        return;
      }

      if (req.headers["mcp-session-id"] !== sessionId) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid session" } }));
        return;
      }

      const name = msg.params?.name || "";
      const args = msg.params?.arguments || {};
      calls.push({ name, args });

      let payload: unknown = {};
      if (name === "list_workspaces") {
        payload = {
          workspaces: [{ guid: "WS_TEST_1", name: "demo", is_focused: true, mcp_access: "readwrite" }],
          active_workspace_guid: "WS_TEST_1",
        };
      } else if (name === "list_collections") {
        payload = {
          workspace_guid: "WS_TEST_1",
          collections: [{ guid: "COL_BOARD_1", name: "Board", type: "collection" }],
        };
      } else if (name === "list_records") {
        payload = {
          collection_guid: "COL_BOARD_1",
          records: Array.from(records.values())
            .filter((r) => !r.trashed)
            .map((r) => ({
              guid: r.guid,
              name: r.name,
              properties: r.properties,
            })),
        };
      } else if (name === "create_record") {
        const guid = `REC_${nextRecNum++}`;
        const propsObj = (args["properties"] as Record<string, string>) || {};
        const wrapped: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(propsObj)) {
          wrapped[k] = ["text", v];
        }
        records.set(guid, {
          guid,
          name: String(args["title"] || ""),
          properties: wrapped,
          markdownChunks: [],
        });
        payload = { guid };
      } else if (name === "update_record") {
        const rec = records.get(String(args["record"] || ""));
        if (rec && typeof args["title"] === "string") rec.name = args["title"];
        payload = { ok: true };
      } else if (name === "update_record_property") {
        const rec = records.get(String(args["record"] || ""));
        if (rec) {
          rec.properties[String(args["property"] || "")] = ["text", String(args["value"] ?? "")];
        }
        payload = { ok: true };
      } else if (name === "insert_markdown") {
        const rec = records.get(String(args["record"] || ""));
        if (rec) rec.markdownChunks.push(String(args["markdown"] || ""));
        payload = { ok: true };
      } else if (name === "trash_record") {
        const rec = records.get(String(args["record"] || ""));
        if (rec) rec.trashed = true;
        payload = { ok: true };
      }

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
        })}\n\n`,
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    records,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("CORS origin matching", () => {
  it("allows Thymer and localhost origins by default and rejects untrusted origins", () => {
    assert.equal(resolveCorsOrigin("https://demo.thymer.com"), "https://demo.thymer.com");
    assert.equal(resolveCorsOrigin("https://thymer.com"), "https://thymer.com");
    assert.equal(resolveCorsOrigin("http://localhost:3000"), "http://localhost:3000");
    assert.equal(resolveCorsOrigin("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.equal(resolveCorsOrigin("https://evil.example.com"), null);
    assert.equal(resolveCorsOrigin(undefined), null);
  });

  it("supports custom corsOrigins allowlists", () => {
    assert.equal(
      resolveCorsOrigin("https://app.internal.test", ["https://*.internal.test"]),
      "https://app.internal.test",
    );
    assert.equal(
      resolveCorsOrigin("https://demo.thymer.com", ["https://*.internal.test"]),
      null,
    );
  });
});

describe("Thymer property & Kanban mapping helpers", () => {
  it("extracts strings from Thymer MCP property tuples, objects, and choice IDs", () => {
    const choiceMap = new Map([["cOPT_READY", "Ready"]]);
    assert.equal(extractThymerPropertyString(["text", "thr_abc123"]), "thr_abc123");
    assert.equal(extractThymerPropertyString(["choice", "cOPT_READY"], choiceMap), "Ready");
    assert.equal(extractThymerPropertyString(["choice", { label: "Ready" }]), "Ready");
    assert.equal(extractThymerPropertyString(["number", 3]), "3");
    assert.equal(extractThymerPropertyString("plain"), "plain");
    assert.equal(extractThymerPropertyString(null), "");
  });

  it("maps Kanban column drags to BoardEngine settle actions", () => {
    assert.equal(mapThymerStatusToSettleAction("ready", "completed"), "complete");
    assert.equal(mapThymerStatusToSettleAction("ready", "held"), "hold");
    assert.equal(mapThymerStatusToSettleAction("claimed", "ready"), "release");
    assert.equal(mapThymerStatusToSettleAction("held", "ready"), "reopen");
    assert.equal(mapThymerStatusToSettleAction("ready", "canceled"), "cancel");
    assert.equal(mapThymerStatusToSettleAction("ready", "ready"), null);
  });
});

describe("ThymerBoardSync two-way sync", () => {
  const dirs: string[] = [];
  const servers: Array<() => Promise<void>> = [];
  const engines: BoardEngine[] = [];

  afterEach(async () => {
    for (const eng of engines.splice(0)) eng.stop();
    for (const close of servers.splice(0)) await close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("creates records, appends only new messages, settles Kanban drags, and trashes deleted threads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-thymer-"));
    dirs.push(dir);
    const mock = await startMockThymerMcp();
    servers.push(mock.close);

    const boardCfg: BoardConfig = {
      enabled: true,
      backend: "sqlite",
      dbPath: join(dir, "board.sqlite"),
      xorProject: "board",
      xorDb: "default",
      syncIntervalMs: 60_000,
      defaultLeaseSec: 900,
      humanActor: "alice",
    };
    const board = new BoardEngine({ config: boardCfg });
    engines.push(board);
    await board.start();

    const created = board.createThread({
      channel: "tasks",
      kind: "task",
      title: "Ship Thymer integration",
      body: "Initial task body",
      author: "alice",
      assignee: "engineer-bot",
      priority: 1,
      labels: { project: "tui-bridge" },
    });

    const sync = new ThymerBoardSync(board, {
      enabled: true,
      mcpUrl: mock.url,
      collection: "Board",
      syncIntervalMs: 60_000,
      syncCompletedLimit: 20,
    });

    // 1. Initial sync creates the record + inserts markdown body
    const run1 = await sync.syncNow();
    assert.equal(run1.ok, true);
    assert.equal(run1.created, 1);
    assert.equal(mock.records.size, 1);
    const rec = Array.from(mock.records.values())[0]!;
    assert.equal(rec.name, "Ship Thymer integration");
    assert.equal(extractThymerPropertyString(rec.properties["Thread ID"]), created.thread.id);
    assert.equal(extractThymerPropertyString(rec.properties["Status"]), "Ready");
    assert.equal(rec.markdownChunks.length, 1);
    assert.match(rec.markdownChunks[0]!, /Initial task body/);

    // 2. Second sync with no changes is a clean no-op
    const run2 = await sync.syncNow();
    assert.equal(run2.ok, true);
    assert.equal(run2.created, 0);
    assert.equal(run2.updated, 0);
    assert.equal(run2.appendedMessages, 0);

    // 3. New Board reply appends ONLY the new message without clobbering existing body
    board.reply(created.thread.id, { author: "engineer-bot", body: "Working on it now" });
    const run3 = await sync.syncNow();
    assert.equal(run3.ok, true);
    assert.equal(run3.appendedMessages, 1);
    assert.equal(rec.markdownChunks.length, 2);
    assert.match(rec.markdownChunks[1]!, /Working on it now/);

    // 4. Reverse Kanban drag in Thymer (Status -> Completed) settles BoardEngine cleanly
    rec.properties["Status"] = ["choice", "Completed"];
    const run4 = await sync.syncNow();
    assert.equal(run4.ok, true);
    assert.equal(run4.settledFromThymer, 1);
    const afterDrag = board.getThread(created.thread.id);
    assert.equal(afterDrag?.thread.status, "completed");

    // 5. Deleting thread in BoardEngine trashes record in Thymer
    (board as unknown as { applyRemoteDeletes: (t: Set<string>, c: Set<string>) => number }).applyRemoteDeletes(
      new Set([created.thread.id]),
      new Set(),
    );
    const run5 = await sync.syncNow();
    assert.equal(run5.ok, true);
    assert.equal(run5.trashed, 1);
    assert.equal(rec.trashed, true);
  });

  it("handles unreachable Thymer MCP gracefully without throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-thymer-offline-"));
    dirs.push(dir);
    const board = new BoardEngine({
      config: {
        enabled: true,
        backend: "sqlite",
        dbPath: join(dir, "board.sqlite"),
        xorProject: "board",
        xorDb: "default",
        syncIntervalMs: 60_000,
        defaultLeaseSec: 900,
        humanActor: "alice",
      },
    });
    engines.push(board);
    await board.start();

    const sync = new ThymerBoardSync(board, {
      enabled: true,
      mcpUrl: "http://127.0.0.1:1/mcp",
      collection: "Board",
      syncIntervalMs: 60_000,
      syncCompletedLimit: 10,
    });
    const res = await sync.syncNow();
    assert.equal(res.ok, false);
    assert.ok(res.error);
    assert.equal(sync.getStatus().connected, false);
  });
});
