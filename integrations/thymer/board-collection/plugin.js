// TUI Bridge — Board CollectionPlugin for Thymer
// Features:
//  - Per-record Board page controls (Reply, Approve/Complete, Hold, Open in T3 Code, Sync)
//  - Custom View "Live Board": full split-pane Coordination Board with instant live actions
//  - Custom View "Mobile Triage": thumb-friendly triage for Held, Proposals, Ready, T3 Review/Blocked & Attention
// Note: Thymer expects no `export` keyword and no `constructor()` override.

class Plugin extends CollectionPlugin {
  onLoad() {
    this._storageKey = "tui_bridge_thymer_cfg";
    this._viewCleanups = new Set();

    // Per-record & collection navigation buttons
    this.addCollectionNavigationButton({
      label: "Reply",
      icon: "ti-message-reply",
      tooltip: "Post a live reply to this Board thread (wakes agents immediately)",
      onClick: ({ record }) => this._openRecordReplyModal(record),
    });

    this.addCollectionNavigationButton({
      label: "Complete",
      icon: "ti-check",
      tooltip: "Settle this Board thread as Completed (or Approve if open Proposal)",
      onClick: async ({ record }) => {
        const tid = this._recordThreadId(record);
        if (!tid) {
          this.ui.addToaster({ title: "Open a Board thread page first", message: "No Thread ID found on current view.", dismissible: true, autoDestroyTime: 3000 });
          return;
        }
        const kind = this._recordPropText(record, "Kind").toLowerCase();
        const st = this._recordPropText(record, "Status").toLowerCase();
        const act = kind === "proposal" && st === "open" ? "approve" : "complete";
        await this._quickSettleFromNav(tid, act);
      },
    });

    this.addCollectionNavigationButton({
      label: "Hold",
      icon: "ti-hand-stop",
      tooltip: "Place this Board thread on Hold",
      onClick: async ({ record }) => {
        const tid = this._recordThreadId(record);
        if (!tid) return;
        await this._quickSettleFromNav(tid, "hold");
      },
    });

    this.addCollectionNavigationButton({
      label: "Open in T3",
      icon: "ti-terminal-2",
      tooltip: "Jump to the linked T3 Code thread (if active/recent)",
      onClick: async ({ record }) => {
        const tid = this._recordThreadId(record);
        const title = record && typeof record.getName === "function" ? record.getName() : "";
        await this._openLinkedT3(tid, title);
      },
    });

    this.addCollectionNavigationButton({
      label: "Sync",
      icon: "ti-refresh",
      tooltip: "Sync Coordination Board & Memory with Thymer now",
      onClick: async () => {
        try {
          const res = await this._boardAction("thymer_sync", {});
          this.ui.addToaster({
            title: "TUI Bridge Sync",
            message: res.message || (res.ok ? "Synced" : "Sync failed"),
            dismissible: true,
            autoDestroyTime: 3500,
          });
        } catch (err) {
          this.ui.addToaster({
            title: "TUI Bridge Sync",
            message: "Sync failed: " + (err && err.message ? err.message : String(err)),
            dismissible: true,
            autoDestroyTime: 4500,
          });
        }
      },
    });

    this.views.register("Live Board", (viewCtx) => this._createLiveBoardView(viewCtx));
    this.views.register("Mobile Triage", (viewCtx) => this._createMobileTriageView(viewCtx));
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
    const existing = document.getElementById("tb-reply-modal-overlay");
    if (existing) existing.remove();
  }

  _recordPropText(record, name) {
    if (!record) return "";
    try {
      const p = record.prop && record.prop(name);
      if (p) {
        if (typeof p.choiceLabel === "function" && p.choiceLabel()) return String(p.choiceLabel()).trim();
        if (typeof p.text === "function" && p.text()) return String(p.text()).trim();
      }
      if (typeof record.text === "function" && record.text(name)) return String(record.text(name)).trim();
    } catch (_) {}
    return "";
  }

  _recordThreadId(record) {
    return this._recordPropText(record, "Thread ID");
  }

  async _quickSettleFromNav(threadId, actionId) {
    try {
      const res = await this._boardAction(actionId, {
        threadId,
        summary: "Updated from Thymer Board page",
      });
      this.ui.addToaster({
        title: "Board · " + actionId,
        message: res.message || "Updated",
        dismissible: true,
        autoDestroyTime: 3000,
      });
    } catch (err) {
      this.ui.addToaster({
        title: "Board action failed",
        message: err && err.message ? err.message : String(err),
        dismissible: true,
        autoDestroyTime: 4500,
      });
    }
  }

  _openRecordReplyModal(record) {
    const tid = this._recordThreadId(record);
    if (!tid) {
      this.ui.addToaster({
        title: "Open a Board thread page",
        message: "Select a thread record first to post a reply.",
        dismissible: true,
        autoDestroyTime: 3000,
      });
      return;
    }
    const old = document.getElementById("tb-reply-modal-overlay");
    if (old) old.remove();

    const cfg = this._getConfig();
    const title = (record && typeof record.getName === "function" ? record.getName() : tid) || tid;
    const overlay = document.createElement("div");
    overlay.id = "tb-reply-modal-overlay";
    overlay.className = "tb-modal-overlay";
    overlay.innerHTML = `
      <div class="tb-modal-box">
        <div class="tb-modal-head">
          <strong>Reply to ${this._esc(title)}</strong>
          <button class="tb-btn" data-close="1">Close</button>
        </div>
        <div class="tb-modal-sub"><code>${this._esc(tid)}</code> · posting as <strong>${this._esc(cfg.actor)}</strong> (wakes agents immediately)</div>
        <textarea class="tb-textarea tb-modal-ta" rows="4" placeholder="Write your reply (Cmd/Ctrl+Enter to send)..."></textarea>
        <div class="tb-modal-foot">
          <button class="tb-btn" data-close="1">Cancel</button>
          <button class="tb-btn tb-btn-primary" data-send="1">Send Live Reply</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const ta = overlay.querySelector(".tb-modal-ta");
    if (ta) ta.focus();

    const close = () => overlay.remove();
    const send = async () => {
      const body = (ta && ta.value ? ta.value : "").trim();
      if (!body) return;
      const sendBtn = overlay.querySelector('[data-send="1"]');
      if (sendBtn) sendBtn.disabled = true;
      try {
        const res = await this._boardAction("reply", { threadId: tid, body });
        this.ui.addToaster({
          title: "Reply Posted",
          message: res.message || "Sent to Board",
          dismissible: true,
          autoDestroyTime: 3000,
        });
        close();
      } catch (err) {
        if (sendBtn) sendBtn.disabled = false;
        this.ui.addToaster({
          title: "Reply Failed",
          message: err && err.message ? err.message : String(err),
          dismissible: true,
          autoDestroyTime: 4500,
        });
      }
    };

    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay || ev.target.closest('[data-close="1"]')) close();
      else if (ev.target.closest('[data-send="1"]')) void send();
    });
    if (ta) {
      ta.addEventListener("keydown", (ev) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
          ev.preventDefault();
          void send();
        } else if (ev.key === "Escape") {
          close();
        }
      });
    }
  }

  async _openLinkedT3(threadId, fallbackTitle) {
    try {
      const snap = await this._apiFetch("/api/snapshot");
      const allAgents = [...(snap.agents || []), ...(snap.recentAgents || [])].filter((a) => a.kind === "t3");
      let threadDetail = null;
      if (threadId) {
        try {
          threadDetail = await this._apiFetch("/api/board/threads/" + encodeURIComponent(threadId));
        } catch (_) {}
      }
      const labels = (threadDetail && threadDetail.thread && threadDetail.thread.labels) || {};
      const linkedSession = labels.t3_thread || labels.session_id || "";
      const projectSlug = (labels.project || labels.product || "").toLowerCase();

      let match = null;
      if (linkedSession) {
        match = allAgents.find((a) => a.jump && a.jump.sessionId === linkedSession);
      }
      if (!match && projectSlug) {
        match = allAgents.find(
          (a) =>
            (a.workspace || "").toLowerCase().includes(projectSlug) ||
            (a.name || "").toLowerCase().includes(projectSlug),
        );
      }
      if (!match && fallbackTitle) {
        const words = fallbackTitle.toLowerCase().split(/\s+/).filter((w) => w.length > 4);
        match = allAgents.find((a) => words.some((w) => (a.name || "").toLowerCase().includes(w)));
      }

      if (!match || !match.jump || !match.jump.url) {
        this.ui.addToaster({
          title: "No Linked T3 Thread Found",
          message: "No active/recent T3 Code thread matched this Board item.",
          dismissible: true,
          autoDestroyTime: 3500,
        });
        return;
      }

      await this._openT3Agent(match);
    } catch (err) {
      this.ui.addToaster({
        title: "Open in T3 Failed",
        message: err && err.message ? err.message : String(err),
        dismissible: true,
        autoDestroyTime: 4000,
      });
    }
  }

  async _openT3Agent(agent) {
    if (!agent || !agent.jump || !agent.jump.url) return;
    try {
      await this._apiFetch("/api/action", {
        method: "POST",
        body: JSON.stringify({
          pluginId: "agents-t3",
          actionId: "open",
          host: agent.host,
          args: { url: agent.jump.url },
        }),
      });
      this.ui.addToaster({
        title: "Opened in T3 Code",
        message: `${agent.name} (${agent.host})`,
        dismissible: true,
        autoDestroyTime: 2500,
      });
    } catch (_) {
      window.open(agent.jump.url, "_blank", "noopener,noreferrer");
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
        const tid = this._recordThreadId(rec);
        if (tid) state.recordsByThreadId.set(tid, rec.guid);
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
                    <label>Assignee<input class="tb-input" data-new="assignee" placeholder="e.g. t3, grok-bot, devin" /></label>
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
                        <button class="tb-btn" data-act="open-t3">Open in T3</button>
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
      const target =
        ev.target && ev.target.closest
          ? ev.target.closest("[data-act],[data-channel],[data-status],[data-thread-id],[data-settle],[data-open-record]")
          : null;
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
      } else if (act === "open-t3" && state.selectedDetail && state.selectedDetail.thread) {
        await this._openLinkedT3(state.selectedDetail.thread.id, state.selectedDetail.thread.title);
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

  _createMobileTriageView(viewCtx) {
    const state = {
      snap: null,
      loading: false,
      error: "",
      expandedAgentId: null,
      replyTargetId: null,
      recordsByThreadId: new Map(),
    };
    let root = null;
    let timer = null;

    const indexRecords = (records) => {
      state.recordsByThreadId.clear();
      for (const rec of records || []) {
        const tid = this._recordThreadId(rec);
        if (tid) state.recordsByThreadId.set(tid, rec.guid);
      }
    };

    const load = async (silent) => {
      if (viewCtx.isDestroyed()) return;
      if (!silent) {
        state.loading = true;
        render();
      }
      try {
        state.snap = await this._apiFetch("/api/snapshot");
        state.error = "";
      } catch (err) {
        state.error = err && err.message ? err.message : String(err);
      }
      state.loading = false;
      render();
    };

    const render = () => {
      if (!root || viewCtx.isDestroyed()) return;
      const snap = state.snap;
      const threads = (snap && snap.board && snap.board.threads) || [];
      const needsHuman = threads.filter(
        (t) =>
          t.status === "held" ||
          t.status === "blocked" ||
          (t.kind === "proposal" && t.status === "open"),
      );
      const ready = threads.filter((t) => t.status === "ready" || t.status === "claimed");
      const t3Attention = ((snap && snap.agents) || []).filter(
        (a) => a.kind === "t3" && (a.status === "review" || a.status === "blocked"),
      );

      root.innerHTML = `
        <div class="tb-triage-shell">
          <div class="tb-triage-head">
            <div>
              <div class="tb-title">Triage Queue</div>
              <div class="tb-count">${needsHuman.length} held/proposals · ${t3Attention.length} T3 waiting · ${ready.length} active</div>
            </div>
            <button class="tb-btn tb-btn-lg" data-tact="refresh">Refresh</button>
          </div>
          ${state.error ? `<div class="tb-banner-err">${this._esc(state.error)}</div>` : ""}

          ${
            t3Attention.length > 0
              ? `<div class="tb-triage-group">
                  <div class="tb-triage-label">T3 Code — Waiting for You (${t3Attention.length})</div>
                  ${t3Attention
                    .map((a) => {
                      const isExp = state.expandedAgentId === a.id;
                      const summary = a.lastTurnSummary || a.activity || "";
                      return `
                        <div class="tb-triage-card">
                          <div class="tb-triage-top">
                            <span class="tb-status ${a.status === "blocked" ? "tb-st-blocked" : "tb-st-held"}">${this._esc(a.statusLabel || a.status)}</span>
                            <span class="tb-age">${this._esc(a.host)} · ${this._relTime(a.sinceMs)}</span>
                          </div>
                          <div class="tb-triage-title">${this._esc(a.name)}</div>
                          <div class="tb-triage-meta">${this._esc(a.workspace || "")} ${a.usageModel ? "· " + this._esc(a.usageModel) : ""}</div>
                          ${summary ? `<div class="tb-triage-body">${this._esc(isExp ? summary : summary.slice(0, 220))}</div>` : ""}
                          <div class="tb-triage-btns">
                            ${a.jump && a.jump.url ? `<button class="tb-btn tb-btn-lg tb-btn-primary" data-t3-open="${this._esc(a.id)}">Open in T3</button>` : ""}
                            ${summary.length > 220 ? `<button class="tb-btn tb-btn-lg" data-t3-expand="${this._esc(a.id)}">${isExp ? "Less" : "Read Turn"}</button>` : ""}
                          </div>
                        </div>`;
                    })
                    .join("")}
                </div>`
              : ""
          }

          <div class="tb-triage-group">
            <div class="tb-triage-label">Board — Needs Decision (${needsHuman.length})</div>
            ${
              needsHuman.length === 0
                ? `<div class="tb-empty">Nothing held or waiting for approval.</div>`
                : needsHuman.map((t) => renderThreadCard(t)).join("")
            }
          </div>

          <div class="tb-triage-group">
            <div class="tb-triage-label">Board — Ready & Claimed (${ready.length})</div>
            ${
              ready.length === 0
                ? `<div class="tb-empty">No active queue tasks.</div>`
                : ready.slice(0, 15).map((t) => renderThreadCard(t)).join("")
            }
          </div>
        </div>
      `;
    };

    const renderThreadCard = (t) => {
      const recGuid = state.recordsByThreadId.get(t.id);
      const isReplying = state.replyTargetId === t.id;
      return `
        <div class="tb-triage-card">
          <div class="tb-triage-top">
            <span class="tb-status tb-st-${this._esc(t.status)}">${this._esc(t.status)}</span>
            <span class="tb-age">#${this._esc(t.channel)} · ${this._esc(t.claimedBy || t.assignee || t.author || "")} · ${this._relTime(t.updatedAt)}</span>
          </div>
          <div class="tb-triage-title">${this._esc(t.title)}</div>
          ${t.latestMessage && t.latestMessage.body ? `<div class="tb-triage-body">${this._esc(t.latestMessage.body.slice(0, 220))}</div>` : ""}
          <div class="tb-triage-btns">
            ${t.kind === "proposal" && t.status === "open" ? `<button class="tb-btn tb-btn-lg tb-btn-ok" data-tsettle="approve:${this._esc(t.id)}">Approve</button>` : ""}
            <button class="tb-btn tb-btn-lg tb-btn-ok" data-tsettle="complete:${this._esc(t.id)}">Done</button>
            ${t.status !== "held" ? `<button class="tb-btn tb-btn-lg tb-btn-warn" data-tsettle="hold:${this._esc(t.id)}">Hold</button>` : `<button class="tb-btn tb-btn-lg" data-tsettle="reopen:${this._esc(t.id)}">Reopen</button>`}
            <button class="tb-btn tb-btn-lg tb-btn-primary" data-treply-open="${this._esc(t.id)}">Reply</button>
            ${recGuid ? `<button class="tb-btn tb-btn-lg" data-topen="${this._esc(recGuid)}">Page</button>` : ""}
          </div>
          ${
            isReplying
              ? `<div class="tb-triage-reply">
                  <textarea class="tb-textarea tb-triage-ta" rows="2" placeholder="Quick reply (wakes agents)..."></textarea>
                  <button class="tb-btn tb-btn-lg tb-btn-primary" data-treply-send="${this._esc(t.id)}">Send</button>
                </div>`
              : ""
          }
        </div>`;
    };

    const onClick = async (ev) => {
      const target =
        ev.target && ev.target.closest
          ? ev.target.closest("[data-tact],[data-tsettle],[data-treply-open],[data-treply-send],[data-topen],[data-t3-open],[data-t3-expand]")
          : null;
      if (!target) return;

      if (target.getAttribute("data-tact") === "refresh") {
        await load(false);
        return;
      }
      const openGuid = target.getAttribute("data-topen");
      if (openGuid) {
        viewCtx.openRecordInThisPanel(openGuid);
        return;
      }
      const expId = target.getAttribute("data-t3-expand");
      if (expId) {
        state.expandedAgentId = state.expandedAgentId === expId ? null : expId;
        render();
        return;
      }
      const t3Id = target.getAttribute("data-t3-open");
      if (t3Id && state.snap) {
        const ag = (state.snap.agents || []).find((a) => a.id === t3Id);
        if (ag) await this._openT3Agent(ag);
        return;
      }
      const ro = target.getAttribute("data-treply-open");
      if (ro) {
        state.replyTargetId = state.replyTargetId === ro ? null : ro;
        render();
        const ta = root.querySelector(".tb-triage-ta");
        if (ta) ta.focus();
        return;
      }
      const rs = target.getAttribute("data-treply-send");
      if (rs) {
        const ta = root.querySelector(".tb-triage-ta");
        const body = (ta && ta.value ? ta.value : "").trim();
        if (!body) return;
        state.replyTargetId = null;
        await this._boardAction("reply", { threadId: rs, body });
        this.ui.addToaster({ title: "Reply Sent", message: "Agents notified", dismissible: true, autoDestroyTime: 2500 });
        await load(true);
        return;
      }
      const ts = target.getAttribute("data-tsettle");
      if (ts) {
        const idx = ts.indexOf(":");
        const act = ts.slice(0, idx);
        const tid = ts.slice(idx + 1);
        await this._boardAction(act, { threadId: tid, summary: "Triaged in Thymer" });
        this.ui.addToaster({ title: "Board · " + act, message: "Updated", dismissible: true, autoDestroyTime: 2500 });
        await load(true);
      }
    };

    const cleanup = () => {
      clearInterval(timer);
      if (root) root.removeEventListener("click", onClick);
    };
    this._viewCleanups.add(cleanup);

    return {
      onLoad: () => {
        root = viewCtx.getElement();
        root.addEventListener("click", onClick);
        indexRecords(viewCtx.getAllRecords());
        render();
        void load(false);
        timer = setInterval(() => void load(true), 15000);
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
