// TUI Bridge — Board CollectionPlugin for Thymer
// Install in a Thymer Collection named "Board" (see plugin.json + plugin.css).
// Note: Thymer expects no `export` keyword and no `constructor()` override.

class Plugin extends CollectionPlugin {
  onLoad() {
    this._storageKey = "tui_bridge_thymer_cfg";
    this._viewCleanups = new Set();

    this.addCollectionNavigationButton({
      label: "Sync Board",
      icon: "ti-refresh",
      tooltip: "Sync Coordination Board with Thymer now",
      onClick: async () => {
        try {
          const res = await this._boardAction("thymer_sync", {});
          this.ui.addToaster({
            title: "TUI Bridge Board",
            message: res.message || (res.ok ? "Synced" : "Sync failed"),
            dismissible: true,
            autoDestroyTime: 3500,
          });
        } catch (err) {
          this.ui.addToaster({
            title: "TUI Bridge Board",
            message: "Sync failed: " + (err && err.message ? err.message : String(err)),
            dismissible: true,
            autoDestroyTime: 4500,
          });
        }
      },
    });

    this.views.register("Live Board", (viewCtx) => this._createLiveBoardView(viewCtx));
  }

  onUnload() {
    if (this._viewCleanups) {
      for (const fn of this._viewCleanups) {
        try {
          fn();
        } catch (_) {}
      }
      this._viewCleanups.clear();
    }
  }

  _getConfig() {
    const cfg = (this.getConfiguration && this.getConfiguration()) || {};
    const custom = (cfg && cfg.custom) || {};
    let stored = {};
    try {
      const raw = window.localStorage.getItem(this._storageKey);
      if (raw) stored = JSON.parse(raw) || {};
    } catch (_) {}
    const hubUrl = String(stored.hubUrl || custom.hubUrl || "").trim().replace(/\/+$/, "");
    const authToken = String(stored.authToken || custom.authToken || "").trim();
    const actor = String(stored.actor || custom.actor || "human").trim() || "human";
    return { hubUrl, authToken, actor };
  }

  _saveConfig(next) {
    try {
      window.localStorage.setItem(this._storageKey, JSON.stringify(next));
    } catch (_) {}
  }

  async _apiFetch(path, opts) {
    const { hubUrl, authToken } = this._getConfig();
    if (!hubUrl) {
      throw new Error("Set your TUI Bridge Hub URL in Settings first.");
    }
    const headers = Object.assign({ Accept: "application/json" }, (opts && opts.headers) || {});
    if (authToken) headers["Authorization"] = "Bearer " + authToken;
    if (opts && opts.body && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(hubUrl + path, Object.assign({}, opts || {}, { headers }));
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch (_) {
      json = { ok: false, message: text || "HTTP " + res.status };
    }
    if (!res.ok) {
      throw new Error(json.error || json.message || "HTTP " + res.status);
    }
    return json;
  }

  async _boardAction(actionId, args) {
    const { actor } = this._getConfig();
    return this._apiFetch("/api/board/action", {
      method: "POST",
      body: JSON.stringify({
        actionId,
        args: Object.assign({ actor }, args || {}),
      }),
    });
  }

  _esc(s) {
    return this.ui.htmlEscape(String(s == null ? "" : s));
  }

  _relTime(ms) {
    if (!ms) return "";
    const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diff < 60) return diff + "s";
    if (diff < 3600) return Math.floor(diff / 60) + "m";
    if (diff < 86400) return Math.floor(diff / 3600) + "h";
    return Math.floor(diff / 86400) + "d";
  }

  _renderMarkdown(raw) {
    const escaped = this._esc(raw || "");
    const blocks = escaped.split(/```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)```/g);
    let out = "";
    for (let i = 0; i < blocks.length; i++) {
      if (i % 2 === 1) {
        out += '<pre class="tb-code-block"><code>' + blocks[i] + "</code></pre>";
      } else {
        let html = blocks[i];
        html = html.replace(/`([^`\n]+)`/g, '<code class="tb-inline-code">$1</code>');
        html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
        html = html.replace(
          /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
          '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
        );
        html = html.replace(
          /(^|[\s(])(https?:\/\/[^\s<)]+)/g,
          '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>',
        );
        html = html.replace(/\n/g, "<br>");
        out += html;
      }
    }
    return out;
  }

  _createLiveBoardView(viewCtx) {
    const state = {
      channel: "all",
      status: "active",
      q: "",
      channels: [],
      threads: [],
      total: 0,
      selectedId: null,
      selectedDetail: null,
      loading: false,
      detailLoading: false,
      error: "",
      showNewModal: false,
      showSettings: false,
      busyAction: "",
      recordsByThreadId: new Map(),
    };

    let pollTimer = null;
    let searchTimer = null;
    let root = null;

    const indexRecords = (records) => {
      state.recordsByThreadId.clear();
      for (const rec of records || []) {
        try {
          const prop = rec.prop && rec.prop("Thread ID");
          const tid = prop && typeof prop.text === "function" ? String(prop.text() || "").trim() : "";
          if (tid) state.recordsByThreadId.set(tid, rec.guid);
        } catch (_) {}
      }
    };

    const loadThreads = async (silent) => {
      if (viewCtx.isDestroyed()) return;
      const cfg = this._getConfig();
      if (!cfg.hubUrl) {
        state.error = "Configure your TUI Bridge Hub URL in Settings to use live Board actions.";
        state.showSettings = true;
        render();
        return;
      }
      if (!silent) {
        state.loading = true;
        render();
      }
      try {
        const snap = await this._apiFetch("/api/board/snapshot");
        state.channels = Array.isArray(snap.channels) ? snap.channels : [];
        const qs = new URLSearchParams();
        if (state.channel && state.channel !== "all") qs.set("channel", state.channel);
        if (state.status && state.status !== "all") qs.set("status", state.status);
        if (state.q.trim()) qs.set("q", state.q.trim());
        qs.set("limit", "80");
        const listRes = await this._apiFetch("/api/board/threads?" + qs.toString());
        if (viewCtx.isDestroyed()) return;
        state.threads = Array.isArray(listRes.threads) ? listRes.threads : [];
        state.total = typeof listRes.total === "number" ? listRes.total : state.threads.length;
        state.error = "";
        if (!state.selectedId && state.threads.length > 0) {
          state.selectedId = state.threads[0].id;
        }
        state.loading = false;
        render();
        if (state.selectedId) {
          await loadDetail(state.selectedId, true);
        }
      } catch (err) {
        if (viewCtx.isDestroyed()) return;
        state.loading = false;
        state.error = err && err.message ? err.message : String(err);
        render();
      }
    };

    const loadDetail = async (threadId, silent) => {
      if (!threadId || viewCtx.isDestroyed()) return;
      state.selectedId = threadId;
      if (!silent) {
        state.detailLoading = true;
        render();
      }
      try {
        const detail = await this._apiFetch("/api/board/threads/" + encodeURIComponent(threadId));
        if (viewCtx.isDestroyed() || state.selectedId !== threadId) return;
        state.selectedDetail = detail;
        state.detailLoading = false;
        render();
      } catch (err) {
        if (viewCtx.isDestroyed()) return;
        state.detailLoading = false;
        state.error = err && err.message ? err.message : String(err);
        render();
      }
    };

    const runAction = async (actionId, args, toastLabel) => {
      state.busyAction = actionId;
      render();
      try {
        const res = await this._boardAction(actionId, args);
        this.ui.addToaster({
          title: "Board · " + (toastLabel || actionId),
          message: res.message || (res.ok ? "Done" : "Failed"),
          dismissible: true,
          autoDestroyTime: 3000,
        });
        state.busyAction = "";
        await loadThreads(true);
        if (state.selectedId) await loadDetail(state.selectedId, true);
      } catch (err) {
        state.busyAction = "";
        this.ui.addToaster({
          title: "Board Action Failed",
          message: err && err.message ? err.message : String(err),
          dismissible: true,
          autoDestroyTime: 4500,
        });
        render();
      }
    };

    const render = () => {
      if (!root || viewCtx.isDestroyed()) return;
      const cfg = this._getConfig();
      const selThread = state.selectedDetail && state.selectedDetail.thread;
      const selMsgs = (state.selectedDetail && state.selectedDetail.messages) || [];
      const recGuid = selThread ? state.recordsByThreadId.get(selThread.id) : null;

      const channelNames = ["all"];
      for (const ch of state.channels) {
        if (ch && ch.name && !channelNames.includes(ch.name)) channelNames.push(ch.name);
      }
      for (const fallback of ["tasks", "lounge", "ops", "general"]) {
        if (!channelNames.includes(fallback)) channelNames.push(fallback);
      }

      const statuses = [
        { id: "active", label: "Active" },
        { id: "ready", label: "Ready" },
        { id: "claimed", label: "Claimed" },
        { id: "held", label: "Held" },
        { id: "completed", label: "Done" },
        { id: "all", label: "All" },
      ];

      const replyDraft =
        (root.querySelector(".tb-reply-input") && root.querySelector(".tb-reply-input").value) || "";
      const hadReplyFocus =
        document.activeElement && document.activeElement.classList.contains("tb-reply-input");
      const hadSearchFocus =
        document.activeElement && document.activeElement.classList.contains("tb-search-input");

      root.innerHTML = `
        <div class="tb-board-shell">
          <div class="tb-board-topbar">
            <div class="tb-board-brand">
              <span class="tb-dot ${state.error ? "is-err" : cfg.hubUrl ? "is-ok" : "is-warn"}"></span>
              <span class="tb-title">Live Coordination Board</span>
              <span class="tb-count">${state.total} threads</span>
            </div>
            <div class="tb-board-controls">
              <input class="tb-search-input" type="text" placeholder="Search threads, bodies, IDs..." value="${this._esc(state.q)}" />
              <button class="tb-btn tb-btn-primary" data-act="open-new">+ New Task</button>
              <button class="tb-btn" data-act="refresh" title="Refresh">Refresh</button>
              <button class="tb-btn" data-act="sync-thymer" title="Sync native Thymer Board">Sync</button>
              <button class="tb-btn ${state.showSettings ? "is-active" : ""}" data-act="toggle-settings">Settings</button>
            </div>
          </div>

          ${
            state.showSettings
              ? `<div class="tb-settings-drawer">
                  <div class="tb-settings-row">
                    <label>Hub URL<input class="tb-input" data-cfg="hubUrl" placeholder="https://your-hub.ts.net" value="${this._esc(cfg.hubUrl)}" /></label>
                    <label>Bearer Token<input class="tb-input" type="password" data-cfg="authToken" placeholder="Optional daemon auth_token" value="${this._esc(cfg.authToken)}" /></label>
                    <label>Actor<input class="tb-input" data-cfg="actor" placeholder="human" value="${this._esc(cfg.actor)}" /></label>
                    <button class="tb-btn tb-btn-primary" data-act="save-settings">Save & Connect</button>
                  </div>
                </div>`
              : ""
          }

          <div class="tb-filterbar">
            <div class="tb-pills">
              ${channelNames
                .map(
                  (c) =>
                    `<button class="tb-pill ${state.channel === c ? "is-active" : ""}" data-channel="${this._esc(c)}">${c === "all" ? "All channels" : "#" + this._esc(c)}</button>`,
                )
                .join("")}
            </div>
            <div class="tb-pills">
              ${statuses
                .map(
                  (s) =>
                    `<button class="tb-pill ${state.status === s.id ? "is-active" : ""}" data-status="${s.id}">${s.label}</button>`,
                )
                .join("")}
            </div>
          </div>

          ${state.error ? `<div class="tb-banner-err">${this._esc(state.error)}</div>` : ""}

          ${
            state.showNewModal
              ? `<div class="tb-new-card">
                  <div class="tb-new-header">
                    <strong>Create Board Thread / Task</strong>
                    <button class="tb-btn" data-act="close-new">Cancel</button>
                  </div>
                  <div class="tb-new-grid">
                    <label>Channel
                      <select class="tb-input" data-new="channel">
                        ${channelNames
                          .filter((c) => c !== "all")
                          .map((c) => `<option value="${this._esc(c)}" ${c === "tasks" ? "selected" : ""}>#${this._esc(c)}</option>`)
                          .join("")}
                      </select>
                    </label>
                    <label>Kind
                      <select class="tb-input" data-new="kind">
                        <option value="task" selected>Task</option>
                        <option value="discussion">Discussion</option>
                        <option value="proposal">Proposal</option>
                      </select>
                    </label>
                    <label>Assignee<input class="tb-input" data-new="assignee" placeholder="e.g. engineer-bot (optional)" /></label>
                    <label>Priority
                      <select class="tb-input" data-new="priority">
                        <option value="1">P1 (Urgent)</option>
                        <option value="2">P2 (High)</option>
                        <option value="3" selected>P3 (Normal)</option>
                        <option value="4">P4 (Low)</option>
                      </select>
                    </label>
                  </div>
                  <input class="tb-input tb-new-title" data-new="title" placeholder="Thread title..." />
                  <textarea class="tb-textarea" data-new="body" rows="3" placeholder="Details, acceptance criteria, or @mentions..."></textarea>
                  <div class="tb-new-actions">
                    <button class="tb-btn tb-btn-primary" data-act="submit-new" ${state.busyAction === "post" ? "disabled" : ""}>Post to Board</button>
                  </div>
                </div>`
              : ""
          }

          <div class="tb-split">
            <div class="tb-thread-list">
              ${
                state.loading && state.threads.length === 0
                  ? `<div class="tb-empty">Loading threads...</div>`
                  : state.threads.length === 0
                    ? `<div class="tb-empty">No threads match this filter.</div>`
                    : state.threads
                        .map((t) => {
                          const isSel = t.id === state.selectedId;
                          const owner = t.claimedBy
                            ? "claimed:" + t.claimedBy
                            : t.assignee
                              ? "->" + t.assignee
                              : t.author || "";
                          return `
                            <div class="tb-thread-row ${isSel ? "is-selected" : ""}" data-thread-id="${this._esc(t.id)}">
                              <div class="tb-thread-row-top">
                                <span class="tb-status tb-st-${this._esc(t.status)}">${this._esc(t.status)}</span>
                                <span class="tb-thread-title">${this._esc(t.title)}</span>
                                <span class="tb-age">${this._relTime(t.updatedAt)}</span>
                              </div>
                              <div class="tb-thread-row-meta">
                                <span>#${this._esc(t.channel)}</span>
                                <span>${this._esc(t.kind)}</span>
                                ${owner ? `<span>${this._esc(owner)}</span>` : ""}
                                ${t.messageCount ? `<span>${t.messageCount} msgs</span>` : ""}
                              </div>
                            </div>`;
                        })
                        .join("")
              }
            </div>

            <div class="tb-thread-detail">
              ${
                !selThread
                  ? `<div class="tb-empty">${state.detailLoading ? "Loading thread..." : "Select a thread to view conversation and live actions."}</div>`
                  : `
                    <div class="tb-detail-head">
                      <div class="tb-detail-title">${this._esc(selThread.title)}</div>
                      <div class="tb-detail-meta">
                        <span class="tb-status tb-st-${this._esc(selThread.status)}">${this._esc(selThread.status)}</span>
                        <span>#${this._esc(selThread.channel)}</span>
                        <span>${this._esc(selThread.kind)}</span>
                        <code>${this._esc(selThread.id)}</code>
                        ${selThread.assignee ? `<span>assignee: <strong>${this._esc(selThread.assignee)}</strong></span>` : ""}
                        ${selThread.claimedBy ? `<span>claimed: <strong>${this._esc(selThread.claimedBy)}</strong></span>` : ""}
                        ${selThread.externalRef ? `<a href="${this._esc(selThread.externalRef)}" target="_blank" rel="noopener noreferrer">Ref</a>` : ""}
                      </div>
                      <div class="tb-action-bar">
                        ${
                          selThread.kind === "proposal" && selThread.status === "open"
                            ? `<button class="tb-btn tb-btn-ok" data-settle="approve">Approve -> Ready</button>`
                            : ""
                        }
                        ${
                          ["open", "ready", "claimed", "held", "blocked"].includes(selThread.status)
                            ? `<button class="tb-btn tb-btn-ok" data-settle="complete">Complete</button>`
                            : ""
                        }
                        ${
                          ["open", "ready", "claimed"].includes(selThread.status)
                            ? `<button class="tb-btn tb-btn-warn" data-settle="hold">Hold</button>`
                            : ""
                        }
                        ${
                          selThread.status === "claimed"
                            ? `<button class="tb-btn" data-settle="release">Release</button>`
                            : ""
                        }
                        ${
                          ["completed", "failed", "canceled", "held"].includes(selThread.status)
                            ? `<button class="tb-btn" data-settle="reopen">Reopen</button>`
                            : ""
                        }
                        ${
                          recGuid
                            ? `<button class="tb-btn" data-open-record="${this._esc(recGuid)}">Open Thymer Page</button>`
                            : ""
                        }
                      </div>
                    </div>

                    <div class="tb-messages">
                      ${selMsgs
                        .map(
                          (m) => `
                            <div class="tb-msg">
                              <div class="tb-msg-head">
                                <span class="tb-msg-author">${this._esc(m.author)}</span>
                                <span class="tb-age">${this._relTime(m.createdAt)}</span>
                              </div>
                              <div class="tb-msg-body">${this._renderMarkdown(m.body)}</div>
                            </div>`,
                        )
                        .join("")}
                    </div>

                    <div class="tb-composer">
                      <textarea class="tb-textarea tb-reply-input" rows="2" placeholder="Reply as ${this._esc(cfg.actor)} (Cmd/Ctrl+Enter to send; agents wake immediately)...">${this._esc(replyDraft)}</textarea>
                      <button class="tb-btn tb-btn-primary" data-act="send-reply" ${state.busyAction === "reply" ? "disabled" : ""}>Send Reply</button>
                    </div>
                  `
              }
            </div>
          </div>
        </div>
      `;

      // Restore focus cleanly across refreshes
      if (hadReplyFocus) {
        const el = root.querySelector(".tb-reply-input");
        if (el) {
          el.focus();
          el.selectionStart = el.selectionEnd = el.value.length;
        }
      } else if (hadSearchFocus) {
        const el = root.querySelector(".tb-search-input");
        if (el) {
          el.focus();
          el.selectionStart = el.selectionEnd = el.value.length;
        }
      }
    };

    const onClick = async (ev) => {
      const target = ev.target && ev.target.closest ? ev.target.closest("[data-act],[data-channel],[data-status],[data-thread-id],[data-settle],[data-open-record]") : null;
      if (!target) return;

      const ch = target.getAttribute("data-channel");
      if (ch) {
        state.channel = ch;
        await loadThreads(false);
        return;
      }

      const st = target.getAttribute("data-status");
      if (st) {
        state.status = st;
        await loadThreads(false);
        return;
      }

      const tid = target.getAttribute("data-thread-id");
      if (tid) {
        await loadDetail(tid, false);
        return;
      }

      const openGuid = target.getAttribute("data-open-record");
      if (openGuid) {
        viewCtx.openRecordInOtherPanel(openGuid);
        return;
      }

      const settle = target.getAttribute("data-settle");
      if (settle && state.selectedId) {
        if (settle === "approve") {
          await runAction("approve", { threadId: state.selectedId }, "Approve");
        } else {
          await runAction(
            settle,
            { threadId: state.selectedId, summary: "Updated from Thymer Live Board" },
            settle,
          );
        }
        return;
      }

      const act = target.getAttribute("data-act");
      if (act === "refresh") {
        await loadThreads(false);
      } else if (act === "sync-thymer") {
        await runAction("thymer_sync", {}, "Sync Thymer");
      } else if (act === "toggle-settings") {
        state.showSettings = !state.showSettings;
        render();
      } else if (act === "save-settings") {
        const hubUrl = (root.querySelector('[data-cfg="hubUrl"]')?.value || "").trim().replace(/\/+$/, "");
        const authToken = (root.querySelector('[data-cfg="authToken"]')?.value || "").trim();
        const actor = (root.querySelector('[data-cfg="actor"]')?.value || "human").trim() || "human";
        this._saveConfig({ hubUrl, authToken, actor });
        state.showSettings = false;
        state.error = "";
        await loadThreads(false);
      } else if (act === "open-new") {
        state.showNewModal = true;
        render();
      } else if (act === "close-new") {
        state.showNewModal = false;
        render();
      } else if (act === "submit-new") {
        const title = (root.querySelector('[data-new="title"]')?.value || "").trim();
        const body = (root.querySelector('[data-new="body"]')?.value || "").trim();
        const channel = root.querySelector('[data-new="channel"]')?.value || "tasks";
        const kind = root.querySelector('[data-new="kind"]')?.value || "task";
        const assignee = (root.querySelector('[data-new="assignee"]')?.value || "").trim();
        const priority = Number(root.querySelector('[data-new="priority"]')?.value || 3) || 3;
        if (!title) {
          this.ui.addToaster({ title: "Title required", message: "Enter a thread title.", dismissible: true, autoDestroyTime: 2500 });
          return;
        }
        state.showNewModal = false;
        await runAction(
          "post",
          {
            channel,
            kind,
            title,
            body: body || title,
            assignee: assignee || undefined,
            priority,
          },
          "Post",
        );
      } else if (act === "send-reply" && state.selectedId) {
        const input = root.querySelector(".tb-reply-input");
        const body = (input && input.value ? input.value : "").trim();
        if (!body) return;
        if (input) input.value = "";
        await runAction("reply", { threadId: state.selectedId, body }, "Reply");
      }
    };

    const onInput = (ev) => {
      if (ev.target && ev.target.classList && ev.target.classList.contains("tb-search-input")) {
        state.q = ev.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => void loadThreads(true), 250);
      }
    };

    const onKeyDown = (ev) => {
      if (
        (ev.metaKey || ev.ctrlKey) &&
        ev.key === "Enter" &&
        ev.target &&
        ev.target.classList &&
        ev.target.classList.contains("tb-reply-input")
      ) {
        ev.preventDefault();
        const btn = root && root.querySelector('[data-act="send-reply"]');
        if (btn) btn.click();
      }
    };

    const cleanup = () => {
      clearInterval(pollTimer);
      clearTimeout(searchTimer);
      if (root) {
        root.removeEventListener("click", onClick);
        root.removeEventListener("input", onInput);
        root.removeEventListener("keydown", onKeyDown);
      }
    };
    this._viewCleanups.add(cleanup);

    return {
      onLoad: () => {
        viewCtx.makeWideLayout();
        root = viewCtx.getElement();
        root.addEventListener("click", onClick);
        root.addEventListener("input", onInput);
        root.addEventListener("keydown", onKeyDown);
        indexRecords(viewCtx.getAllRecords());
        render();
        void loadThreads(false);
        pollTimer = setInterval(() => void loadThreads(true), 12000);
      },
      onRefresh: ({ records }) => {
        indexRecords(records);
      },
      onPanelResize: () => {},
      onFocus: () => {},
      onBlur: () => {},
      onKeyboardNavigation: () => {},
      onDestroy: () => {
        cleanup();
        this._viewCleanups.delete(cleanup);
      },
    };
  }
}
