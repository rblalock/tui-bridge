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
  { id: "m1", hostname: "hub-1", os: "linux", arch: "x64", role: "hub", online: true, lastSeenMs: 1, agentCount: 0, attentionCount: 0, tailscaleIp: "" },
  { id: "m2", hostname: "workstation-b", os: "darwin", arch: "arm64", role: "spoke", online: true, lastSeenMs: 1, agentCount: 0, attentionCount: 0, tailscaleIp: "" },
  { id: "m3", hostname: "worker-c", os: "darwin", arch: "arm64", role: "spoke", online: true, lastSeenMs: 1, agentCount: 0, attentionCount: 0, tailscaleIp: "" },
];

describe("computeFlowsLayout pure agent-tree multi-scale behavior", () => {
  it("renders small setups (4 flows) directly under Hub with no intermediate machine tier", () => {
    const agents = [
      makeAgent(1, { host: "hub-1", status: "working" }),
      makeAgent(2, { host: "hub-1", status: "review" }),
      makeAgent(3, { host: "workstation-b", status: "review" }),
      makeAgent(4, { host: "cloud", kind: "devin", status: "review" }),
    ];
    const layout = computeFlowsLayout({
      leadAgents: agents,
      machines: MACHINES,
      hubHost: "hub-1",
      groupBy: "flat",
      scopeOverride: null,
      agentNeedsAction: (a) => a.status === "blocked",
      threadBySessionId: new Map(),
      childMap: new Map(),
      expandedGroups: {},
      expandedSubAgents: {},
      showAllGroups: false,
    });

    assert.equal(layout.effectiveScope, "all");
    assert.equal(layout.directSessionsMode, true);
    assert.equal(layout.autoGroupedByProject, false);
    assert.equal(layout.groups.length, 1);
    assert.equal(layout.groups[0]!.directFromHub, true);
    assert.equal(layout.groups[0]!.sessions.length, 4);
    assert.equal(layout.orderedVisibleAgents[0]!.status, "working");
  });

  it("auto-groups into project vertical spine columns and folds overflow cleanly at 25 sessions", () => {
    const agents: AgentItem[] = [];
    for (let i = 0; i < 15; i++) {
      agents.push(
        makeAgent(i, {
          host: i % 2 === 0 ? "hub-1" : "workstation-b",
          workspace: i < 10 ? "repo-a" : "repo-b",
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
      groupBy: "flat",
      scopeOverride: "all",
      agentNeedsAction: (a) => a.status === "blocked",
      threadBySessionId: new Map(),
      childMap: new Map(),
      expandedGroups: {},
      expandedSubAgents: {},
      showAllGroups: false,
    });

    assert.equal(layout.directSessionsMode, false);
    assert.equal(layout.autoGroupedByProject, true);
    assert.equal(layout.groups.length, 3);
    assert.equal(layout.groups[0]!.label, "repo-a");
    assert.equal(layout.groups[0]!.layoutMode, "vertical");
    assert.equal(layout.groups[0]!.sessions[0]!.agent.status, "blocked");
    assert.ok(layout.groups[0]!.overflow !== null);
    assert.ok(layout.canvasW <= 1100, `Expected compact width for 3 vertical project columns, got ${layout.canvasW}`);
  });

  it("handles 1,000 concurrent sessions with bounded project columns, bounded cards, and zero lost Needs-You items", () => {
    const hosts = ["hub-1", "workstation-b", "worker-c", "cloud"];
    const projects = Array.from({ length: 14 }, (_, idx) => `project-${idx + 1}`);
    const agents: AgentItem[] = [];
    for (let i = 0; i < 1000; i++) {
      const status = i < 4 ? "blocked" : i < 200 ? "working" : "review";
      agents.push(
        makeAgent(i, {
          id: `t3:${hosts[i % hosts.length]}:${i}`,
          host: hosts[i % hosts.length]!,
          workspace: projects[i % projects.length]!,
          status,
        }),
      );
    }

    const layout = computeFlowsLayout({
      leadAgents: agents,
      machines: MACHINES,
      hubHost: "hub-1",
      groupBy: "flat",
      scopeOverride: null,
      agentNeedsAction: (a) => a.status === "blocked",
      threadBySessionId: new Map<string, BoardThread>(),
      childMap: new Map(),
      expandedGroups: {},
      expandedSubAgents: {},
      showAllGroups: false,
    });

    assert.equal(layout.effectiveScope, "active");
    assert.equal(layout.autoScopedToActive, true);
    assert.equal(layout.groups.length, 6);
    assert.ok(layout.collapsedGroupsSummary !== null);
    assert.equal(layout.collapsedGroupsSummary!.hiddenGroupCount, 8);
    assert.ok(layout.canvasW <= 2400, `Expected bounded canvasW at 1,000 sessions, got ${layout.canvasW}`);
    assert.ok(layout.orderedVisibleAgents.length <= 36);
    const surfacedBlocked = layout.orderedVisibleAgents.filter((a) => a.status === "blocked");
    assert.equal(surfacedBlocked.length, 4);
  });
});
