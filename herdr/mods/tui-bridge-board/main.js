import { View, div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import {
  checking,
  closeOverlay,
  home,
  notify,
  props,
  readTextFile,
  run,
  theme,
  window,
} from "herdr";

const POLL_MS = 5000;

function parseBridgeConfig(toml) {
  let baseUrl = "http://127.0.0.1:7742";
  let token = "";
  let actor = "human";
  let section = "";
  if (!toml) return { baseUrl, token, actor };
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
    } else if (section === "board") {
      if (key === "human_actor" && val) actor = val;
    }
  }
  return { baseUrl, token, actor };
}

function formatAge(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function statusDotColor(t, thread) {
  if (thread.status === "held" || thread.status === "failed") return t.blocked;
  if (thread.kind === "proposal" && thread.status === "open") return t.working;
  if (thread.status === "claimed") return t.accent;
  if (thread.status === "ready" || thread.status === "completed") return t.done;
  return t.dim;
}

export default class TuiBridgeBoard extends View {
  init(_props, cx) {
    this.cfg = null;
    this.board = null;
    this.filter = "all"; // all | proposals | held | claimed | ready | <channel>
    this.selectedId = null;
    this.messagesByThread = {};
    this.busy = false;
    this.acting = false;
    this.showNewTask = false;
    this.error = null;

    this.replyInput = InputState.new({ placeholder: "Reply to thread…" });
    this.replyInput.on("change", (_e, cx) => cx.notify());
    this.newTaskInput = InputState.new({ placeholder: "New task title in #tasks…" });
    this.newTaskInput.on("change", (_e, cx) => cx.notify());

    if (checking()) return;
    this.load(cx);
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible !== false && !this.busy) this.load(cx);
    });
  }

  async ensureCfg() {
    if (!this.cfg) {
      const raw = await readTextFile(`${home()}/.config/tui-bridge/config.toml`).catch(() => null);
      this.cfg = parseBridgeConfig(raw);
    }
    return this.cfg;
  }

  load(cx) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const cfg = await this.ensureCfg();
        const headers = {};
        if (cfg.token) headers["Authorization"] = `Bearer ${cfg.token}`;
        const res = await fetch(`${cfg.baseUrl}/api/snapshot`, { headers });
        if (!res.ok) {
          this.error = `Hub HTTP ${res.status}`;
        } else {
          const snap = await res.json();
          this.board = snap.board ?? null;
          this.error = null;
          if (this.selectedId) {
            await this.fetchThreadMessages(this.selectedId);
          }
        }
      } catch {
        this.error = "TUI Bridge daemon offline";
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  async fetchThreadMessages(threadId) {
    try {
      const cfg = await this.ensureCfg();
      const headers = { "Content-Type": "application/json" };
      if (cfg.token) headers["Authorization"] = `Bearer ${cfg.token}`;
      const res = await fetch(`${cfg.baseUrl}/api/board/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({ actionId: "read_thread", args: { threadId } }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json.ok && Array.isArray(json.data?.messages)) {
          this.messagesByThread[threadId] = json.data.messages;
        }
      }
    } catch {
      // ignore
    }
  }

  boardAction(actionId, args, cx, opts = {}) {
    if (this.acting) return;
    this.acting = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const cfg = await this.ensureCfg();
        const headers = { "Content-Type": "application/json" };
        if (cfg.token) headers["Authorization"] = `Bearer ${cfg.token}`;
        const res = await fetch(`${cfg.baseUrl}/api/board/action`, {
          method: "POST",
          headers,
          body: JSON.stringify({ actionId, args: { actor: cfg.actor, ...args } }),
        });
        const json = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
        if (json.ok) {
          notify({ title: "Board", body: json.message || actionId, level: "success" });
          if (opts.clearReply) this.replyInput.set_value("");
          if (opts.clearNewTask) {
            this.newTaskInput.set_value("");
            this.showNewTask = false;
          }
          if (this.selectedId) await this.fetchThreadMessages(this.selectedId);
          await this.refreshNow();
        } else {
          notify({ title: "Board", body: json.message || "Action failed", level: "warning" });
        }
      } catch {
        notify({ title: "Board", body: "Could not reach TUI Bridge Hub", level: "error" });
      } finally {
        this.acting = false;
        cx.notify();
      }
    });
  }

  async refreshNow() {
    try {
      const cfg = await this.ensureCfg();
      const headers = {};
      if (cfg.token) headers["Authorization"] = `Bearer ${cfg.token}`;
      const res = await fetch(`${cfg.baseUrl}/api/snapshot`, { headers });
      if (res.ok) {
        const snap = await res.json();
        this.board = snap.board ?? null;
      }
    } catch {
      // ignore
    }
  }

  filteredThreads() {
    const all = this.board?.threads ?? [];
    if (this.filter === "all") return all;
    if (this.filter === "proposals") return all.filter((th) => th.kind === "proposal" && th.status === "open");
    if (this.filter === "held") return all.filter((th) => th.status === "held");
    if (this.filter === "claimed") return all.filter((th) => th.status === "claimed");
    if (this.filter === "ready") return all.filter((th) => th.kind === "task" && th.status === "ready");
    return all.filter((th) => th.channel === this.filter);
  }

  renderHeader(t) {
    const p = props();
    const isOverlay = Boolean(p?.overlay);
    const backend = this.board?.backendActive === "xor" ? "XOR sync" : "SQLite";
    const hdr = h_flex()
      .h(40)
      .flex_none()
      .px(12)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome);

    hdr.child(
      div()
        .text_size(12.5)
        .text_color(t.foreground)
        .child("BOARD"),
    );
    hdr.child(
      div()
        .px(6)
        .py(1)
        .rounded(4)
        .bg(t.raised)
        .text_size(10.2)
        .text_color(this.board?.backendActive === "xor" ? t.accent : t.muted)
        .child(backend),
    );
    hdr.child(div().flex_1());

    const hdrBtn = (id, label, color, onClick) =>
      div()
        .id(id)
        .px(8)
        .py(3)
        .rounded(6)
        .bg(t.raised)
        .border_1()
        .border_color(t.border)
        .text_size(11)
        .text_color(color)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          e.stop_propagation?.();
          onClick(cx);
        })
        .child(label);

    hdr.child(
      hdrBtn("tb-board-new", this.showNewTask ? "Cancel" : "+ Task", t.accent, (cx) => {
        this.showNewTask = !this.showNewTask;
        cx.notify();
      }),
    );

    if (this.board?.backendActive === "xor") {
      hdr.child(
        hdrBtn("tb-board-sync", "Sync", t.muted, (cx) => {
          this.boardAction("sync", {}, cx);
        }),
      );
    }

    if (isOverlay) {
      hdr.child(
        hdrBtn("tb-board-close", "Close", t.muted, () => {
          closeOverlay(p.overlay);
        }),
      );
    }

    return hdr;
  }

  renderFilters(t) {
    const all = this.board?.threads ?? [];
    const propCnt = all.filter((th) => th.kind === "proposal" && th.status === "open").length;
    const heldCnt = all.filter((th) => th.status === "held").length;
    const readyCnt = all.filter((th) => th.kind === "task" && th.status === "ready").length;
    const claimedCnt = all.filter((th) => th.status === "claimed").length;

    const chips = [
      { id: "all", label: `All (${all.length})` },
      { id: "proposals", label: propCnt > 0 ? `Proposals (${propCnt})` : "Proposals" },
      { id: "held", label: heldCnt > 0 ? `Held (${heldCnt})` : "Held" },
      { id: "claimed", label: claimedCnt > 0 ? `Claimed (${claimedCnt})` : "Claimed" },
      { id: "ready", label: readyCnt > 0 ? `Ready (${readyCnt})` : "Ready" },
    ];
    for (const ch of (this.board?.channels ?? []).slice(0, 4)) {
      chips.push({ id: ch.name, label: `#${ch.name}` });
    }

    const bar = h_flex()
      .flex_none()
      .flex_wrap()
      .px(10)
      .py(7)
      .gap(4)
      .border_b(1)
      .border_color(t.border)
      .bg(t.background);

    for (const c of chips) {
      const active = this.filter === c.id;
      bar.child(
        div()
          .id(`tb-bf-${c.id}`)
          .px(7)
          .py(2)
          .rounded(5)
          .bg(active ? t.selected : t.raised)
          .text_size(10.8)
          .text_color(active ? t.foreground : t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((e, cx) => {
            e.stop_propagation?.();
            this.filter = c.id;
            this.selectedId = null;
            cx.notify();
          })
          .child(c.label),
      );
    }
    return bar;
  }

  renderNewTaskBar(t) {
    const box = h_flex()
      .flex_none()
      .px(10)
      .py(8)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome);

    box.child(
      Input.new(this.newTaskInput)
        .id("tb-new-task-input")
        .flex_1()
        .min_w(0)
        .h(30)
        .px(8)
        .rounded(6)
        .bg(t.input)
        .border_1()
        .border_color(t.border)
        .text_size(12)
        .text_color(t.foreground),
    );

    box.child(
      div()
        .id("tb-new-task-submit")
        .px(10)
        .py(5)
        .rounded(6)
        .bg(t.solid)
        .text_size(11.5)
        .text_color(t.solid_foreground)
        .cursor_pointer()
        .on_click((e, cx) => {
          e.stop_propagation?.();
          const title = (this.newTaskInput.value?.() || "").trim();
          if (!title) return;
          const targetChannel =
            !["all", "proposals", "held", "claimed", "ready"].includes(this.filter)
              ? this.filter
              : "tasks";
          this.boardAction("post", { channel: targetChannel, title, body: title, kind: "task" }, cx, {
            clearNewTask: true,
          });
        })
        .child("Create"),
    );
    return box;
  }

  renderList(t) {
    const list = v_flex()
      .id("tb-board-list")
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .p(8)
      .gap(4);

    if (this.error) {
      list.child(div().p(10).text_size(12).text_color(t.blocked).child(this.error));
      return list;
    }

    const threads = this.filteredThreads();
    if (threads.length === 0) {
      list.child(
        div()
          .p(12)
          .text_size(12)
          .text_color(t.dim)
          .child("No threads in this filter."),
      );
      return list;
    }

    for (const th of threads) {
      const card = v_flex()
        .id(`tb-th-${th.id}`)
        .p(9)
        .gap(4)
        .rounded(8)
        .bg(t.raised)
        .border_1()
        .border_color(t.border)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          e.stop_propagation?.();
          this.selectedId = th.id;
          cx.spawn(async (cx) => {
            await this.fetchThreadMessages(th.id);
            cx.notify();
          });
          cx.notify();
        });

      card.child(
        h_flex()
          .gap(7)
          .items_start()
          .child(div().size(7).mt(5).rounded(4).bg(statusDotColor(t, th)).flex_none())
          .child(
            div()
              .flex_1()
              .min_w(0)
              .text_size(12.4)
              .text_color(t.foreground)
              .child(th.title),
          )
          .child(
            div()
              .flex_none()
              .mt(2)
              .text_size(10.5)
              .text_color(t.dim)
              .child(formatAge(th.updatedAt)),
          ),
      );

      const labels = Object.entries(th.labels || {})
        .slice(0, 3)
        .map(([k, v]) => `${k}=${v}`)
        .join("  ");
      const meta = [
        `#${th.channel}`,
        th.status.toUpperCase(),
        th.claimedBy ? `by ${th.claimedBy}` : th.assignee ? `→${th.assignee}` : th.author,
        labels,
      ]
        .filter(Boolean)
        .join(" · ");

      card.child(
        div()
          .pl(13)
          .text_size(10.8)
          .text_color(t.muted)
          .child(meta),
      );

      if (th.latestMessage?.body) {
        card.child(
          div()
            .pl(13)
            .text_size(11.4)
            .text_color(t.dim)
            .child(th.latestMessage.body.replace(/\s+/g, " ").slice(0, 110)),
        );
      }

      list.child(card);
    }

    return list;
  }

  renderDetail(t, th) {
    const wrap = v_flex().id("tb-board-detail").flex_1().min_h(0);

    // Back + title bar
    wrap.child(
      h_flex()
        .flex_none()
        .px(10)
        .py(8)
        .gap(8)
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .child(
          div()
            .id("tb-detail-back")
            .px(7)
            .py(2)
            .rounded(5)
            .bg(t.raised)
            .text_size(11)
            .text_color(t.muted)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((e, cx) => {
              e.stop_propagation?.();
              this.selectedId = null;
              cx.notify();
            })
            .child("← Back"),
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .text_size(12.6)
            .text_color(t.foreground)
            .child(th.title),
        )
        .child(
          div()
            .text_size(10.5)
            .text_color(t.dim)
            .child(th.id),
        ),
    );

    // Action strip
    const actBar = h_flex()
      .flex_none()
      .flex_wrap()
      .px(10)
      .py(6)
      .gap(5)
      .border_b(1)
      .border_color(t.border)
      .bg(t.chrome);

    const actBtn = (id, label, color, onClick) =>
      div()
        .id(id)
        .px(8)
        .py(3)
        .rounded(5)
        .bg(t.raised)
        .border_1()
        .border_color(t.border)
        .text_size(11)
        .text_color(color)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((e, cx) => {
          e.stop_propagation?.();
          onClick(cx);
        })
        .child(label);

    if (th.kind === "proposal" && th.status === "open") {
      actBar.child(
        actBtn("tb-act-approve", "Approve → Task", t.done, (cx) => {
          this.boardAction("approve", { threadId: th.id, targetChannel: "tasks" }, cx);
        }),
      );
    } else if (th.status !== "completed") {
      actBar.child(
        actBtn("tb-act-done", "Mark Done", t.done, (cx) => {
          this.boardAction("complete", { threadId: th.id, summary: "Completed from Herdr" }, cx);
        }),
      );
      if (th.status !== "held") {
        actBar.child(
          actBtn("tb-act-hold", "Hold", t.working, (cx) => {
            this.boardAction("hold", { threadId: th.id }, cx);
          }),
        );
      } else {
        actBar.child(
          actBtn("tb-act-reopen", "Reopen", t.accent, (cx) => {
            this.boardAction("reopen", { threadId: th.id }, cx);
          }),
        );
      }
    }

    const boundTerm = th.labels?.herdr_terminal;
    if (boundTerm) {
      actBar.child(
        actBtn("tb-act-focus-hc", `Focus ${boundTerm}`, t.accent, () => {
          run("agent.focus", { terminal: boundTerm });
        }),
      );
    } else if (th.status !== "completed" && th.status !== "canceled") {
      actBar.child(
        actBtn("tb-act-spawn-hc", "Spawn in Herdr", t.accent, (cx) => {
          this.boardAction("spawn_herdr", { threadId: th.id, command: "claude" }, cx);
        }),
      );
    }

    wrap.child(actBar);

    // Scrollable messages
    const msgs = this.messagesByThread[th.id] ?? (th.latestMessage ? [th.latestMessage] : []);
    const scroll = v_flex()
      .id(`tb-msgs-${th.id}`)
      .flex_1()
      .min_h(0)
      .overflow_y_scrollbar()
      .p(10)
      .gap(8);

    for (const m of msgs) {
      scroll.child(
        v_flex()
          .p(9)
          .gap(4)
          .rounded(7)
          .bg(t.raised)
          .border_1()
          .border_color(t.border)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(div().text_size(11.4).text_color(t.accent).child(m.author || "agent"))
              .child(div().flex_1())
              .child(div().text_size(10.4).text_color(t.dim).child(formatAge(m.createdAt))),
          )
          .child(div().text_size(12).text_color(t.foreground).child(m.body || "")),
      );
    }

    wrap.child(scroll);

    // Inline reply composer
    const composer = h_flex()
      .flex_none()
      .p(8)
      .gap(6)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .bg(t.chrome);

    composer.child(
      Input.new(this.replyInput)
        .id("tb-reply-input")
        .flex_1()
        .min_w(0)
        .h(30)
        .px(8)
        .rounded(6)
        .bg(t.input)
        .border_1()
        .border_color(t.border)
        .text_size(12)
        .text_color(t.foreground),
    );

    composer.child(
      div()
        .id("tb-reply-send")
        .px(10)
        .py(5)
        .rounded(6)
        .bg(t.solid)
        .text_size(11.5)
        .text_color(t.solid_foreground)
        .cursor_pointer()
        .on_click((e, cx) => {
          e.stop_propagation?.();
          const body = (this.replyInput.value?.() || "").trim();
          if (!body) return;
          this.boardAction("reply", { threadId: th.id, body }, cx, { clearReply: true });
        })
        .child(this.acting ? "…" : "Reply"),
    );

    wrap.child(composer);
    return wrap;
  }

  render() {
    const t = theme();
    const root = v_flex()
      .id("tb-board-root")
      .size_full()
      .min_w(0)
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground);

    root.child(this.renderHeader(t));
    if (this.showNewTask) root.child(this.renderNewTaskBar(t));

    const selected = this.selectedId
      ? (this.board?.threads ?? []).find((th) => th.id === this.selectedId) ?? null
      : null;

    if (selected) {
      root.child(this.renderDetail(t, selected));
    } else {
      root.child(this.renderFilters(t));
      root.child(this.renderList(t));
    }

    return root;
  }
}
