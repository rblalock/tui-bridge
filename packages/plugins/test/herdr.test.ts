import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildWindowMetaByTerminal,
  isAgentTerminal,
  mapHerdrStatus,
  type HerdrAppSpace,
} from "../src/agents/herdr.ts";

describe("@tui-bridge/plugins Herdr Core & App integration", () => {
  it("maps Herdr OSC 7501 states accurately into normalized AgentStatus", () => {
    assert.deepEqual(mapHerdrStatus("blocked"), { status: "blocked", label: "BLOCKED" });
    assert.deepEqual(mapHerdrStatus("done"), { status: "review", label: "REVIEW READY" });
    assert.deepEqual(mapHerdrStatus("working"), { status: "working", label: "WORKING" });
    assert.deepEqual(mapHerdrStatus("idle"), { status: "idle", label: "READY" });
  });

  it("identifies live agent terminals and board-labeled terminals while skipping plain shells", () => {
    assert.equal(isAgentTerminal({ address: "t1", agent: "claude", state: "live" }), true);
    assert.equal(isAgentTerminal({ address: "t2", agent: "bash", state: "live", status: "working" }), true);
    assert.equal(
      isAgentTerminal({ address: "t3", agent: "zsh", state: "live", labels: { "board.thread": "th_123" } }),
      true,
    );
    assert.equal(isAgentTerminal({ address: "t4", agent: "zsh", state: "live" }), false);
    assert.equal(isAgentTerminal({ address: "t5", agent: "claude", state: "finished" }), false);
  });

  it("indexes herdr-app spaces, tabs, settled/pinned flags, and sub-agents by terminal address", () => {
    const spaces: HerdrAppSpace[] = [
      {
        id: "sp1",
        name: "acme-api",
        active: true,
        tabs: [
          {
            id: "tb1",
            name: "oauth-fix",
            active: true,
            settled: false,
            terminals: [
              {
                terminal: "t7",
                pane: "p1",
                pinned: true,
                sub_agents: [{ terminal: "t7b", status: "working", app: "claude", name: "Audit tests" }],
              },
            ],
          },
          {
            id: "tb2",
            name: "old-logs",
            active: false,
            settled: true,
            terminals: [{ terminal: "t8", pane: "p2" }],
          },
        ],
      },
    ];

    const meta = buildWindowMetaByTerminal(spaces);
    const t7 = meta.get("t7");
    assert.ok(t7);
    assert.equal(t7.spaceName, "acme-api");
    assert.equal(t7.tabName, "oauth-fix");
    assert.equal(t7.pinned, true);
    assert.equal(t7.settled, false);
    assert.equal(t7.subAgents.length, 1);
    assert.equal(t7.subAgents[0]?.terminal, "t7b");

    const t8 = meta.get("t8");
    assert.equal(t8?.settled, true);
  });
});
