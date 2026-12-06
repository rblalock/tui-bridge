import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  agents,
  checking,
  home,
  notify,
  readTextFile,
  run,
  setAgentOrder,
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

function statusRank(st) {
  if (st === "blocked") return 0;
  if (st === "done" || st === "review") return 1;
  if (st === "working") return 2;
  return 3;
}

function statusColor(t, st) {
  if (st === "blocked") return t.blocked;
  if (st === "done" || st === "review") return t.done;
  if (st === "working") return t.working;
  return t.idle;
}

export default class TuiBridgeFleet extends View {
  init(_props, cx) {
    this.snap = null;
    this.cfg = null;
    this.busy = false;
    this.filter = "all"; // all | local | cloud
    if (checking()) return;
    this.load(cx);
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible !== false && !this.busy) this.load(cx);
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
        if (res.ok) this.snap = await res.json();
      } catch {
        // graceful offline fallback: native Herdr agents still render!
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  triggerRemoteAction(agent, cx) {
    const act = agent.actions?.[0];
    if (!act || !this.cfg) return;
    cx.spawn(async () => {
      try {
        const headers = { "Content-Type": "application/json" };
        if (this.cfg.token) headers["Authorization"] = `Bearer ${this.cfg.token}`;
        const res = await fetch(`${this.cfg.baseUrl}/api/action`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            pluginId: act.pluginId,
            actionId: act.id,
            args: act.args ?? {},
            host: act.host,
          }),
        });
        if (!res.ok) {
          notify({ title: "TUI Bridge", body: `Action failed (${res.status})`, level: "warning" });
        }
      } catch {
        notify({ title: "TUI Bridge", body: "Hub unreachable", level: "warning" });
      }
    });
  }

  render() {
    const t = theme();
    const localHerdr = agents();
    const localAddrs = new Set(localHerdr.map((a) => a.address));

    const unified = [];
    for (const a of localHerdr) {
      unified.push({
        key: `herdr:${a.address}`,
        isHerdr: true,
        address: a.address,
        name: a.pane_name || a.title || a.program?.name || a.address,
        subtitle: `${a.space_name}${a.tab_name ? ` / ${a.tab_name}` : ""}`,
        source: a.program?.name || "Herdr",
        status: a.status,
        focused: a.focused,
        pinned: a.pinned,
      });
    }

    for (const a of this.snap?.agents ?? []) {
      // Avoid duplicating local Herdr terminals already listed natively above
      if (a.id?.startsWith("herdr-core:")) {
        const target = a.jump?.target || "";
        if (localAddrs.has(target)) continue;
      }
      unified.push({
        key: `tb:${a.id}`,
        isHerdr: false,
        raw: a,
        name: a.name || a.id,
        subtitle: [a.kindLabel, a.workspace, a.host].filter(Boolean).join(" · "),
        source: a.kindLabel || "Agent",
        status: a.status === "review" ? "done" : a.status,
        focused: false,
        pinned: false,
      });
    }

    unified.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return statusRank(a.status) - statusRank(b.status);
    });

    // Keep Herdr's native agent.next / agent.prev order synced to our visible Herdr items
    setAgentOrder(unified.filter((u) => u.isHerdr).map((u) => u.address));

    const visible = unified.filter((u) => {
      if (this.filter === "local") return u.isHerdr;
      if (this.filter === "cloud") return !u.isHerdr;
      return true;
    });

    const needsCnt = visible.filter((u) => u.status === "blocked" || u.status === "done").length;

    const chip = (id, label, active, onClick) =>
      div()
        .id(id)
        .px(7)
        .py(2)
        .rounded(5)
        .bg(active ? t.selected : t.chrome)
        .text_size(10.8)
        .text_color(active ? t.foreground : t.muted)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(label);

    const root = v_flex()
      .id("tb-fleet-root")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.chrome)
      .text_color(t.foreground);

    // Header
    root.child(
      h_flex()
        .px(12)
        .pt(8)
        .pb(6)
        .gap(6)
        .items_center()
        .child(
          div()
            .text_size(11)
            .text_color(t.muted)
            .child(`AGENTS (${visible.length})`),
        )
        .when(needsCnt > 0, (el) =>
          el.child(
            div()
              .px(5)
              .py(1)
              .rounded(4)
              .bg(t.raised)
              .text_size(10)
              .text_color(t.blocked)
              .child(`${needsCnt} need you`),
          ),
        )
        .child(div().flex_1())
        .child(
          h_flex()
            .gap(3)
            .child(chip("tb-fl-all", "All", this.filter === "all", (_e, cx) => { this.filter = "all"; cx.notify(); }))
            .child(chip("tb-fl-loc", "Herdr", this.filter === "local", (_e, cx) => { this.filter = "local"; cx.notify(); }))
            .child(chip("tb-fl-cld", "Fleet", this.filter === "cloud", (_e, cx) => { this.filter = "cloud"; cx.notify(); })),
        ),
    );

    const list = v_flex()
      .id("tb-fleet-list")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .px(8)
      .pb(8)
      .gap(3);

    if (visible.length === 0) {
      list.child(
        div()
          .px(8)
          .py(12)
          .text_size(12)
          .text_color(t.dim)
          .child("No active agents"),
      );
    } else {
      for (const item of visible) {
        const dotColor = statusColor(t, item.status);
        const row = v_flex()
          .id(`tb-ag-${item.key}`)
          .px(8)
          .py(6)
          .gap(2)
          .rounded(7)
          .bg(item.focused ? t.selected : t.chrome)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            if (item.isHerdr) {
              run("agent.focus", { terminal: item.address });
            } else {
              this.triggerRemoteAction(item.raw, cx);
            }
          });

        const clippedName = item.name.length > 30 ? `${item.name.slice(0, 29)}…` : item.name;
        const clippedSub = item.subtitle.length > 36 ? `${item.subtitle.slice(0, 35)}…` : item.subtitle;

        row.child(
          h_flex()
            .gap(6)
            .items_start()
            .child(div().size(7).mt(5).rounded(4).bg(dotColor).flex_none())
            .child(
              div()
                .flex_1()
                .min_w(0)
                .overflow_hidden()
                .text_size(12.2)
                .text_color(t.foreground)
                .child(clippedName),
            )
            .when(!item.isHerdr, (el) =>
              el.child(
                div()
                  .flex_none()
                  .px(4)
                  .py(1)
                  .rounded(4)
                  .bg(t.raised)
                  .text_size(9.6)
                  .text_color(t.muted)
                  .child(item.raw?.host === "cloud" ? "CLOUD" : (item.raw?.host || "MESH").slice(0, 8)),
              ),
            ),
        );

        row.child(
          div()
            .pl(13)
            .text_size(10.8)
            .text_color(t.muted)
            .child(clippedSub),
        );

        list.child(row);
      }
    }

    root.child(list);
    return root;
  }
}
