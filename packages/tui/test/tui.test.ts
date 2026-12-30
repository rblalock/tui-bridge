import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { BridgeSnapshot, UiConfig } from "@tui-bridge/sdk";
import { createTestApp } from "tui";
import { createAgent } from "tui/agent";
import {
  buildCustomPalette,
  buildFleetOsc7501,
  createBridgeView,
  createInitialUiState,
  createRexStatusReporter,
  DaemonClient,
  formatOsc7501,
  layoutTierOf,
  paletteFromOmarchyToml,
  resolveTabs,
} from "../src/index.ts";

function makeSampleSnapshot(): BridgeSnapshot {
  const now = Date.now();
  return {
    generatedAt: now,
    localMachineId: "m1",
    localHostname: "dev-box",
    role: "hub",
    hubConnected: true,
    machines: [
      {
        id: "m1",
        hostname: "dev-box",
        os: "linux",
        arch: "x64",
        role: "hub",
        tailscaleIp: "100.64.0.1",
        online: true,
        lastSeenMs: now,
        cpuPct: 21,
        memPct: 32,
        agentCount: 2,
        attentionCount: 2,
      },
      {
        id: "m2",
        hostname: "laptop-dev",
        os: "darwin",
        arch: "arm64",
        role: "spoke",
        tailscaleIp: "100.64.0.10",
        online: true,
        lastSeenMs: now,
        cpuPct: 14,
        memPct: 48,
        batteryPct: 82,
        agentCount: 1,
        attentionCount: 0,
      },
    ],
    agents: [
      {
        id: "ag-1",
        name: "Portable Terminal Agent Command Center",
        kind: "t3",
        kindLabel: "T3 · gemini",
        workspace: "tui-bridge",
        host: "dev-box",
        status: "review",
        statusLabel: "REVIEW READY",
        activity: "Waiting for your response",
        latest: "All tests passing",
        sinceMs: now - 120_000,
        usageModel: "gemini-2.5",
        graph: [{ id: "s1", label: "Researcher", status: "done", detail: "audit" }],
        jump: { kind: "t3code", url: "t3code://app/env/ag-1", resumeCommand: "echo resume ag-1" },
      },
      {
        id: "ag-2",
        name: "Prepare PR #322 for merge",
        kind: "devin",
        kindLabel: "Devin",
        workspace: "acme-web",
        host: "laptop-dev",
        status: "working",
        statusLabel: "WORKING",
        activity: "Running checks",
        latest: "Checking vitest suite",
        sinceMs: now - 30_000,
      },
    ],
    recentAgents: [],
    bots: [
      {
        id: "b1",
        name: "Ops Assistant",
        host: "dev-box",
        color: "#FFA31C",
        streaming: false,
        attention: true,
        jumpUrl: "https://example.com/bots/b1",
      },
    ],
    workLanes: [
      {
        id: "calendar",
        pluginId: "work-calendar",
        title: "CALENDAR",
        subtitle: "SAT 5",
        priority: 10,
        items: [],
        emptyHint: "Clear today",
        collapsible: true,
      },
      {
        id: "todoist",
        pluginId: "work-todoist",
        title: "TODOIST",
        subtitle: "1 due",
        priority: 20,
        items: [
          {
            id: "t1",
            title: "Ship TUI Bridge v0.1",
            meta: "Today · Personal",
            completable: true,
            attention: true,
            actions: [
              { id: "complete", pluginId: "work-todoist", label: "Complete Task", args: { id: "t1" } },
              { id: "open", pluginId: "work-todoist", label: "Open in Todoist", args: { url: "https://app.todoist.com/app/task/t1" } },
            ],
          },
        ],
        emptyHint: "Nothing due",
      },
      {
        id: "github",
        pluginId: "work-github",
        title: "GITHUB",
        subtitle: "octocat",
        priority: 40,
        stats: {
          scope: "octocat",
          rows: [
            { label: "PRs opened", today: 2, week: 45, month: 21 },
            { label: "PRs merged", today: 4, week: 42, month: 20 },
            { label: "Commits", today: 3, week: 235, month: 191 },
          ],
          badges: [{ label: "open", value: "51" }],
        },
        items: [
          {
            id: "pr1",
            title: "fix lint and review findings",
            meta: "acme-web · CI failing",
            badge: "2M",
            tone: "danger",
            attention: true,
          },
        ],
        emptyHint: "No PRs",
      },
    ],
    usage: {
      generatedAt: now,
      scopeLabel: "dev-box",
      sources: [{ id: "t3", label: "T3", status: "ok" }],
      windows: {
        "24h": {
          key: "24h",
          totalTokens: 120_000_000,
          sessions: 5,
          estimatedCostUsd: 42.5,
          reportedCostUsd: 0,
          dailyTokens: [120_000_000],
          dailyLabels: ["2026-12-05"],
          providers: [{ id: "claude", label: "Claude", tokens: 120_000_000, sessions: 5, quotaUsedPct: 12, quotaLabel: "Weekly" }],
        },
        "7d": {
          key: "7d",
          totalTokens: 1_760_000_000,
          sessions: 33,
          estimatedCostUsd: 1009.26,
          reportedCostUsd: 1.09,
          dailyTokens: [100, 200, 300, 450, 320, 280, 110],
          dailyLabels: ["1", "2", "3", "4", "5", "6", "7"],
          providers: [
            { id: "claude", label: "Claude", tokens: 1_730_000_000, sessions: 25, estimatedCostUsd: 964.17, quotaUsedPct: 18, quotaLabel: "Weekly" },
            { id: "codex", label: "Codex", tokens: 35_450_000, sessions: 8, estimatedCostUsd: 45.08, quotaUsedPct: 23, quotaLabel: "Weekly" },
          ],
        },
        "30d": {
          key: "30d",
          totalTokens: 3_000_000_000,
          sessions: 90,
          estimatedCostUsd: 1800,
          reportedCostUsd: 4,
          dailyTokens: [100, 200, 300],
          dailyLabels: ["a", "b", "c"],
          providers: [],
        },
        "90d": {
          key: "90d",
          totalTokens: 5_000_000_000,
          sessions: 210,
          estimatedCostUsd: 3200,
          reportedCostUsd: 9,
          dailyTokens: [100, 200, 300],
          dailyLabels: ["a", "b", "c"],
          providers: [],
        },
      },
    },
    hostSections: [
      {
        id: "sys:dev-box",
        pluginId: "desk-system",
        host: "dev-box",
        title: "SYSTEM",
        subtitle: "LOAD 2.45 · UP 20h",
        priority: 10,
        meters: [
          { label: "CPU", valueText: "21%", fraction: 0.21, history: [10, 15, 25, 21] },
          { label: "MEM", valueText: "19 / 60 GB", fraction: 0.32, history: [30, 31, 32, 32] },
        ],
        rows: [{ id: "p1", primary: "node", right: "4.2% · 0.5%" }],
      },
      {
        id: "docker:dev-box",
        pluginId: "desk-docker",
        host: "dev-box",
        title: "DOCKER",
        subtitle: "1 running · 40 exited",
        priority: 30,
        rows: [{ id: "d1", primary: "app-postgres", secondary: "postgres:18", right: "RUN", tone: "success" }],
        hiddenRowCount: 40,
        hiddenRowLabel: "40 exited containers hidden",
      },
    ],
    customWidgets: [],
    attention: [
      {
        id: "attn-1",
        severity: "high",
        category: "agent",
        title: "REVIEW READY: Portable Terminal Agent Command Center",
        subtitle: "T3 · tui-bridge",
        host: "dev-box",
        pluginId: "agents-t3",
      },
    ],
    events: [
      {
        id: "ev-1",
        at: now - 5_000,
        host: "dev-box",
        severity: "high",
        kind: "agent.review",
        title: "Portable Terminal Agent Command Center is ready for review",
      },
    ],
    plugins: [
      {
        id: "agents-t3",
        name: "T3 Code Threads",
        description: "Reads local T3 threads",
        kind: "agent-source",
        scope: "machine",
        source: "builtin",
        enabled: true,
        detected: true,
        status: "ok",
        durationMs: 14,
        pollIntervalMs: 5000,
        actions: ["open"],
        mcpTools: [],
      },
    ],
  };
}

describe("@tui-bridge/tui responsive & agent-first primitives", () => {
  it("classifies terminal breakpoints accurately", () => {
    assert.equal(layoutTierOf({ x: 0, y: 0, columns: 60, rows: 18 }), "compact");
    assert.equal(layoutTierOf({ x: 0, y: 0, columns: 100, rows: 30 }), "standard");
    assert.equal(layoutTierOf({ x: 0, y: 0, columns: 160, rows: 40 }), "wide");
    assert.equal(layoutTierOf({ x: 0, y: 0, columns: 240, rows: 28 }), "ultrawide");
  });

  it("renders all 4 tabs cleanly across compact, standard, wide, and ultrawide sizes", () => {
    const snap = makeSampleSnapshot();
    const sizes: Array<[number, number]> = [
      [60, 18],
      [100, 30],
      [160, 40],
      [240, 28],
    ];

    for (const [columns, rows] of sizes) {
      const state = createInitialUiState("obsidian");
      const { view, keys } = createBridgeView(() => snap, state);
      const app = createTestApp({ columns, rows, view, keys });

      const tabKeys: Array<[string, string]> = [
        ["1", "cmd"],
        ["2", "work"],
        ["3", "desk"],
        ["4", "plugins"],
      ];
      for (const [k, tab] of tabKeys) {
        app.press(k);
        app.settle();
        assert.equal(state.tab, tab);
        const screen = app.screen();
        assert.equal(screen.length, rows);
        const joined = screen.join("\n");
        if (tab === "work") {
          assert.match(joined, /CALENDAR.*Clear today/);
          assert.match(joined, /TODOIST|USAGE|GITHUB/);
        }
      }
    }
  });

  it("handles real mouse clicks on tabs, agent cards, Todoist checkbox vs title, and usage chips", () => {
    const snap = makeSampleSnapshot();
    const state = createInitialUiState("obsidian");
    const fired: string[] = [];
    const { view, keys } = createBridgeView(() => snap, state, {
      onAction: (act) => {
        fired.push(`${act.pluginId}:${act.id}`);
        return { ok: true, message: "ok" };
      },
    });
    const app = createTestApp({ columns: 144, rows: 30, view, keys, mouse: true });

    // 1. Click first AgentGrid card on CMD -> opens Agent Inspector
    app.click(10, 6);
    app.settle();
    assert.equal(state.inspectorAgent?.id, "ag-1");

    // 2. Click outside inspector to close it
    app.click(0, 0);
    app.settle();
    assert.equal(state.inspectorAgent, null);

    // 3. Click WORK tab in header (" CMD (2) " is cols 1..9, " WORK " is cols 10..15)
    app.click(11, 0);
    app.settle();
    assert.equal(state.tab, "work");

    // 4. Click Todoist checkbox `[ ]` (row 7, col 2) -> completes; click title (row 7, col 10) -> opens!
    app.click(2, 7);
    app.settle();
    assert.equal(fired[0], "work-todoist:complete");

    app.click(10, 7);
    app.settle();
    assert.equal(fired[1], "work-todoist:open");

    // 5. Click Usage `24H` chip on WORK -> switches usage window to 24h
    const usageRow = app.screen()[5] ?? "";
    const chip24Col = usageRow.indexOf("24H");
    assert.ok(chip24Col > 0, "24H chip should be rendered on WORK screen");
    app.click(chip24Col, 5);
    app.settle();
    assert.equal(state.usageWindow, "24h");

    // 6. Click DESK tab and back to CMD, then click GRAPH pill
    const headerRow = app.screen()[0] ?? "";
    const deskCol = headerRow.indexOf("DESK");
    assert.ok(deskCol > 0);
    app.click(deskCol, 0);
    app.settle();
    assert.equal(state.tab, "desk");

    const cmdCol = headerRow.indexOf("CMD");
    app.click(cmdCol, 0);
    app.settle();
    assert.equal(state.tab, "cmd");

    const modeRow = app.screen()[2] ?? "";
    const splitCol = modeRow.indexOf("SPLIT");
    assert.ok(splitCol > 0, "SPLIT pill should be visible on CMD subbar");
    app.click(splitCol, 2);
    app.settle();
    assert.equal(state.cmdMode, "split");
    assert.match(app.screen().join("\n"), /LATEST/);

    // Cycle SPLIT -> CARDS -> BOARD with `v`
    app.press("v");
    app.settle();
    assert.equal(state.cmdMode, "cards");
    app.press("v");
    app.settle();
    assert.equal(state.cmdMode, "lanes");
    assert.match(app.screen().join("\n"), /NEEDS YOU/);

    const graphCol = modeRow.indexOf("GRAPH");
    assert.ok(graphCol > 0);
    app.click(graphCol, 2);
    app.settle();
    assert.equal(state.cmdMode, "graph");
    const graphScreen = app.screen().join("\n");
    assert.match(graphScreen, /╭/);
    assert.match(graphScreen, /►/);

    // 7. Press `/` to open Search, type "daylight", press Enter -> selects Daylight theme and closes palette!
    app.press("/");
    app.settle();
    assert.equal(state.paletteOpen, true);
    for (const ch of "daylight") {
      app.press(ch);
    }
    app.settle();
    assert.equal(state.paletteQuery, "daylight");
    assert.match(app.screen().join("\n"), /daylight█/);
    app.press("enter");
    app.settle();
    assert.equal(state.paletteOpen, false);
    assert.equal(state.theme, "daylight");
  });

  it("lets an AI agent inspect and drive every human interaction structurally via tui/agent", () => {
    const snap = makeSampleSnapshot();
    snap.agents[0]!.actions = [
      { id: "open", pluginId: "agents-t3", label: "Open", mutating: true },
      { id: "send", pluginId: "agents-herdr", label: "Reply", args: { target: "t1" }, mutating: true },
    ];
    const state = createInitialUiState("obsidian");
    let refreshed = false;
    const sentReplies: string[] = [];
    const { view, keys } = createBridgeView(() => snap, state, {
      onRefresh: () => {
        refreshed = true;
      },
      onAction: (act) => {
        if (act.id === "send") sentReplies.push(String(act.args?.["text"] || ""));
        return { ok: true, message: "sent" };
      },
    });
    const app = createTestApp({ columns: 140, rows: 34, view, keys });
    const agent = createAgent(app);

    const initial = agent.snapshot();
    const ctrl = initial.components.find((c) => c.ref === "bridge-controller");
    assert.ok(ctrl, "bridge-controller primitive should be exposed to tui/agent");
    assert.equal(ctrl.state["tab"], "cmd");
    assert.equal(ctrl.state["machinesOnline"], 2);

    const res1 = agent.act({
      steps: [{ ref: "agent-grid", action: "inspect", args: ["ag-1"] }],
    });
    assert.equal(res1.ok, true, res1.error);
    assert.equal(state.inspectorAgent?.id, "ag-1");

    const inspector = res1.snapshot.components.find((c) => c.ref === "agent-inspector");
    assert.ok(inspector, "agent-inspector primitive should be exposed when open");
    assert.equal(inspector.state["workspace"], "tui-bridge");
    assert.equal(inspector.state["canReply"], true);
    assert.ok(inspector.actions.includes("copy"));
    assert.ok(inspector.actions.includes("reply"));

    const resReply = agent.act({
      steps: [{ ref: "agent-inspector", action: "reply", args: ["ship it"] }],
    });
    assert.equal(resReply.ok, true, resReply.error);
    assert.deepEqual(sentReplies, ["ship it"]);

    // Verify agent-graph and command-palette primitives are exposed and drivable
    const resGraph = agent.act({
      steps: [
        { ref: "agent-inspector", action: "close", args: [] },
        { ref: "bridge-controller", action: "setCmdMode", args: ["graph"] },
      ],
    });
    assert.equal(resGraph.ok, true, resGraph.error);
    assert.ok(resGraph.snapshot.components.some((c) => c.ref === "agent-graph"));

    const resPal = agent.act({
      steps: [
        { ref: "bridge-controller", action: "openPalette", args: ["daylight"] },
      ],
    });
    assert.equal(resPal.ok, true, resPal.error);
    const palComp = resPal.snapshot.components.find((c) => c.ref === "command-palette");
    assert.ok(palComp, "command-palette primitive should be exposed when search is open");
    const resPalPick = agent.act({
      steps: [{ ref: "command-palette", action: "select", args: ["daylight"] }],
    });
    assert.equal(resPalPick.ok, true, resPalPick.error);
    assert.equal(state.theme, "daylight");
    assert.equal(state.paletteOpen, false);

    const res2 = agent.act({
      steps: [
        { ref: "bridge-controller", action: "setTab", args: ["work"] },
        { ref: "usage-panel", action: "setWindow", args: ["24h"] },
        { ref: "bridge-controller", action: "refresh", args: [] },
      ],
    });
    assert.equal(res2.ok, true, res2.error);
    assert.equal(state.tab, "work");
    assert.equal(state.usageWindow, "24h");
    assert.equal(refreshed, true);

    const usageComp = res2.snapshot.components.find((c) => c.ref === "usage-panel");
    assert.ok(usageComp);
    assert.equal(usageComp.state["window"], "24h");
    assert.equal(usageComp.state["totalTokens"], 120_000_000);

    for (const theme of ["omarchy", "midnight", "daylight", "obsidian"] as const) {
      const resT = agent.act({
        steps: [{ ref: "bridge-controller", action: "setTheme", args: [theme] }],
      });
      assert.equal(resT.ok, true, resT.error);
      assert.equal(state.theme, theme);
      const ctrlNow = resT.snapshot.components.find((c) => c.ref === "bridge-controller");
      assert.equal(ctrlNow?.state["theme"], theme);
    }
  });

  it("maps Omarchy dark and light colors.toml dynamically into SurfacePalette", () => {
    const darkPal = paletteFromOmarchyToml(
      `
mode = "dark"
accent = "#8fb1d7"
background = "#0e1720"
darker_background = "#070c10"
foreground = "#d5ceb1"
cyan = "#8ecfca"
green = "#a7c8a5"
yellow = "#c8cd94"
red = "#d19c8d"
`,
      "dusk-dark",
    );
    assert.equal(darkPal.name, "omarchy");
    assert.equal(darkPal.label, "Omarchy · dusk-dark");
    assert.equal(darkPal.bg, 0x070c10);
    assert.equal(darkPal.panel, 0x0e1720);
    assert.equal(darkPal.blue, 0x8fb1d7);
    assert.equal(darkPal.teal, 0x8ecfca);

    const lightPal = paletteFromOmarchyToml(
      `
mode = "light"
accent = "#0068d6"
background = "#f4f2ed"
foreground = "#171717"
`,
      "paper-light",
    );
    assert.equal(lightPal.bg, 0xf4f2ed);
    assert.equal(lightPal.text, 0x171717);
    assert.notEqual(lightPal.panel, lightPal.bg);
  });

  it("supports customizable tabs, cross-tab plugin placement, and custom themes", () => {
    const snap = makeSampleSnapshot();
    const uiCfg: UiConfig = {
      theme: "catppuccin",
      cmdMode: "split",
      usageWindow: "30d",
      defaultTab: "ops",
      tabs: [
        {
          id: "ops",
          label: "OPS",
          plugins: ["work-github", "usage-aggregator", "desk-docker"],
          layout: "columns",
          columns: 3,
          exclusive: true,
        },
      ],
      placement: {
        "work-todoist": { tab: "tasks", priority: 5 },
      },
      themes: {
        catppuccin: {
          name: "catppuccin",
          label: "Catppuccin Mocha",
          base: "obsidian",
          bg: "#1e1e2e",
          panel: "#181825",
          blue: "#89b4fa",
          teal: "#94e2d5",
        },
      },
    };

    const tabs = resolveTabs(uiCfg);
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["cmd", "work", "desk", "ops", "tasks", "plugins"],
    );

    const pal = buildCustomPalette(uiCfg.themes["catppuccin"]!);
    assert.equal(pal.bg, 0x1e1e2e);
    assert.equal(pal.panel, 0x181825);
    assert.equal(pal.blue, 0x89b4fa);
    assert.equal(pal.label, "Catppuccin Mocha");

    const state = createInitialUiState(undefined, uiCfg);
    assert.equal(state.tab, "ops");
    assert.equal(state.theme, "catppuccin");
    assert.equal(state.cmdMode, "split");
    assert.equal(state.usageWindow, "30d");

    const { view, keys } = createBridgeView(() => snap, state, {}, uiCfg);
    const app = createTestApp({ columns: 150, rows: 30, view, keys, mouse: true });
    app.settle();
    const opsScreen = app.screen().join("\n");
    assert.match(opsScreen, /OPS/);
    assert.match(opsScreen, /GITHUB/);
    assert.match(opsScreen, /USAGE/);
    assert.match(opsScreen, /DOCKER/);

    // Number key 5 jumps to auto-created `TASKS` tab holding moved Todoist lane
    app.press("5");
    app.settle();
    assert.equal(state.tab, "tasks");
    const tasksScreen = app.screen().join("\n");
    assert.match(tasksScreen, /TODOIST/);

    // Verify `t` cycles cleanly through built-in + custom themes
    const visited = new Set<string>([state.theme]);
    for (let i = 0; i < 6; i++) {
      app.press("t");
      app.settle();
      visited.add(state.theme);
    }
    assert.equal(visited.has("catppuccin"), true);
    assert.equal(visited.has("obsidian"), true);
  });

  it("exposes WorkLanePrimitive to tui/agent and emits spec-compliant OSC 7501 for Rex", () => {
    const snap = makeSampleSnapshot();
    const state = createInitialUiState("obsidian");
    state.tab = "work";
    const ran: string[] = [];
    const { view, keys } = createBridgeView(() => snap, state, {
      onAction: (act) => {
        ran.push(`${act.pluginId}:${act.id}`);
        return { ok: true, message: "OK" };
      },
    });
    const app = createTestApp({ columns: 150, rows: 30, view, keys, mouse: true });
    const agent = createAgent(app);
    const snapA = agent.snapshot();
    const todoLane = snapA.components.find((c) => c.ref === "work-todoist");
    assert.ok(todoLane, "WorkLanePrimitive should be discoverable by tui/agent");
    assert.equal(todoLane.items.length, 1);

    const firstId = todoLane.items[0]!.value;
    const actRes = agent.act({
      steps: [{ ref: "work-todoist", action: "complete", args: [firstId] }],
    });
    assert.equal(actRes.ok, true, actRes.error);
    assert.deepEqual(ran, ["work-todoist:complete"]);

    // Verify OSC 7501 formatting & deduplicated Rex status reporter
    const blockedSeq = formatOsc7501({
      state: "blocked",
      kind: "permission",
      app: "tui-bridge",
      msg: "Approval needed",
    });
    assert.equal(
      blockedSeq,
      `\x1b]7501;state=blocked:kind=permission:app=tui-bridge:msg=${Buffer.from("Approval needed").toString("base64")}\x1b\\`,
    );

    const written: string[] = [];
    const reporter = createRexStatusReporter((s) => written.push(s), true);
    reporter.report(snap);
    reporter.report(snap); // deduplicated!
    assert.equal(written.length, 1);
    // Sample snapshot has 1 working + 1 review agent (0 blocked) -> emits `working`, never false `blocked`!
    assert.match(written[0]!, /^\x1b\]7501;state=working:app=tui-bridge:msg=/);
    reporter.clear();
    assert.equal(written[1], "\x1b]7501;clear\x1b\\");

    // Review-only agents (waiting for human whenever convenient) emit `idle` instead of false `blocked`
    const reviewOnlySnap = { ...snap, agents: snap.agents.filter((a) => a.status === "review") };
    assert.match(buildFleetOsc7501(reviewOnlySnap), /^\x1b\]7501;state=idle:app=tui-bridge:msg=/);

    // Genuinely blocked agent (permission/auth prompt) emits `blocked:kind=permission`
    const realBlockedSnap = {
      ...snap,
      agents: [{ ...snap.agents[0]!, status: "blocked" as const }],
    };
    assert.match(buildFleetOsc7501(realBlockedSnap), /^\x1b\]7501;state=blocked:kind=permission:app=tui-bridge:msg=/);

    const idleSnap = { ...snap, agents: [], attention: [] };
    assert.match(buildFleetOsc7501(idleSnap), /state=idle:app=tui-bridge/);
  });

  it("DaemonClient connects to Hub by default and falls back to local Unix socket when Hub is offline", async () => {
    const hubSnap = makeSampleSnapshot();
    const localSnap: BridgeSnapshot = {
      ...makeSampleSnapshot(),
      localHostname: "laptop-spoke",
      role: "spoke",
      machines: [
        {
          id: "m2",
          hostname: "laptop-spoke",
          os: "darwin",
          arch: "arm64",
          role: "spoke",
          online: true,
          lastSeenMs: Date.now(),
          agentCount: 0,
          attentionCount: 0,
        },
      ],
      agents: [],
    };

    let hubOnline = true;
    const httpServer = createHttpServer((req, res) => {
      if (!hubOnline) {
        res.writeHead(503);
        res.end("offline");
        return;
      }
      if (req.url === "/api/snapshot") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(hubSnap));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");
    const hubUrl = `http://127.0.0.1:${addr.port}`;

    const sockPath = join(tmpdir(), `tui-bridge-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
    const unixServer = createNetServer((sock) => {
      sock.on("data", () => {
        sock.write(`${JSON.stringify({ type: "snapshot", snapshot: localSnap })}\n`);
      });
    });
    await new Promise<void>((resolve) => unixServer.listen(sockPath, () => resolve()));

    const seenHosts: string[] = [];
    const seenLabels: string[] = [];
    const client = new DaemonClient({
      hubUrl,
      fallbackSocketPath: sockPath,
      pollIntervalMs: 80,
      onSnapshot: (s) => seenHosts.push(s.localHostname),
      onStatus: (_connected, label) => seenLabels.push(label),
    });

    const waitFor = async (pred: () => boolean, timeoutMs = 2000) => {
      const start = Date.now();
      while (!pred() && Date.now() - start < timeoutMs) {
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    try {
      client.start();
      await waitFor(() => seenHosts.includes("dev-box"));
      assert.equal(seenHosts.at(-1), "dev-box");
      assert.ok(seenLabels.some((l) => l.startsWith("hub 127.0.0.1:")));

      // Hub drops -> client falls back to local spoke Unix socket
      hubOnline = false;
      await waitFor(() => seenHosts.includes("laptop-spoke"));
      assert.equal(seenHosts.at(-1), "laptop-spoke");
      assert.ok(seenLabels.includes("local (hub offline)"));

      // Hub returns -> client switches back to Hub automatically
      hubOnline = true;
      await waitFor(() => seenHosts.at(-1) === "dev-box");
      assert.equal(seenHosts.at(-1), "dev-box");
      assert.ok(seenLabels.at(-1)?.startsWith("hub 127.0.0.1:"));
    } finally {
      client.stop();
      unixServer.close();
      httpServer.close();
      try {
        rmSync(sockPath, { force: true });
      } catch {
        // ignore
      }
    }
  });

  it("groups multi-host DESK sections into vertical host lanes and scrolls horizontally across many devices", () => {
    const base = makeSampleSnapshot();
    const hostNames = ["hub-main", "alpha-box", "beta-mac", "gamma-mini", "zeta-gpu"];
    const machines = hostNames.map((h, i) => ({
      id: `m-${i}`,
      hostname: h,
      os: i === 0 ? "linux" : "darwin",
      arch: "arm64",
      role: (i === 0 ? "hub" : "spoke") as "hub" | "spoke",
      online: true,
      lastSeenMs: Date.now(),
      cpuPct: 10 + i * 5,
      memPct: 30 + i * 8,
      memUsedGb: 8 + i * 4,
      memTotalGb: 32,
      diskPct: 40 + i * 5,
      netLink: i === 0 ? "LAN" : `Wi-Fi ${90 - i * 5}%`,
      uptimeSec: 3600 * (i + 1),
      agentCount: i === 0 ? 3 : 0,
      attentionCount: 0,
    }));
    const hostSections = hostNames.flatMap((h) => [
      {
        id: `system:${h}`,
        pluginId: "desk-system",
        host: h,
        title: "SYSTEM",
        subtitle: "LOAD 1.0",
        priority: 10,
        meters: [{ label: "CPU", fraction: 0.25, valueText: "25%", tone: "accent" as const }],
        rows: [{ id: `p1:${h}`, primary: `proc-${h}`, right: "5%" }],
      },
      {
        id: `memory:${h}`,
        pluginId: "desk-system",
        host: h,
        title: "TOP MEMORY",
        subtitle: "16 / 32 GB",
        priority: 12,
        rows: [{ id: `m1:${h}`, primary: `mem-${h}`, right: "4.2 GB · 1.0%" }],
      },
      {
        id: `network:${h}`,
        pluginId: "desk-network",
        host: h,
        title: "NETWORK",
        priority: 25,
        keyValues: [
          { label: "", value: "Ethernet · en0", layout: "hero" as const },
          { label: "", value: "10.0.0.5", layout: "subline" as const, tone: "muted" as const },
        ],
      },
    ]);

    const multiSnap: BridgeSnapshot = {
      ...base,
      localHostname: "hub-main",
      machines,
      hostSections,
    };

    const state = createInitialUiState("obsidian");
    state.tab = "desk";
    const { view, keys } = createBridgeView(() => multiSnap, state);
    // Wide tier (150 cols): Fleet Resource Table shows ALL 5 hosts simultaneously + Selected Host Deep-Dive below
    const app = createTestApp({ columns: 150, rows: 32, view, keys, mouse: true });
    app.settle();

    const s1 = app.screen().join("\n");
    assert.match(s1, /FLEET RESOURCES/);
    assert.match(s1, /hub-main/);
    assert.match(s1, /alpha-box/);
    assert.match(s1, /beta-mac/);
    assert.match(s1, /gamma-mini/);
    assert.match(s1, /zeta-gpu/);
    assert.match(s1, /proc-hub-main/);
    assert.match(s1, /mem-hub-main/);
    assert.match(s1, /1\/5 hosts · hub-main/);

    // Move selection down with `j` -> switches deep-dive to alpha-box
    app.press("j");
    app.settle();
    const s2 = app.screen().join("\n");
    assert.match(s2, /proc-alpha-box/);
    assert.match(s2, /mem-alpha-box/);
    assert.match(s2, /2\/5 hosts · alpha-box/);

    // Move selection to last host with `]` presses -> zeta-gpu deep-dive
    app.press("]");
    app.press("]");
    app.press("]");
    app.settle();
    const s3 = app.screen().join("\n");
    assert.match(s3, /proc-zeta-gpu/);
    assert.match(s3, /5\/5 hosts · zeta-gpu/);

    // Clamped at end, so a single `k` steps cleanly back to gamma-mini
    app.press("]");
    app.press("k");
    app.settle();
    const s4 = app.screen().join("\n");
    assert.match(s4, /proc-gamma-mini/);
    assert.match(s4, /4\/5 hosts · gamma-mini/);
  });

  it("auto-creates custom tabs from CustomWidget.defaultTab and renders PixelCanvas radar + tide curve", () => {
    const base = makeSampleSnapshot();
    const rgba = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < 16 * 16; i++) {
      rgba[i * 4] = 40;
      rgba[i * 4 + 1] = 210;
      rgba[i * 4 + 2] = 120;
      rgba[i * 4 + 3] = i % 3 === 0 ? 200 : 0;
    }
    const snap: BridgeSnapshot = {
      ...base,
      customWidgets: [
        {
          id: "weather-tides",
          pluginId: "weather",
          title: "TIDES & MARINE",
          subtitle: "Sample Inlet",
          defaultTab: "weather",
          priority: 10,
          meters: [
            {
              label: "TIDE · RISING ↗",
              valueText: "1.90 ft · High in 2h",
              fraction: 0.65,
              tone: "accent",
              history: [0.4, 0.9, 1.5, 2.1, 2.6, 2.3, 1.7, 1.0, 0.5],
              historyMin: 0.2,
              historyMax: 2.8,
              nowIndex: 3,
              curveRows: 5,
            },
          ],
          rows: [{ id: "t1", primary: "▲ HIGH  6:28 PM", right: "2.62 ft", tone: "accent" }],
        },
        {
          id: "weather-radar",
          pluginId: "weather",
          title: "LIVE RADAR",
          subtitle: "RainViewer",
          defaultTab: "weather",
          priority: 20,
          canvas: {
            width: 16,
            height: 16,
            rgbaBase64: Buffer.from(rgba).toString("base64"),
            caption: "Precip echoes 33% · ~60 mi radius",
            legend: "Wind ESE 10 mph",
            radarOverlay: { rings: 3, windDeg: 112, windMph: 10, sweepAngleDeg: 45 },
          },
          keyValues: [{ label: "Rain", value: "2p 1% · 3p 4%" }],
          rows: [
            {
              id: "open-windy",
              primary: "↗ Windy Interactive Radar",
              right: "Sample",
              tone: "accent",
              actions: [
                {
                  id: "open_url",
                  pluginId: "weather",
                  label: "Open Windy Radar",
                  args: { url: "https://www.windy.com/test" },
                },
              ],
            },
          ],
        },
      ],
    };

    const openedUrls: string[] = [];
    const state = createInitialUiState("obsidian");
    // Zero local uiConfig (like a spoke connecting to a Hub!)
    const { view, keys } = createBridgeView(() => snap, state, {
      onAction: (act) => {
        if (typeof act.args?.["url"] === "string") openedUrls.push(act.args["url"]);
        return { ok: true, message: "Opened" };
      },
    });
    const app = createTestApp({ columns: 150, rows: 36, view, keys, mouse: true });
    app.settle();
    const header = app.screen()[0]!;
    assert.match(header, /WEATHER/);

    // Switch to tab 4 (WEATHER, right before PLUGINS)
    app.press("4");
    app.settle();
    assert.equal(state.tab, "weather");
    const lines = app.screen();
    const weatherScreen = lines.join("\n");
    assert.match(weatherScreen, /TIDES & MARINE/);
    assert.match(weatherScreen, /LIVE RADAR/);
    assert.match(weatherScreen, /Precip echoes 33%/);
    assert.match(weatherScreen, /Wind ESE 10 mph/);

    // Click the exact rendered "Windy Interactive Radar" row below the PixelCanvas!
    const windyRowIdx = lines.findIndex((l) => l.includes("Windy Interactive Radar"));
    assert.ok(windyRowIdx >= 0, "Expected Windy link row to be visible below radar canvas");
    const windyCol = lines[windyRowIdx]!.indexOf("Windy Interactive Radar") + 2;
    app.click(windyCol, windyRowIdx);
    app.settle();
    assert.deepEqual(openedUrls, ["https://www.windy.com/test"]);

    // Verify clicking a HostRow with `detail` opens the interactive Detail Inspector Modal
    const detailSnap: BridgeSnapshot = {
      ...base,
      customWidgets: [
        {
          id: "xor-memory",
          pluginId: "xor",
          title: "RECENTLY LEARNED",
          defaultTab: "xor",
          priority: 10,
          rows: [
            {
              id: "note-1",
              primary: "Always test live clicks",
              right: "Claude · 1h",
              detail: {
                title: "Always test live clicks",
                subtitle: "tui-bridge · lesson · by Claude",
                body: "Clicking a note row opens the full detail modal with scrolling and copy support.",
              },
            },
          ],
        },
      ],
    };
    const xState = createInitialUiState("obsidian");
    xState.tab = "xor";
    const xView = createBridgeView(() => detailSnap, xState);
    const xApp = createTestApp({ columns: 120, rows: 30, view: xView.view, keys: xView.keys, mouse: true });
    xApp.settle();
    const xLines = xApp.screen();
    const noteRowIdx = xLines.findIndex((l) => l.includes("Always test live clicks"));
    assert.ok(noteRowIdx >= 0);
    xApp.click(xLines[noteRowIdx]!.indexOf("Always test live clicks") + 2, noteRowIdx);
    xApp.settle();
    assert.ok(xState.inspectedRow);
    const modalScreen = xApp.screen().join("\n");
    assert.match(modalScreen, /full detail modal with scrolling/);
    xApp.press("escape");
    xApp.settle();
    assert.equal(xState.inspectedRow, null);
  });

  it("renders PixelCanvas worldMap and hydrates HostRowDetail.loadAction asynchronously", async () => {
    const base = makeSampleSnapshot();
    let resolveLogs!: (val: { ok: boolean; message: string; data: Record<string, unknown> }) => void;
    const logsPromise = new Promise<{ ok: boolean; message: string; data: Record<string, unknown> }>((res) => {
      resolveLogs = res;
    });

    const snap: BridgeSnapshot = {
      ...base,
      customWidgets: [
        {
          id: "vercel-projects",
          pluginId: "vercel",
          title: "PROJECTS & EDGE MAP",
          subtitle: "2 edge regions",
          defaultTab: "vercel",
          priority: 10,
          canvas: {
            width: 48,
            height: 20,
            rgbaBase64: "",
            caption: "Edge PoPs: iad1, fra1",
            legend: "2 regions",
            worldMap: {
              points: [
                { lat: 38.9, lon: -77.4, intensity: 1, tone: "accent", label: "iad1" },
                { lat: 50.0, lon: 8.57, intensity: 0.7, tone: "success", label: "fra1" },
              ],
              arcs: [{ fromLat: 38.9, fromLon: -77.4, toLat: 50.0, toLon: 8.57, tone: "accent" }],
            },
          },
          rows: [
            {
              id: "dep-1",
              primary: "acme-web  main",
              right: "READY · 14s",
              detail: {
                title: "acme-web · READY",
                subtitle: "dpl_1 · production",
                body: "Loading build logs…",
                loadAction: {
                  id: "build_logs",
                  pluginId: "vercel",
                  label: "Load Build Logs",
                  args: { deploymentId: "dpl_1" },
                },
              },
            },
          ],
        },
      ],
    };

    const state = createInitialUiState("obsidian");
    state.tab = "vercel";
    let redrawCount = 0;
    let app: ReturnType<typeof createTestApp> | null = null;
    const { view, keys } = createBridgeView(() => snap, state, {
      onAction: (act) => {
        assert.equal(act.id, "build_logs");
        return logsPromise;
      },
      onRedraw: () => {
        redrawCount++;
        app?.resize(130, 36);
      },
    });

    app = createTestApp({ columns: 130, rows: 36, view, keys, mouse: true });
    app.settle();
    const lines = app.screen();
    const screenText = lines.join("\n");
    assert.match(screenText, /PROJECTS & EDGE MAP/);
    assert.match(screenText, /Edge PoPs: iad1, fra1/);
    // WorldMap renders half-block pixel glyphs (▀, ▄, █) inside the canvas area
    assert.match(screenText, /[▀▄█]/);

    // Click the row -> opens modal immediately with placeholder, then hydrates asynchronously
    const rowIdx = lines.findIndex((l) => l.includes("acme-web  main"));
    assert.ok(rowIdx >= 0, "Expected deployment row below worldMap");
    app.click(lines[rowIdx]!.indexOf("acme-web  main") + 2, rowIdx);
    app.settle();
    assert.ok(state.inspectedRow);
    assert.match(app.screen().join("\n"), /Loading build logs/);

    resolveLogs({
      ok: true,
      message: "Loaded 2 build log lines",
      data: {
        body: "14:01:02  Installing dependencies\n14:01:14  Build Completed in /vercel/output [12s]",
        subtitle: "dpl_1 · 2 log lines",
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    app.settle();
    assert.ok(redrawCount >= 1, "Expected async loadAction to trigger redraw");
    const hydratedScreen = app.screen().join("\n");
    assert.match(hydratedScreen, /Build Completed in \/vercel\/output/);
    assert.match(hydratedScreen, /2 log lines/);
  });

  it("auto-inserts native BOARD tab and drives proposal approval and inline reply composer", async () => {
    const base = makeSampleSnapshot();
    const now = Date.now();
    const calls: Array<{ id: string; args: Record<string, unknown> }> = [];
    const snap: BridgeSnapshot = {
      ...base,
      board: {
        enabled: true,
        backendActive: "xor",
        backendConfigured: "auto",
        xorProject: "board",
        xorDb: "default",
        cursor: 14,
        channels: [
          { name: "tasks", description: "Tasks", mode: "queue", autoDispatch: false, createdAt: now, threadCount: 1, readyCount: 1 },
          { name: "lounge", description: "Lounge", mode: "lounge", autoDispatch: false, createdAt: now, threadCount: 1, proposalCount: 1 },
        ],
        threads: [
          {
            id: "th_prop1",
            channel: "lounge",
            title: "Audit bundle size regression",
            kind: "proposal",
            status: "open",
            author: "sre-bot",
            assignee: "",
            claimedBy: "",
            priority: 40,
            labels: { repo: "web" },
            dependsOn: [],
            messageCount: 1,
            latestMessage: {
              id: "msg_1",
              threadId: "th_prop1",
              author: "sre-bot",
              body: "Noticed JS bundle grew 18% this week — want a CI budget check?",
              createdAt: now - 120_000,
            },
            createdAt: now - 120_000,
            updatedAt: now - 120_000,
          },
          {
            id: "th_task1",
            channel: "tasks",
            title: "Fix edge cache header",
            kind: "task",
            status: "claimed",
            author: "alice",
            assignee: "",
            claimedBy: "claude@box",
            leaseUntilMs: now + 600_000,
            priority: 10,
            labels: { kind: "bug" },
            dependsOn: [],
            messageCount: 2,
            createdAt: now - 300_000,
            updatedAt: now - 60_000,
          },
        ],
        recentEvents: [],
        pendingSchedules: [],
      },
    };

    const state = createInitialUiState("obsidian");
    let app: ReturnType<typeof createTestApp> | null = null;
    const { view, keys } = createBridgeView(() => snap, state, {
      onAction: (act) => {
        calls.push({ id: act.id, args: act.args ?? {} });
        if (act.id === "read_thread") {
          return {
            ok: true,
            message: "Loaded",
            data: {
              messages: [
                {
                  id: "msg_1",
                  threadId: "th_prop1",
                  author: "sre-bot",
                  body: "Noticed JS bundle grew 18% this week — want a CI budget check?",
                  createdAt: now - 120_000,
                },
              ],
            },
          };
        }
        return { ok: true, message: `Ran ${act.id}` };
      },
      onRedraw: () => app?.resize(150, 34),
    });

    app = createTestApp({ columns: 150, rows: 34, view, keys, mouse: true });
    app.settle();
    const header = app.screen()[0]!;
    assert.match(header, /BOARD \(1\)/);

    // Tab 2 jumps directly to BOARD
    app.press("2");
    app.settle();
    assert.equal(state.tab, "board");
    const boardScreen = app.screen().join("\n");
    assert.match(boardScreen, /XOR sync/);
    assert.match(boardScreen, /Audit bundle size regression/);
    assert.match(boardScreen, /a Approve→Task/);

    // Press `a` to approve the selected proposal into a ready task
    app.press("a");
    app.settle();
    assert.ok(calls.some((c) => c.id === "approve" && c.args["threadId"] === "th_prop1"));

    // Press `r`, type a reply, press Enter -> sends reply action
    app.press("r");
    app.type("Looks great, ship it!");
    app.press("enter");
    app.settle();
    assert.ok(
      calls.some((c) => c.id === "reply" && c.args["threadId"] === "th_prop1" && c.args["body"] === "Looks great, ship it!"),
    );

    // Keyboard channel navigation: `]` / `l` and `[` / `h` step through filters & channels cleanly
    assert.equal(state.boardFilter, "all");
    app.press("]");
    app.settle();
    assert.equal(state.boardFilter, "proposals");
    app.press("l");
    app.settle();
    assert.equal(state.boardFilter, "held");
    app.press("[");
    app.settle();
    assert.equal(state.boardFilter, "proposals");
    app.press("h");
    app.settle();
    assert.equal(state.boardFilter, "all");

    // Arrow key down/up navigates threads
    assert.equal(state.boardSelectedThreadId, "th_prop1");
    app.press("down");
    app.settle();
    assert.equal(state.boardSelectedThreadId, "th_task1");
    app.press("up");
    app.settle();
    assert.equal(state.boardSelectedThreadId, "th_prop1");

    // Press `c` to create a new channel inline -> fires ensure_channel and switches filter
    app.press("c");
    app.type("dev/api");
    app.press("enter");
    app.settle();
    assert.ok(calls.some((c) => c.id === "ensure_channel" && c.args["channel"] === "dev/api"));
    assert.equal(state.boardFilter, "dev/api");

    // Mouse wheel scrolling on a long Board thread scrolls boardDetailScroll and renders scrollbar
    state.boardFilter = "all";
    state.boardSelectedThreadId = "th_prop1";
    state.boardDetailScroll = 0;
    const longLines = Array.from({ length: 45 }, (_, i) => `Line ${String(i + 1).padStart(2, "0")}: detailed thread update`).join("\n");
    state.boardThreadMessages["th_prop1"] = [
      {
        id: "msg_long",
        threadId: "th_prop1",
        author: "engineer-bot",
        body: longLines,
        createdAt: now - 30_000,
      },
    ];
    app.resize(150, 34);
    app.settle();
    const beforeScroll = app.screen().join("\n");
    assert.match(beforeScroll, /Line 01:/);
    assert.match(beforeScroll, /┃/);

    // Wheel down over Col 3 (detailRect is x ~ 75..149) -> scrolls messages down
    app.input("\x1b[<65;110;15M");
    app.settle();
    assert.ok(state.boardDetailScroll > 0, "mouse wheel down should increment boardDetailScroll");
    app.input("\x1b[<64;110;15M");
    app.settle();
    assert.equal(state.boardDetailScroll, 0, "mouse wheel up should scroll back to top");

    // 1. Pressing `y` on BOARD copies the selected thread ID
    app.press("y");
    app.settle();
    assert.equal(state.toast, "Copied thread ID · th_prop1");

    // 2. Clicking the thread ID pill in the detail header copies the thread ID
    state.toast = "";
    const screenLines = app.screen();
    const idRowIdx = screenLines.findIndex((ln) => ln.includes("th_prop1"));
    assert.ok(idRowIdx >= 0, "thread ID pill should be rendered in detail header");
    const idCol = screenLines[idRowIdx]!.indexOf("th_prop1");
    app.click(idCol + 1, idRowIdx);
    app.settle();
    assert.equal(state.toast, "Copied thread ID · th_prop1");

    // 3. Right-clicking the second thread row (th_task1) selects it and copies its thread ID
    state.toast = "";
    const taskRowIdx = screenLines.findIndex((ln) => ln.includes("Fix edge cache header"));
    assert.ok(taskRowIdx >= 0, "second thread row should be visible in thread list");
    const taskCol = screenLines[taskRowIdx]!.indexOf("Fix edge cache header");
    app.input(`\x1b[<2;${taskCol + 2};${taskRowIdx + 1}M`);
    app.settle();
    assert.equal(state.boardSelectedThreadId, "th_task1");
    assert.equal(state.toast, "Copied thread ID · th_task1");

    // 4. Inline `f` filter bar narrows locally AND queries Hub `board:search` for 10k+ scale results
    const searchCallsBefore = calls.filter((c) => c.id === "search").length;
    app.press("f");
    app.settle();
    assert.equal(state.boardSearchOpen, true);
    app.type("cache #tasks");
    app.settle();
    assert.equal(state.boardSearchQuery, "cache #tasks");
    const searchCalls = calls.filter((c) => c.id === "search");
    assert.ok(searchCalls.length > searchCallsBefore, "typing in Board filter bar should fire board:search RPC");
    const lastSearch = searchCalls[searchCalls.length - 1]!;
    assert.equal(lastSearch.args["q"], "cache");
    assert.equal(lastSearch.args["channel"], "tasks");
    const filteredScreen = app.screen().join("\n");
    assert.match(filteredScreen, /Fix edge cache header/);
    assert.doesNotMatch(filteredScreen, /Audit bundle size regression/);

    // Enter locks filter so navigation keys work; Esc clears filter back to all threads
    app.press("enter");
    app.settle();
    assert.equal(state.boardSearchOpen, false);
    assert.equal(state.boardSearchQuery, "cache #tasks");
    app.press("escape");
    app.settle();
    assert.equal(state.boardSearchQuery, "");
    assert.match(app.screen().join("\n"), /Audit bundle size regression/);

    // 5. Global `/` search palette finds Board threads from any tab and jumps directly to BOARD + selects thread
    app.press("1");
    app.settle();
    assert.equal(state.tab, "cmd");
    app.press("/");
    app.settle();
    assert.equal(state.paletteOpen, true);
    app.type("edge cache");
    app.settle();
    assert.match(app.screen().join("\n"), /\[BOARD\] #tasks/);
    app.press("enter");
    app.settle();
    assert.equal(state.paletteOpen, false);
    assert.equal(state.tab, "board");
    assert.equal(state.boardSelectedThreadId, "th_task1");
  });

  it("scrolls the Board threads list viewport and renders scrollbar when threads exceed pane height", () => {
    const snap = makeSampleSnapshot();
    const now = Date.now();
    const manyThreads = Array.from({ length: 16 }, (_, i) => ({
      id: `th_scroll_${String(i + 1).padStart(2, "0")}`,
      channel: "tasks",
      title: `Scrollable board item #${String(i + 1).padStart(2, "0")}`,
      kind: "task" as const,
      status: "completed" as const,
      author: "engineer-bot",
      assignee: "",
      claimedBy: "engineer-bot",
      priority: 50,
      labels: {},
      dependsOn: [],
      messageCount: 2,
      createdAt: now - (i + 1) * 60_000,
      updatedAt: now - (i + 1) * 60_000,
    }));
    snap.board = {
      enabled: true,
      backendActive: "sqlite",
      backendConfigured: "sqlite",
      xorProject: "board",
      xorDb: "default",
      cursor: 50,
      channels: [
        { name: "tasks", description: "Tasks", mode: "queue", autoDispatch: false, createdAt: now - 3600_000, threadCount: 16 },
      ],
      threads: manyThreads,
      recentEvents: [],
      pendingSchedules: [],
    };

    const state = createInitialUiState("obsidian");
    const { view, keys } = createBridgeView(() => snap, state, {
      onAction: () => ({ ok: true, message: "ok", data: { messages: [] } }),
    });
    const app = createTestApp({ columns: 144, rows: 26, view, keys, mouse: true });
    app.press("2");
    app.settle();
    assert.equal(state.tab, "board");
    assert.equal(state.boardListScroll, 0);

    const initialScreen = app.screen().join("\n");
    assert.match(initialScreen, /Scrollable board item #01/);
    assert.doesNotMatch(initialScreen, /Scrollable board item #14/);
    assert.match(initialScreen, /1-\d+\/16/);

    // Scroll down 13 times -> viewport must scroll to show item #14 in Col 2!
    for (let i = 0; i < 13; i++) {
      app.press("j");
    }
    app.settle();
    assert.equal(state.boardSelectedThreadId, "th_scroll_14");
    assert.ok(state.boardListScroll > 0, "boardListScroll should advance past 0");
    const scrolledScreen = app.screen().join("\n");
    assert.match(scrolledScreen, /Scrollable board item #14/);
    assert.doesNotMatch(scrolledScreen, /Scrollable board item #01/);

    // Mouse wheel down past the last item clamps cleanly instead of wrapping back to #01
    for (let i = 0; i < 6; i++) {
      app.input("\x1b[<65;45;12M");
    }
    app.settle();
    assert.equal(state.boardSelectedThreadId, "th_scroll_16");
    assert.match(app.screen().join("\n"), /Scrollable board item #16/);

    // Scroll back up to top
    for (let i = 0; i < 15; i++) {
      app.press("k");
    }
    app.settle();
    assert.equal(state.boardSelectedThreadId, "th_scroll_01");
    assert.equal(state.boardListScroll, 0);
    assert.match(app.screen().join("\n"), /Scrollable board item #01/);
  });
});
