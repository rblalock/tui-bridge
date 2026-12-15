// TUI Bridge — Spaces / Projects Live Ops CollectionPlugin for Thymer
// Features:
//  - Custom View "Live Ops": matches every Space against live T3 Code threads, Board tasks,
//    GitHub PRs, and Vercel deploys with 1-click Open in T3 & quick @t3 dispatch
//  - Per-Space "Dispatch Task" nav button pre-tagged with Space name & thymer_guid
// Note: Thymer expects no `export` keyword and no `constructor()` override.

class Plugin extends CollectionPlugin {
  onLoad() {
    this._storageKey = "tui_bridge_thymer_cfg";
    this._viewCleanups = new Set();

    this.addCollectionNavigationButton({
      label: "Dispatch Task",
      icon: "ti-send",
      tooltip: "Dispatch a live Board task pre-tagged with this Space",
      onClick: ({ record }) => this._openDispatchModal(record),
    });

    this.views.register("Live Ops", (viewCtx) => this._createLiveOpsView(viewCtx));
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
    const old = document.getElementById("tb-space-dispatch-overlay");
    if (old) old.remove();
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

  async _apiFetch(path, opts) {
    const { hubUrl, authToken } = this._getConfig();
    if (!hubUrl) throw new Error("Set your TUI Bridge Hub URL in TUI Bridge Settings first.");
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
    if (!res.ok) throw new Error(json.error || json.message || "HTTP " + res.status);
    return json;
  }

  _esc(s) {
    return this.ui.htmlEscape(String(s == null ? "" : s));
  }

  _norm(s) {
    return String(s || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
  }

  _recordOwnerBot(rec) {
    try {
      const p = rec.prop && rec.prop("Owner bot");
      if (p && typeof p.text === "function") return String(p.text() || "").trim();
    } catch (_) {}
    return "";
  }

  _openDispatchModal(record, overrideSpaceName, overrideGuid) {
    const spaceName =
      overrideSpaceName ||
      (record && typeof record.getName === "function" ? String(record.getName() || "").trim() : "");
    const spaceGuid = overrideGuid || (record && record.guid ? String(record.guid) : "");
    const defaultBot = (record && this._recordOwnerBot(record)) || "t3";

    const old = document.getElementById("tb-space-dispatch-overlay");
    if (old) old.remove();

    const overlay = document.createElement("div");
    overlay.id = "tb-space-dispatch-overlay";
    overlay.className = "tb-sp-overlay";
    overlay.innerHTML = `
      <div class="tb-sp-modal">
        <div class="tb-sp-modal-head">
          <strong>Dispatch Task${spaceName ? " · " + this._esc(spaceName) : ""}</strong>
          <button class="tb-sp-btn" data-close="1">Close</button>
        </div>
        <label>Assignee (agent)
          <input class="tb-sp-input" data-f="assignee" value="${this._esc(defaultBot)}" placeholder="t3, grok-bot, devin, engineer-bot..." />
        </label>
        <label>Task Title
          <input class="tb-sp-input" data-f="title" placeholder="What should the agent do?" />
        </label>
        <label>Details / Context
          <textarea class="tb-sp-input" data-f="body" rows="3" placeholder="Optional details, acceptance criteria, or Thymer notes to read..."></textarea>
        </label>
        <div class="tb-sp-modal-foot">
          <button class="tb-sp-btn" data-close="1">Cancel</button>
          <button class="tb-sp-btn tb-sp-btn-primary" data-send="1">Dispatch to Board</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const titleEl = overlay.querySelector('[data-f="title"]');
    if (titleEl) titleEl.focus();

    const close = () => overlay.remove();
    const send = async () => {
      const title = (overlay.querySelector('[data-f="title"]')?.value || "").trim();
      const body = (overlay.querySelector('[data-f="body"]')?.value || "").trim();
      const assignee = (overlay.querySelector('[data-f="assignee"]')?.value || "t3").trim();
      if (!title) return;
      const sendBtn = overlay.querySelector('[data-send="1"]');
      if (sendBtn) sendBtn.disabled = true;
      try {
        const { actor } = this._getConfig();
        const mentionPrefix = assignee ? `@${assignee.replace(/^@/, "")} ` : "";
        const res = await this._apiFetch("/api/board/action", {
          method: "POST",
          body: JSON.stringify({
            actionId: "post",
            args: {
              channel: "tasks",
              kind: "task",
              title,
              body: `${mentionPrefix}${body || title}${spaceName ? `\n\n_(Dispatched from Thymer Space: ${spaceName})_` : ""}`,
              actor,
              assignee: assignee.replace(/^@/, "") || undefined,
              priority: 2,
              labels: {
                ...(spaceName ? { project: spaceName, space: spaceName } : {}),
                ...(spaceGuid ? { thymer_source_page: spaceGuid } : {}),
              },
            },
          }),
        });
        this.ui.addToaster({
          title: "Dispatched to Board",
          message: res.message || title,
          dismissible: true,
          autoDestroyTime: 3500,
        });
        close();
      } catch (err) {
        if (sendBtn) sendBtn.disabled = false;
        this.ui.addToaster({
          title: "Dispatch Failed",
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
  }

  _createLiveOpsView(viewCtx) {
    const state = {
      records: [],
      snap: null,
      error: "",
      onlyActive: false,
    };
    let root = null;
    let timer = null;

    const loadSnap = async () => {
      if (viewCtx.isDestroyed()) return;
      try {
        state.snap = await this._apiFetch("/api/snapshot");
        state.error = "";
      } catch (err) {
        state.error = err && err.message ? err.message : String(err);
      }
      render();
    };

    const matchesSpace = (haystack, key, ownerBot) => {
      if (!haystack) return false;
      const h = this._norm(haystack);
      if (key && key.length >= 2 && h.includes(key)) return true;
      const b = this._norm(ownerBot).replace(/bot$/, "");
      if (b && b.length >= 2 && h.includes(b)) return true;
      return false;
    };

    const render = () => {
      if (!root || viewCtx.isDestroyed()) return;
      const snap = state.snap;
      const agents = (snap && snap.agents) || [];
      const threads = (snap && snap.board && snap.board.threads) || [];
      const activeThreads = threads.filter((t) =>
        ["open", "ready", "claimed", "held", "blocked"].includes(t.status),
      );
      const prItems = ((snap && snap.workLanes) || [])
        .filter((l) => l.pluginId === "work-github")
        .flatMap((l) => l.items || [])
        .filter((i) => !i.divider);
      const vercelRows = ((snap && snap.customWidgets) || [])
        .filter((w) => w.pluginId === "vercel")
        .flatMap((w) => w.rows || []);

      const cards = (state.records || [])
        .map((rec) => {
          const name = String(typeof rec.getName === "function" ? rec.getName() : "").trim();
          const key = this._norm(name);
          const owner = this._recordOwnerBot(rec);
          const spAgents = agents.filter(
            (a) =>
              matchesSpace(a.workspace, key, owner) ||
              matchesSpace(a.name, key, owner),
          );
          const spThreads = activeThreads.filter((t) => {
            const lbl = t.labels || {};
            return (
              matchesSpace(lbl.space, key, owner) ||
              matchesSpace(lbl.project, key, owner) ||
              matchesSpace(lbl.product, key, owner) ||
              matchesSpace(t.assignee, key, owner) ||
              matchesSpace(t.claimedBy, key, owner) ||
              matchesSpace(t.title, key, owner)
            );
          });
          const spPrs = prItems.filter(
            (p) => matchesSpace(p.title, key, owner) || matchesSpace(p.meta, key, owner),
          );
          const spDeploys = vercelRows.filter(
            (d) => matchesSpace(d.primary, key, owner) || matchesSpace(d.secondary, key, owner),
          );
          const activityScore = spAgents.length * 3 + spThreads.length * 2 + spPrs.length + spDeploys.length;
          return { rec, name, owner, spAgents, spThreads, spPrs, spDeploys, activityScore };
        })
        .filter((c) => (!state.onlyActive ? true : c.activityScore > 0))
        .sort((a, b) => b.activityScore - a.activityScore || a.name.localeCompare(b.name));

      root.innerHTML = `
        <div class="tb-sp-shell">
          <div class="tb-sp-topbar">
            <div>
              <strong class="tb-sp-title">Spaces — Live Ops Portfolio</strong>
              <span class="tb-sp-muted">${cards.length} spaces · ${agents.length} live agents · ${activeThreads.length} active Board threads</span>
            </div>
            <div class="tb-sp-controls">
              <button class="tb-sp-btn ${state.onlyActive ? "is-active" : ""}" data-sact="toggle-active">${state.onlyActive ? "Showing Active" : "Active Only"}</button>
              <button class="tb-sp-btn" data-sact="refresh">Refresh</button>
            </div>
          </div>
          ${state.error ? `<div class="tb-sp-err">${this._esc(state.error)}</div>` : ""}

          <div class="tb-sp-grid">
            ${cards
              .map(
                (c) => `
                  <div class="tb-sp-card ${c.activityScore > 0 ? "has-live" : ""}">
                    <div class="tb-sp-card-head">
                      <button class="tb-sp-link" data-open-rec="${this._esc(c.rec.guid)}">${this._esc(c.name)}</button>
                      ${c.owner ? `<span class="tb-sp-tag">${this._esc(c.owner)}</span>` : ""}
                    </div>

                    <div class="tb-sp-counts">
                      <span>${c.spAgents.length} agents</span>
                      <span>${c.spThreads.length} board</span>
                      ${c.spPrs.length ? `<span>${c.spPrs.length} PRs</span>` : ""}
                      ${c.spDeploys.length ? `<span>${c.spDeploys.length} deploys</span>` : ""}
                    </div>

                    ${
                      c.spAgents.length > 0
                        ? `<div class="tb-sp-block">
                            ${c.spAgents
                              .slice(0, 3)
                              .map(
                                (a) => `
                                  <div class="tb-sp-item">
                                    <span class="tb-sp-pill tb-sp-${this._esc(a.status)}">${this._esc(a.status)}</span>
                                    <span class="tb-sp-item-txt">${this._esc(a.name)}</span>
                                    ${
                                      a.kind === "t3" && a.jump && a.jump.url
                                        ? `<button class="tb-sp-mini" data-t3-open="${this._esc(a.id)}">T3</button>`
                                        : ""
                                    }
                                  </div>`,
                              )
                              .join("")}
                          </div>`
                        : ""
                    }

                    ${
                      c.spThreads.length > 0
                        ? `<div class="tb-sp-block">
                            ${c.spThreads
                              .slice(0, 3)
                              .map(
                                (t) => `
                                  <div class="tb-sp-item">
                                    <span class="tb-sp-pill">${this._esc(t.status)}</span>
                                    <span class="tb-sp-item-txt">${this._esc(t.title)}</span>
                                  </div>`,
                              )
                              .join("")}
                          </div>`
                        : ""
                    }

                    ${
                      c.spDeploys.length > 0
                        ? `<div class="tb-sp-block">
                            ${c.spDeploys
                              .slice(0, 2)
                              .map(
                                (d) => `
                                  <div class="tb-sp-item">
                                    <span class="tb-sp-pill">deploy</span>
                                    <span class="tb-sp-item-txt">${this._esc(d.primary)} · ${this._esc(d.right || d.secondary || "")}</span>
                                  </div>`,
                              )
                              .join("")}
                          </div>`
                        : ""
                    }

                    <div class="tb-sp-foot">
                      <button class="tb-sp-mini" data-open-rec="${this._esc(c.rec.guid)}">Open Space</button>
                      <button class="tb-sp-mini" data-dispatch-space="${this._esc(c.rec.guid)}">+ Dispatch Task</button>
                    </div>
                  </div>`,
              )
              .join("")}
          </div>
        </div>
      `;
    };

    const onClick = async (ev) => {
      const target =
        ev.target && ev.target.closest
          ? ev.target.closest("[data-sact],[data-open-rec],[data-dispatch-space],[data-t3-open]")
          : null;
      if (!target) return;

      const sact = target.getAttribute("data-sact");
      if (sact === "refresh") {
        await loadSnap();
        return;
      }
      if (sact === "toggle-active") {
        state.onlyActive = !state.onlyActive;
        render();
        return;
      }
      const openGuid = target.getAttribute("data-open-rec");
      if (openGuid) {
        viewCtx.openRecordInThisPanel(openGuid);
        return;
      }
      const dispGuid = target.getAttribute("data-dispatch-space");
      if (dispGuid) {
        const rec = viewCtx.getRecord(dispGuid);
        this._openDispatchModal(rec);
        return;
      }
      const t3Id = target.getAttribute("data-t3-open");
      if (t3Id && state.snap) {
        const ag = (state.snap.agents || []).find((a) => a.id === t3Id);
        if (ag && ag.jump && ag.jump.url) {
          try {
            await this._apiFetch("/api/action", {
              method: "POST",
              body: JSON.stringify({
                pluginId: "agents-t3",
                actionId: "open",
                host: ag.host,
                args: { url: ag.jump.url },
              }),
            });
          } catch (_) {
            window.open(ag.jump.url, "_blank", "noopener,noreferrer");
          }
        }
      }
    };

    const cleanup = () => {
      clearInterval(timer);
      if (root) root.removeEventListener("click", onClick);
    };
    this._viewCleanups.add(cleanup);

    return {
      onLoad: () => {
        viewCtx.makeWideLayout();
        root = viewCtx.getElement();
        root.addEventListener("click", onClick);
        state.records = viewCtx.getAllRecords() || [];
        render();
        void loadSnap();
        timer = setInterval(() => void loadSnap(), 15000);
      },
      onRefresh: ({ records }) => {
        state.records = records || [];
        render();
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
