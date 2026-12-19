import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AgentItem, BoardThread, MachineInfo } from "@tui-bridge/sdk/browser";
import { computeFlowsLayout } from "../src/lib/flowsLayout.ts";

function makeAgent(i: number, overrides: Partial<AgentItem> = {}): AgentItem {
  return {
    id: `t3:host-${i % 3}:sess-${i}`,
    name: `Session ${i}`,
    kind: "t3",
    kindLabel: "T3 Code",
    workspace: `proj-${i % 4}`,
    host: "hub-1",
    status: "review",
    statusLabel: "READY",
    activity: "Turn complete",
    latest: "",
    sinceMs: 1_700_000_000_000 + i * 1000,
    ...overrides,
  };
}

const MACHINES: MachineInfo[] = [
  { id: "m1", hostname: "hub-1", role: "hub", online: true, lastSeenMs: 1, agentCount: 0, platform: "linux", tailscaleIp: "" },
  { id: "m2", hostname: "workstation-b", role: "spoke", online: true, lastSeenMs: 1, agentCount: 0, platform: "darwin", tailscaleIp: "" },
  { id: "m3", hostname: "worker-c", role: "spoke", online: true, lastSeenMs: 1, agentCount: 0, platform: "darwin", tailscaleIp: "" },
];

describe("computeFlowsLayout multi-scale behavior", () => {
  it("renders small setups (4 sessions) in clean horizontal fan-out with all sessions visible", () => {
    const agents = [
      makeAgent(1, { host: "hub-1", status: "working" }),
      makeAgent(2, { host: "hub-1", status: "review" }),
      makeAgent(3, { host: "hub-1", status: "review" }),
      makeAgent(4, { host: "cloud", kind: "devin", status: "review" }),
    ];
    const layout = computeFlowsLayout({
      leadAgents: agents,
      machines: MACHINES,
      hubHost: "hub-1",
      groupBy: "machine",
      scopeOverride: null,
      agentNeedsAction: (a) => a.status === "blocked",
      threadBySessionId: new Map(),
      childMap: new Map(),
      expandedGroups: {},
      expandedSubAgents: {},
      showAllGroups: false,
    });

    assert.equal(layout.effectiveScope, "all");
    assert.equal(layout.autoScopedToActive, false);
    assert.equal(layout.groups.length, 2);
    assert.equal(layout.groups[0]!.label, "hub-1");
    assert.equal(layout.groups[0]!.layoutMode, "horizontal");
    assert.equal(layout.groups[0]!.sessions.length, 3);
    assert.equal(layout.groups[0]!.overflow, null);
    assert.equal(layout.groups[1]!.label, "cloud");
    assert.equal(layout.groups[1]!.layoutMode, "horizontal");
    assert.equal(layout.groups[1]!.sessions.length, 1);
  });

  it("switches to vertical spine columns and folds overflow cleanly at 25 sessions", () => {
    const agents: AgentItem[] = [];
    for (let i = 0; i < 15; i++) {
      agents.push(
        makeAgent(i, {
          host: "hub-1",
          workspace: i % 2 === 0 ? "repo-a" : "repo-b",
          status: i === 0 ? "blocked" : i < 8 ? "working" : "review",
        }),
      );
    }
    for (let i = 15; i < 25; i++) {
      agents.push(
        makeAgent(i, {
          host: "workstation-b",
          workspace: "repo-c",
          status: i < 18 ? "working" : "review",
        }),
      );
    }

    const layout = computeFlowsLayout({
      leadAgents: agents,
      machines: MACHINES,
      hubHost: "hub-1",
      groupBy: "machine",
      scopeOverride: "all",
      agentNeedsAction: (a) => a.status === "blocked",
      threadBySessionId: new Map(),
      childMap: new Map(),
      expandedGroups: {},
      expandedSubAgents: {},
      showAllGroups: false,
    });

    assert.equal(layout.groups.length, 2);
    assert.equal(layout.groups[0]!.layoutMode, "vertical");
    assert.equal(layout.groups[1]!.layoutMode, "vertical");
    // Needs-you session must be pinned at index 0
    assert.equal(layout.groups[0]!.sessions[0]!.agent.status, "blocked");
    // Overflow folds remaining sessions cleanly and bounds canvas width
    assert.ok(layout.groups[0]!.overflow !== null);
    assert.equal(layout.groups[0]!.overflow!.totalHidden, 15 - layout.groups[0]!.sessions.length);
    assert.ok(layout.canvasW <= 800, `Expected compact width for 2 vertical columns, got ${layout.canvasW}`);
  });

  it("handles 1,000 concurrent sessions with bounded DOM cards, bounded width, and zero lost Needs-You items", () => {
    const hosts = ["hub-1", "workstation-b", "worker-c", "cloud"];
    const projects = Array.from({ length: 14 }, (_, idx) => `project-${idx + 1}`);
    const agents: AgentItem[] = [];
    for (let i = 0; i < 1000; i++) {
      const status =
        i < 4
          ? "blocked"
          : i < 200
            ? "working"
            : "review";
      agents.push(
        makeAgent(i, {
          id: `t3:${hosts[i % hosts.length]}:${i}`,
          host: hosts[i % hosts.length]!,
          workspace: projects[i % projects.length]!,
          status,
        }),
      );
    }

    // By Machine (auto-scopes to Active at >8 sessions)
    const byMachine = computeFlowsLayout({
      leadAgents: agents,
      machines: MACHINES,
      hubHost: "hub-1",
      groupBy: "machine",
      scopeOverride: null,
      agentNeedsAction: (a) => a.status === "blocked",
      threadBySessionId: new Map(),
      childMap: new Map(),
      expandedGroups: {},
      expandedSubAgents: {},
      showAllGroups: false,
    });

    assert.equal(byMachine.effectiveScope, "active");
    assert.equal(byMachine.autoScopedToActive, true);
    assert.equal(byMachine.groups.length, 4);
    assert.ok(byMachine.canvasW <= 1400, `Expected bounded canvasW at 1,000 sessions, got ${byMachine.canvasW}`);
    assert.ok(byMachine.orderedVisibleAgents.length <= 24, `Expected <=24 rendered cards, got ${byMachine.orderedVisibleAgents.length}`);
    // Every single one of the 4 blocked ("Needs you") sessions must be surfaced immediately
    const surfacedBlocked = byMachine.orderedVisibleAgents.filter((a) => a.status === "blocked");
    assert.equal(surfacedBlocked.length, 4);

    // By Project (14 projects -> caps top 6 + 1 collapsed summary card)
    const byProject = computeFlowsLayout({
      leadAgents: agents,
      machines: MACHINES,
      hubHost: "hub-1",
      groupBy: "project",
      scopeOverride: "all",
      agentNeedsAction: (a) => a.status === "blocked",
      threadBySessionId: new Map<string, BoardThread>(),
      childMap: new Map(),
      expandedGroups: {},
      expandedSubAgents: {},
      showAllGroups: false,
    });

    assert.equal(byProject.groups.length, 6);
    assert.ok(byProject.collapsedGroupsSummary !== null);
    assert.equal(byProject.collapsedGroupsSummary!.hiddenGroupCount, 8);
    assert.ok(byProject.canvasW <= 2400, `Expected bounded project canvasW, got ${byProject.canvasW}`);
  });
});
