import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  agents,
  checking,
  home,
  openOverlay,
  readTextFile,
  run,
  spaces,
  theme,
  window,
} from "herdr";

const POLL_MS = 5000;

function parseBridgeConfig(toml) {
  let baseUrl = "http://127.0.0.1:7742";
  let token = "";
  let section = "";
  if (!toml) return { baseUrl, token };
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1].trim().toLowerCase();
      continue;
    }
    const kv = line.match(/^([a-zA-Z0-9_]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim().replace(/^["']|["']$/g, "");
    if (section === "daemon" || section === "") {
      if (key === "hub_url" && val) baseUrl = val.replace(/\/$/, "");
      if (key === "port" && val && !baseUrl.startsWith("https://")) {
        baseUrl = `http://127.0.0.1:${val}`;
      }
      if (key === "auth_token" && val) token = val;
    }
  }
  return { baseUrl, token };
}

export default class TuiBridgeHud extends View {
  init(_props, cx) {
    this.snap = null;
    this.cfg = null;
    this.error = null;
    this.busy = false;
    this.lastVisible = true;
    if (checking()) return;
    this.load(cx);
    cx.timer.every(POLL_MS, (cx) => {
      const vis = window()?.visible !== false;
      this.lastVisible = vis;
      if (vis && !this.busy) this.load(cx);
    });
  }

  load(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        if (!this.cfg) {
          const raw = await readTextFile(`${home()}/.config/tui-bridge/config.toml`).catch(() => null);
          this.cfg = parseBridgeConfig(raw);
        }
        const headers = {};
        if (this.cfg.token) headers["Authorization"] = `Bearer ${this.cfg.token}`;
        const res = await fetch(`${this.cfg.baseUrl}/api/snapshot`, { headers });
        if (!res.ok) {
          this.error = `HTTP ${res.status}`;
        } else {
          this.snap = await res.json();
          this.error = null;
        }
      } catch {
        this.error = "offline";
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  openBoardWindow() {
    openOverlay({
      mod: "tui-bridge-board",
      kind: "window",
      key: "tui-bridge-board",
      width: 780,
      height: 580,
    });
  }

  render() {
    const t = theme();
    const snap = this.snap;
    const space = spaces().find((s) => s.active);
    const localHerdrAgents = agents();
    const totalAgents = snap?.agents?.length ?? localHerdrAgents.length;
    const blockedCount =
      snap?.agents?.filter((a) => a.status === "blocked" || a.status === "review").length ??
      localHerdrAgents.filter((a) => a.status === "blocked" || a.status === "done").length;
    const attnCount = snap?.attention?.length ?? blockedCount;
    const onlineMachines = snap?.machines?.filter((m) => m.online).length ?? 1;

    const threads = snap?.board?.threads ?? [];
    const heldCnt = threads.filter((th) => th.status === "held").length;
    const propCnt = threads.filter((th) => th.kind === "proposal" && th.status === "open").length;
    const readyCnt = threads.filter((th) => th.kind === "task" && th.status === "ready").length;
    const boardNeeds = heldCnt + propCnt;

    const providers = (snap?.usage?.windows?.["7d"]?.providers ?? [])
      .filter((p) => typeof p.quotaUsedPct === "number")
      .slice(0, 2);

    const pill = (id, label, color, onClick) =>
      h_flex()
        .id(id)
        .px(8)
        .py(2)
        .gap(5)
        .items_center()
        .rounded(6)
        .bg(t.raised)
        .border_1()
        .border_color(t.border)
        .text_size(11.2)
        .text_color(color)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(label);

    const row = h_flex()
      .id("tb-hud-root")
      .size_full()
      .px(12)
      .gap(12)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.6)
      .text_color(t.muted);

    // Left: host & branch context
    row.child(
      h_flex()
        .gap(6)
        .items_center()
        .child(div().size(7).rounded(4).bg(this.error ? t.blocked : t.done))
        .child(space?.machine ?? snap?.localHostname ?? "This computer")
        .when(onlineMachines > 1, (el) =>
          el.child(div().text_color(t.dim).child(`+${onlineMachines - 1}`)),
        )
        .when(Boolean(space?.branch), (el) =>
          el.child(div().text_color(t.dim).child(`· ${space.branch}`)),
        ),
    );

    // Fleet pill
    row.child(
      h_flex()
        .gap(5)
        .items_center()
        .child(div().text_color(t.foreground).child(`${totalAgents} agents`))
        .when(blockedCount > 0, (el) =>
          el.child(div().text_color(t.blocked).child(`· ${blockedCount} need you`)),
        ),
    );

    // Coordination Board live pill (click toggles floating Board or docked panel)
    const boardSummary =
      boardNeeds > 0
        ? `Board: ${heldCnt > 0 ? `${heldCnt} held` : ""}${heldCnt > 0 && propCnt > 0 ? " · " : ""}${propCnt > 0 ? `${propCnt} prop` : ""}`
        : readyCnt > 0
          ? `Board: ${readyCnt} ready`
          : "Board";

    row.child(
      pill(
        "tb-hud-board-pill",
        boardSummary,
        boardNeeds > 0 ? t.blocked : readyCnt > 0 ? t.accent : t.muted,
        () => {
          run("layout.toggle", { id: "tb-board-panel" });
        },
      ),
    );

    // AI Quotas
    for (const p of providers) {
      const pct = Math.round(p.quotaUsedPct);
      const tone = pct >= 90 ? t.blocked : pct >= 75 ? t.working : t.muted;
      row.child(
        div()
          .text_size(11.2)
          .text_color(tone)
          .child(`${p.label} ${pct}%`),
      );
    }

    row.child(div().flex_1());

    // Attention count + popout + palette
    if (attnCount > 0) {
      row.child(
        div()
          .px(7)
          .py(1)
          .rounded(5)
          .bg(t.raised)
          .text_size(11)
          .text_color(t.blocked)
          .child(`${attnCount} attn`),
      );
    }

    row.child(
      pill("tb-hud-pop-board", "Pop Board", t.foreground, () => this.openBoardWindow()),
    );

    row.child(
      pill("tb-hud-refresh", this.busy ? "Sync…" : "Sync", t.muted, (_e, cx) => {
        this.load(cx);
      }),
    );

    row.child(
      div()
        .id("tb-hud-palette")
        .cursor_pointer()
        .text_color(t.dim)
        .hover((s) => s.text_color(t.foreground))
        .on_click(() => run("app.palette"))
        .child("commands"),
    );

    return row;
  }
}
