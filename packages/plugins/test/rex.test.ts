import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapProgramStatus } from "../src/agents/rex.ts";

describe("@tui-bridge/plugins Superlogical Rex OSC 7501 mapping", () => {
  it("maps blocked/permission, working/progress, and hierarchical child records into sub-agent graph", () => {
    const mapped = mapProgramStatus([
      {
        id: "agent",
        app: "claude",
        state: "blocked",
        kind: "permission",
        title: "Refactor auth middleware",
        msg: "Allow running pnpm test?",
        updated_at: "2026-12-06T12:00:00Z",
      },
      {
        id: "agent/test-runner",
        effective_app: "claude",
        state: "working",
        title: "Test Runner",
        progress: 65,
        updated_at: "2026-12-06T12:00:01Z",
      },
      {
        id: "agent/lint",
        effective_app: "claude",
        state: "done",
        title: "Linter",
        msg: "0 warnings",
        updated_at: "2026-12-06T12:00:02Z",
      },
    ]);

    assert.equal(mapped.status, "blocked");
    assert.equal(mapped.statusLabel, "APPROVAL");
    assert.equal(mapped.app, "claude");
    assert.equal(mapped.title, "Refactor auth middleware");
    assert.equal(mapped.latest, "Allow running pnpm test?");
    assert.equal(mapped.sinceMs, Date.parse("2026-12-06T12:00:00Z"));
    assert.equal(mapped.graph.length, 2);
    assert.equal(mapped.graph[0]?.label, "Test Runner");
    assert.equal(mapped.graph[0]?.status, "working");
    assert.equal(mapped.graph[0]?.detail, "65%");
    assert.equal(mapped.graph[1]?.label, "Linter");
    assert.equal(mapped.graph[1]?.status, "done");
  });
});
