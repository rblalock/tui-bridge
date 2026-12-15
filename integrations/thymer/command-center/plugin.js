// TUI Bridge — Command Center Global AppPlugin for Thymer
// Features:
//  - Live WebSocket (/ws/client) + fallback polling + actionable Attention Toasters
//  - Inline Note-to-Agent Dispatch (`- [ ] @t3 / @grok-bot / @devin ... #dispatch` or Command Palette)
//  - T3 Code superpowers: sub-agent graph pills, expandable last turn summary, Open in T3, Clip to Journal
//  - Full Command Center panel: CMD, Board, Fleet/Versions, Work/Usage, Integrations, Settings
// Note: Thymer expects no `export` keyword and no `constructor()` override.

class Plugin extends AppPlugin {
  onLoad() {
    this._storageKey = "tui_bridge_thymer_cfg";
    this._snapshot = null;
    this._error = "";
    this._activeTab = "overview";
    this._agentFilter = "all";
    this._usageWindow = "7d";
    this._expandedAgentId = null;
    this._panelRefs = new Set();
    this._pollTimer = null;
    this._ws = null;
    this._wsRetryTimer = null;
    this._wsConnected = false;
    this._seenAttentionIds = new Set();
    this._initialSnapLoaded = false;
    this._dispatchInFlight = new Set();

    this._statusItem = this.ui.addStatusBarItem({
      icon: "ti-terminal-2",
      label: "TUI Bridge",
      tooltip: "Open TUI Bridge Command Center",
      onClick: () => void this._openCommandCenter(),
    });

    this._sidebarItem = this.ui.addSidebarItem({
      label: "Command Center",
      icon: "ti-terminal-2",
      tooltip: "TUI Bridge — Agents, Attention, Fleet, Board & Work",
      onClick: () => void this._openCommandCenter(),
    });

    this._cmdOpen = this.ui.addCommandPaletteCommand({
      label: "Open TUI Bridge Command Center",
      icon: "ti-terminal-2",
      onSelected: () => void this._openCommandCenter(),
    });

    this._cmdDispatchPage = this.ui.addCommandPaletteCommand({
      label: "TUI Bridge: Dispatch @mention Tasks on Current Page",
      icon: "ti-send",
      onSelected: () => void this._dispatchAllMentionsOnActivePage(),
    });

    this._cmdSync = this.ui.addCommandPaletteCommand({
      label: "TUI Bridge: Sync Board & Memory to Thymer",
      icon: "ti-refresh",
      onSelected: async () => {
        try {
          const res = await this._apiFetch("/api/board/action", {
            method: "POST",
            body: JSON.stringify({ actionId: "thymer_sync", args: {} }),
          });
          this.ui.addToaster({
            title: "TUI Bridge Sync",
            message: res.message || "Synced",
            dismissible: true,
            autoDestroyTime: 3500,
          });
        } catch (err) {
          this.ui.addToaster({
            title: "TUI Bridge Sync Failed",
            message: err && err.message ? err.message : String(err),
            dismissible: true,
            autoDestroyTime: 4500,
          });
        }
      },
    });

    this._cmdRefresh = this.ui.addCommandPaletteCommand({
      label: "TUI Bridge: Force Refresh Fleet",
      icon: "ti-bolt",
      onSelected: () => void this._forceRefresh(),
    });

    this.ui.registerCustomPanelType("command-center", (panel) => {
      this._mountPanel(panel);
    });

    // Real-time inline note-to-agent dispatch: typing `#dispatch` or `#send` on any line with `@<agent>`
    this._lineEventId = this.events.on("lineitem.updated", (ev) => {
      void this._handleLineItemUpdated(ev);
    });

    void this._fetchSnapshot(true);
    this._connectWs();
    this._pollTimer = setInterval(() => {
      if (!this._wsConnected) void this._fetchSnapshot(true);
    }, 15000);
  }

  onUnload() {
    clearInterval(this._pollTimer);
    clearTimeout(this._wsRetryTimer);
    if (this._ws) {
      try {
        this._ws.close();
      } catch (_) {}
      this._ws = null;
    }
    if (this._lineEventId) {
      try {
        this.events.off(this._lineEventId);
      } catch (_) {}
    }
    if (this._statusItem) this._statusItem.remove();
    if (this._sidebarItem) this._sidebarItem.remove();
    if (this._cmdOpen) this._cmdOpen.remove();
    if (this._cmdDispatchPage) this._cmdDispatchPage.remove();
    if (this._cmdSync) this._cmdSync.remove();
    if (this._cmdRefresh) this._cmdRefresh.remove();
    for (const ref of this._panelRefs) {
      try {
        ref.cleanup();
      } catch (_) {}
    }
    this._panelRefs.clear();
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

  _connectWs() {
    clearTimeout(this._wsRetryTimer);
    if (this._ws) {
      try {
        this._ws.close();
      } catch (_) {}
      this._ws = null;
    }
    const { hubUrl, authToken } = this._getConfig();
    if (!hubUrl) return;
    try {
      const wsBase = hubUrl.replace(/^http/i, "ws");
      const url = wsBase + "/ws/client" + (authToken ? "?token=" + encodeURIComponent(authToken) : "");
      const ws = new WebSocket(url);
      this._ws = ws;
      ws.onopen = () => {
        this._wsConnected = true;
        this._error = "";
        this._updateStatusBar();
      };
      ws.onmessage = (msgEv) => {
        try {
          const parsed = JSON.parse(String(msgEv.data || "{}"));
          if (parsed && parsed.type === "snapshot" && parsed.snapshot) {
            this._applySnapshot(parsed.snapshot);
          }
        } catch (_) {}
      };
      ws.onclose = () => {
        this._wsConnected = false;
        this._ws = null;
        this._wsRetryTimer = setTimeout(() => this._connectWs(), 8000);
      };
      ws.onerror = () => {
        this._wsConnected = false;
      };
    } catch (_) {
      this._wsConnected = false;
    }
  }

  _applySnapshot(snap) {
    const prevLoaded = this._initialSnapLoaded;
    this._snapshot = snap;
    this._error = "";
    this._initialSnapLoaded = true;

    // Surface actionable toasters for NEW high/critical attention items after initial boot
    const currentAttn = Array.isArray(snap.attention) ? snap.attention : [];
    const nextIds = new Set(currentAttn.map((a) => a.id));
    if (prevLoaded) {
      for (const item of currentAttn) {
        if (!this._seenAttentionIds.has(item.id) && (item.severity === "critical" || item.severity === "high")) {
          this.ui.addToaster({
            title: "TUI Bridge · " + item.title,
            message: `${item.subtitle || item.category} (${item.host})`,
            dismissible: true,
            autoDestroyTime: 7000,
            primaryLabel: "Open",
            onPrimary: () => void this._openCommandCenter(),
          });
        }
      }
    }
    this._seenAttentionIds = nextIds;

    this._updateStatusBar();
    this._renderAllPanels();
  }

  // ---- Inline Note-to-Agent Dispatch (#1) ----

  _segmentsToPlainText(segments) {
    if (!Array.isArray(segments)) return "";
    return segments
      .map((s) => {
        if (!s) return "";
        if (typeof s.text === "string") return s.text;
        if (s.type === "hashtag" && typeof s.text === "string") return s.text;
        return "";
      })
      .join("")
      .trim();
  }

  _parseDispatchLine(text, requireTriggerTag) {
    if (!text) return null;
    if (/\bthr_[a-z0-9]{8,}\b/i.test(text)) return null; // already dispatched
    const hasTrigger = /(?:^|\s)#(?:dispatch|send)\b/i.test(text);
    if (requireTriggerTag && !hasTrigger) return null;
    const mentionMatch = text.match(/(?:^|\s)@([a-z0-9][a-z0-9._-]{1,30})\b/i);
    if (!mentionMatch) return null;
    const assignee = mentionMatch[1].toLowerCase();
    const cleanText = text
      .replace(/(?:^|\s)#(?:dispatch|send)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleanText || cleanText.length < 4) return null;

    // Optional explicit #project tag (other than #dispatch/#send)
    const projMatch = cleanText.match(/(?:^|\s)#([a-z0-9][a-z0-9_-]{1,30})\b/i);
    const explicitProject = projMatch ? projMatch[1].toLowerCase() : "";

    return {
      assignee,
      title: cleanText.replace(/^@[a-z0-9._-]+\s*/i, "").trim() || cleanText,
      body: cleanText,
      explicitProject,
    };
  }

  async _handleLineItemUpdated(ev) {
    try {
      if (!ev || !ev.hasSegments || !ev.hasSegments()) return;
      const segs = ev.getSegments();
      const plain = this._segmentsToPlainText(segs);
      const parsed = this._parseDispatchLine(plain, true);
      if (!parsed) return;
      const lineItem = await ev.getLineItem();
      if (!lineItem || !lineItem.guid) return;
      await this._dispatchLineItem(lineItem, parsed);
    } catch (_) {}
  }

  async _dispatchAllMentionsOnActivePage() {
    const panel = this.ui.getActivePanel();
    const record = panel && panel.getActiveRecord ? panel.getActiveRecord() : null;
    if (!record) {
      this.ui.addToaster({
        title: "Open a Thymer page first",
        message: "Open any Journal, Space, or Note page containing `- [ ] @agent ...` tasks.",
        dismissible: true,
        autoDestroyTime: 3500,
      });
      return;
    }
    const items = (await record.getLineItems(false)) || [];
    let dispatched = 0;
    for (const item of items) {
      if (!item || (item.type !== "task" && item.type !== "text" && item.type !== "ulist")) continue;
      if (item.type === "task" && item.isTaskCompleted && item.isTaskCompleted() === true) continue;
      const plain = this._segmentsToPlainText(item.segments || []);
      const parsed = this._parseDispatchLine(plain, false);
      if (!parsed) continue;
      const ok = await this._dispatchLineItem(item, parsed);
      if (ok) dispatched++;
    }
    this.ui.addToaster({
      title: "Inline Dispatch",
      message:
        dispatched > 0
          ? `Dispatched ${dispatched} task(s) to Coordination Board`
          : "No undispatched @agent task lines found on this page.",
      dismissible: true,
      autoDestroyTime: 3500,
    });
  }

  async _dispatchLineItem(lineItem, parsed) {
    const guid = lineItem.guid;
    if (!guid || this._dispatchInFlight.has(guid)) return false;
    this._dispatchInFlight.add(guid);
    try {
      const record = lineItem.getRecord ? lineItem.getRecord() : null;
      const pageTitle = record && typeof record.getName === "function" ? String(record.getName() || "").trim() : "";
      const pageGuid = record && record.guid ? String(record.guid) : "";
      const spaceName = parsed.explicitProject || pageTitle;
      const { actor } = this._getConfig();

      const labels = {
        thymer_source_line: guid,
        ...(pageGuid ? { thymer_source_page: pageGuid } : {}),
        ...(spaceName ? { project: spaceName } : {}),
      };

      const res = await this._apiFetch("/api/board/action", {
        method: "POST",
        body: JSON.stringify({
          actionId: "post",
          args: {
            channel: "tasks",
            kind: "task",
            title: parsed.title.slice(0, 140),
            body: `${parsed.body}\n\n_(Dispatched from Thymer page: ${pageTitle || pageGuid})_`,
            actor,
            assignee: parsed.assignee,
            priority: 2,
            labels,
          },
        }),
      });

      const threadId = (res && res.data && res.data.thread && res.data.thread.id) || "";
      if (threadId) {
        const cleanedText = parsed.body;
        const nextSegs = [
          { type: "text", text: cleanedText + " " },
          { type: "code", text: threadId },
        ];
        try {
          await lineItem.setSegments(nextSegs);
          if (typeof lineItem.setMetaProperty === "function") {
            await lineItem.setMetaProperty("tb_thread_id", threadId);
          }
        } catch (_) {}
        // Trigger immediate Board -> Thymer sync so the linked Board record appears right away
        void this._apiFetch("/api/board/action", {
          method: "POST",
          body: JSON.stringify({ actionId: "thymer_sync", args: {} }),
        }).catch(() => {});
        this.ui.addToaster({
          title: `Dispatched -> @${parsed.assignee}`,
          message: `${parsed.title} (${threadId})`,
          dismissible: true,
          autoDestroyTime: 4000,
        });
        return true;
      }
      return false;
    } catch (err) {
      this.ui.addToaster({
        title: "Dispatch Failed",
        message: err && err.message ? err.message : String(err),
        dismissible: true,
        autoDestroyTime: 4500,
      });
      return false;
    } finally {
      setTimeout(() => this._dispatchInFlight.delete(guid), 4000);
    }
  }

  // ---- T3 Code Helpers (Open + Clip to Journal) ----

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

  async _clipAgentToJournal(agent) {
    if (!agent) return;
    try {
      const cols = await this.data.getAllCollections();
      const journalCol = (cols || []).find(
        (c) => String(typeof c.getName === "function" ? c.getName() : "").trim().toLowerCase() === "journal",
      );
      if (!journalCol) throw new Error("Journal collection not found");
      const recs = (await journalCol.getAllRecords()) || [];
      // Pick most recently modified Journal page (today's journal)
      const target = recs[recs.length - 1] || recs[0];
      if (!target) throw new Error("No Journal page found yet — open today's Journal once first.");
      const items = (await target.getLineItems(false)) || [];
      const afterItem = items.length > 0 ? items[items.length - 1] : null;
      const summary = (agent.lastTurnSummary || agent.activity || agent.latest || "").trim().slice(0, 600);
      const url = agent.jump && agent.jump.url ? agent.jump.url : "";
      const md = [
        `### T3 Session: ${agent.name} (${agent.workspace || agent.host})`,
        url ? `- Link: [Open in T3 Code](${url}) · \`${agent.statusLabel || agent.status}\`` : `- Status: \`${agent.statusLabel || agent.status}\``,
        summary ? `> ${summary.replace(/\n+/g, "\n> ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      await target.insertFromMarkdown(md, null, afterItem);
      this.ui.addToaster({
        title: "Clipped to Journal",
        message: `Saved "${agent.name}" into ${target.getName()}`,
        dismissible: true,
        autoDestroyTime: 3500,
      });
    } catch (err) {
      this.ui.addToaster({
        title: "Clip Failed",
        message: err && err.message ? err.message : String(err),
        dismissible: true,
        autoDestroyTime: 4000,
      });
    }
  }

  async _apiFetch(path, opts) {
    const { hubUrl, authToken } = this._getConfig();
    if (!hubUrl) throw new Error("Set your TUI Bridge Hub URL in Settings.");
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

  async _openCommandCenter() {
    let panel = this.ui.getActivePanel();
    if (!panel) panel = await this.ui.createPanel();
    if (panel) panel.navigateToCustomType("command-center");
  }

  async _fetchSnapshot(silent) {
    const cfg = this._getConfig();
    if (!cfg.hubUrl) {
      this._error = "Configure your TUI Bridge Hub URL in Settings.";
      this._updateStatusBar();
      this._renderAllPanels();
      return;
    }
    try {
      const snap = await this._apiFetch("/api/snapshot");
      this._applySnapshot(snap);
    } catch (err) {
      this._error = err && err.message ? err.message : String(err);
      if (!silent) {
        this.ui.addToaster({
          title: "TUI Bridge Error",
          message: this._error,
          dismissible: true,
          autoDestroyTime: 4000,
        });
      }
      this._updateStatusBar();
      this._renderAllPanels();
    }
  }

  async _forceRefresh() {
    try {
      const snap = await this._apiFetch("/api/refresh", { method: "POST" });
      this._applySnapshot(snap);
      this.ui.addToaster({
        title: "TUI Bridge",
        message: "Fleet refreshed",
        dismissible: true,
        autoDestroyTime: 2500,
      });
    } catch (err) {
      this.ui.addToaster({
        title: "Refresh failed",
        message: err && err.message ? err.message : String(err),
        dismissible: true,
        autoDestroyTime: 4000,
      });
    }
  }

  async _openNamedCollection(colName) {
    try {
      const cols = await this.data.getAllCollections();
      const target = (cols || []).find((c) => {
        const name = typeof c.getName === "function" ? c.getName() : "";
        return String(name).trim().toLowerCase() === colName.toLowerCase();
      });
      if (target && target.guid) {
        const panel = this.ui.getActivePanel() || (await this.ui.createPanel());
        if (panel) {
          panel.navigateTo({
            type: "overview",
            rootId: target.guid,
            subId: null,
            workspaceGuid: this.getWorkspaceGuid(),
          });
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  _updateStatusBar() {
    if (!this._statusItem) return;
    if (!this._snapshot) {
      this._statusItem.setLabel(this._error ? "TUI · offline" : "TUI Bridge");
      this._statusItem.setTooltip(this._error || "Click to open TUI Bridge Command Center");
      return;
    }
    const attn = (this._snapshot.attention || []).length;
    const agents = (this._snapshot.agents || []).filter((a) => a.status !== "offline").length;
    const activeAgents = (this._snapshot.agents || []).filter((a) =>
      ["working", "review", "blocked"].includes(a.status),
    ).length;
    const board = this._snapshot.board || {};
    const ready = (board.counts && board.counts.ready) || 0;
    const held = (board.counts && board.counts.held) || 0;
    const parts = [];
    if (attn > 0) parts.push(attn + " attn");
    parts.push((activeAgents > 0 ? activeAgents + "/" : "") + agents + " agents");
    if (ready > 0) parts.push(ready + " ready");
    if (held > 0) parts.push(held + " held");
    const dotColor = attn > 0 ? "#f59e0b" : this._wsConnected ? "#22c55e" : "#38bdf8";
    this._statusItem.setHtmlLabel(
      `<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:7px;height:7px;border-radius:50%;background:${dotColor};display:inline-block"></span><span>${this._esc(parts.join(" · "))}</span></span>`,
    );
    this._statusItem.setTooltip(
      `TUI Bridge (${this._snapshot.localHostname || "hub"}, ${this._wsConnected ? "live WS" : "polling"}): ${parts.join(", ")}`,
    );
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

  _fmtCompact(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) return "0";
    if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }

  _fmtUsd(n) {
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return "$0";
    return "$" + (n >= 100 ? n.toFixed(0) : n.toFixed(2));
  }

  _mountPanel(panel) {
    panel.setTitle("TUI Bridge Command Center");
    const el = panel.getElement();
    if (!el) return;

    const onClick = async (ev) => {
      const target =
        ev.target && ev.target.closest
          ? ev.target.closest("[data-tab],[data-act],[data-agent-filter],[data-usage-win],[data-todo-id],[data-board-settle],[data-t3-open],[data-t3-clip],[data-agent-expand]")
          : null;
      if (!target) return;

      const tab = target.getAttribute("data-tab");
      if (tab) {
        this._activeTab = tab;
        this._renderPanel(el);
        return;
      }

      const af = target.getAttribute("data-agent-filter");
      if (af) {
        this._agentFilter = af;
        this._renderPanel(el);
        return;
      }

      const uw = target.getAttribute("data-usage-win");
      if (uw) {
        this._usageWindow = uw;
        this._renderPanel(el);
        return;
      }

      const expId = target.getAttribute("data-agent-expand");
      if (expId) {
        this._expandedAgentId = this._expandedAgentId === expId ? null : expId;
        this._renderPanel(el);
        return;
      }

      const t3OpenId = target.getAttribute("data-t3-open");
      if (t3OpenId && this._snapshot) {
        const ag = (this._snapshot.agents || []).find((a) => a.id === t3OpenId);
        if (ag) await this._openT3Agent(ag);
        return;
      }

      const t3ClipId = target.getAttribute("data-t3-clip");
      if (t3ClipId && this._snapshot) {
        const ag = (this._snapshot.agents || []).find((a) => a.id === t3ClipId);
        if (ag) await this._clipAgentToJournal(ag);
        return;
      }

      const todoId = target.getAttribute("data-todo-id");
      if (todoId) {
        try {
          const res = await this._apiFetch("/api/action", {
            method: "POST",
            body: JSON.stringify({
              pluginId: "work-todoist",
              actionId: "complete",
              args: { id: todoId },
            }),
          });
          this.ui.addToaster({
            title: "Todoist",
            message: res.message || "Completed task",
            dismissible: true,
            autoDestroyTime: 3000,
          });
          await this._fetchSnapshot(true);
        } catch (err) {
          this.ui.addToaster({
            title: "Action failed",
            message: err && err.message ? err.message : String(err),
            dismissible: true,
            autoDestroyTime: 4000,
          });
        }
        return;
      }

      const settleAttr = target.getAttribute("data-board-settle");
      if (settleAttr) {
        const parts = settleAttr.split(":");
        const actionId = parts[0];
        const threadId = parts.slice(1).join(":");
        try {
          const { actor } = this._getConfig();
          const res = await this._apiFetch("/api/board/action", {
            method: "POST",
            body: JSON.stringify({
              actionId,
              args: { threadId, actor, summary: "Updated from Thymer Command Center" },
            }),
          });
          this.ui.addToaster({
            title: "Board",
            message: res.message || "Updated",
            dismissible: true,
            autoDestroyTime: 3000,
          });
          await this._fetchSnapshot(true);
        } catch (err) {
          this.ui.addToaster({
            title: "Board error",
            message: err && err.message ? err.message : String(err),
            dismissible: true,
            autoDestroyTime: 4000,
          });
        }
        return;
      }

      const act = target.getAttribute("data-act");
      if (act === "refresh") {
        await this._fetchSnapshot(false);
      } else if (act === "force-refresh") {
        await this._forceRefresh();
      } else if (act === "open-board-col") {
        const ok = await this._openNamedCollection("Board");
        if (!ok) {
          this._activeTab = "board";
          this._renderAllPanels();
        }
      } else if (act === "open-spaces-col") {
        await this._openNamedCollection("Spaces");
      } else if (act === "open-memory-col") {
        await this._openNamedCollection("Memory");
      } else if (act === "sync-thymer") {
        try {
          const res = await this._apiFetch("/api/board/action", {
            method: "POST",
            body: JSON.stringify({ actionId: "thymer_sync", args: {} }),
          });
          this.ui.addToaster({
            title: "Thymer Sync",
            message: res.message || "Synced",
            dismissible: true,
            autoDestroyTime: 3500,
          });
        } catch (err) {
          this.ui.addToaster({
            title: "Sync failed",
            message: err && err.message ? err.message : String(err),
            dismissible: true,
            autoDestroyTime: 4000,
          });
        }
      } else if (act === "save-settings") {
        const hubUrl = (el.querySelector('[data-cfg="hubUrl"]')?.value || "").trim().replace(/\/+$/, "");
        const authToken = (el.querySelector('[data-cfg="authToken"]')?.value || "").trim();
        const actor = (el.querySelector('[data-cfg="actor"]')?.value || "human").trim() || "human";
        this._saveConfig({ hubUrl, authToken, actor });
        this.ui.addToaster({
          title: "Settings saved",
          message: "Connecting to " + (hubUrl || "(unset)"),
          dismissible: true,
          autoDestroyTime: 2500,
        });
        this._activeTab = "overview";
        this._connectWs();
        await this._fetchSnapshot(false);
      } else if (act === "quick-post") {
        const title = (el.querySelector('[data-qp="title"]')?.value || "").trim();
        const channel = el.querySelector('[data-qp="channel"]')?.value || "tasks";
        const kind = el.querySelector('[data-qp="kind"]')?.value || "task";
        const assignee = (el.querySelector('[data-qp="assignee"]')?.value || "").trim();
        if (!title) return;
        try {
          const { actor } = this._getConfig();
          const res = await this._apiFetch("/api/board/action", {
            method: "POST",
            body: JSON.stringify({
              actionId: "post",
              args: { channel, kind, title, body: title, actor, assignee: assignee || undefined },
            }),
          });
          this.ui.addToaster({
            title: "Posted to #" + channel,
            message: res.message || title,
            dismissible: true,
            autoDestroyTime: 3000,
          });
          await this._fetchSnapshot(true);
        } catch (err) {
          this.ui.addToaster({
            title: "Post failed",
            message: err && err.message ? err.message : String(err),
            dismissible: true,
            autoDestroyTime: 4000,
          });
        }
      }
    };

    el.addEventListener("click", onClick);
    const ref = {
      el,
      cleanup: () => el.removeEventListener("click", onClick),
    };
    this._panelRefs.add(ref);
    this._renderPanel(el);
    if (!this._snapshot) void this._fetchSnapshot(true);
  }

  _renderAllPanels() {
    for (const ref of Array.from(this._panelRefs)) {
      if (!document.body.contains(ref.el)) {
        ref.cleanup();
        this._panelRefs.delete(ref);
        continue;
      }
      this._renderPanel(ref.el);
    }
  }

  _renderPanel(el) {
    const cfg = this._getConfig();
    const snap = this._snapshot;
    const attnCount = snap ? (snap.attention || []).length : 0;
    const agents = snap ? snap.agents || [] : [];
    const machines = snap ? snap.machines || [] : [];
    const onlineMachines = machines.filter((m) => m.online).length;
    const boardCounts = (snap && snap.board && snap.board.counts) || {};
    const activeBoard =
      (boardCounts.ready || 0) +
      (boardCounts.claimed || 0) +
      (boardCounts.held || 0) +
      (boardCounts.open || 0) +
      (boardCounts.blocked || 0);

    const tabs = [
      { id: "overview", label: `CMD (${agents.length})` },
      { id: "board", label: `Board (${activeBoard})` },
      { id: "fleet", label: `Fleet (${onlineMachines}/${machines.length})` },
      { id: "work", label: "Work & Usage" },
      { id: "widgets", label: "Integrations" },
      { id: "settings", label: "Settings" },
    ];

    let bodyHtml = "";
    if (!cfg.hubUrl || this._activeTab === "settings") {
      bodyHtml = this._renderSettingsTab(cfg, snap);
    } else if (!snap) {
      bodyHtml = `<div class="tb-cc-empty">${this._error ? this._esc(this._error) : "Connecting to TUI Bridge..."}</div>`;
    } else if (this._activeTab === "overview") {
      bodyHtml = this._renderOverviewTab(snap);
    } else if (this._activeTab === "board") {
      bodyHtml = this._renderBoardTab(snap);
    } else if (this._activeTab === "fleet") {
      bodyHtml = this._renderFleetTab(snap);
    } else if (this._activeTab === "work") {
      bodyHtml = this._renderWorkTab(snap);
    } else if (this._activeTab === "widgets") {
      bodyHtml = this._renderWidgetsTab(snap);
    }

    el.innerHTML = `
      <div class="tb-cc-root">
        <div class="tb-cc-header">
          <div class="tb-cc-brand">
            <span class="tb-cc-dot ${this._error ? "is-err" : snap ? "is-ok" : "is-warn"}"></span>
            <span class="tb-cc-title">TUI BRIDGE</span>
            ${snap ? `<span class="tb-cc-sub">${this._esc(snap.localHostname || "")} · ${this._wsConnected ? "live" : "poll"}</span>` : ""}
            ${attnCount > 0 ? `<span class="tb-cc-badge is-warn">${attnCount} attention</span>` : ""}
          </div>
          <div class="tb-cc-actions">
            <button class="tb-cc-btn" data-act="open-board-col">Board</button>
            <button class="tb-cc-btn" data-act="open-spaces-col">Spaces</button>
            <button class="tb-cc-btn" data-act="open-memory-col">Memory</button>
            <button class="tb-cc-btn" data-act="sync-thymer">Sync</button>
            <button class="tb-cc-btn" data-act="force-refresh">Force Poll</button>
          </div>
        </div>

        <div class="tb-cc-tabs">
          ${tabs
            .map(
              (t) =>
                `<button class="tb-cc-tab ${this._activeTab === t.id ? "is-active" : ""}" data-tab="${t.id}">${this._esc(t.label)}</button>`,
            )
            .join("")}
        </div>

        ${this._error ? `<div class="tb-cc-err">${this._esc(this._error)}</div>` : ""}

        <div class="tb-cc-body">${bodyHtml}</div>
      </div>
    `;
  }

  _renderOverviewTab(snap) {
    const attention = snap.attention || [];
    const agents = snap.agents || [];
    const bots = snap.bots || [];
    const machines = snap.machines || [];
    const boardCounts = (snap.board && snap.board.counts) || {};
    const usage7d = snap.usage && snap.usage.windows && snap.usage.windows["7d"];

    const activeAgents = agents.filter((a) => ["working", "review", "blocked"].includes(a.status));
    const filteredAgents = agents.filter((a) => {
      if (this._agentFilter === "active") return ["working", "review", "blocked"].includes(a.status);
      if (this._agentFilter === "needs") return ["review", "blocked"].includes(a.status);
      if (this._agentFilter === "t3") return a.kind === "t3";
      return true;
    });

    return `
      <div class="tb-cc-kpis">
        <div class="tb-cc-kpi ${attention.length > 0 ? "is-warn" : ""}">
          <div class="tb-cc-kpi-val">${attention.length}</div>
          <div class="tb-cc-kpi-lbl">Attention Queue</div>
        </div>
        <div class="tb-cc-kpi">
          <div class="tb-cc-kpi-val">${activeAgents.length} / ${agents.length}</div>
          <div class="tb-cc-kpi-lbl">Active / Live Agents</div>
        </div>
        <div class="tb-cc-kpi">
          <div class="tb-cc-kpi-val">${boardCounts.ready || 0} rdy · ${boardCounts.held || 0} held</div>
          <div class="tb-cc-kpi-lbl">Coordination Board</div>
        </div>
        <div class="tb-cc-kpi">
          <div class="tb-cc-kpi-val">${machines.filter((m) => m.online).length} / ${machines.length}</div>
          <div class="tb-cc-kpi-lbl">Machines Online</div>
        </div>
        <div class="tb-cc-kpi">
          <div class="tb-cc-kpi-val">${usage7d ? this._fmtCompact(usage7d.totalTokens) : "—"}</div>
          <div class="tb-cc-kpi-lbl">7d Tokens ${usage7d ? "(" + this._fmtUsd(usage7d.estimatedCostUsd) + ")" : ""}</div>
        </div>
      </div>

      ${
        attention.length > 0
          ? `<div class="tb-cc-section">
              <div class="tb-cc-sec-head">Attention Queue</div>
              <div class="tb-cc-list">
                ${attention
                  .map(
                    (it) => `
                      <div class="tb-cc-row tb-sev-${this._esc(it.severity)}">
                        <div class="tb-cc-row-main">
                          <span class="tb-cc-pill tb-sev-${this._esc(it.severity)}">${this._esc(it.severity)}</span>
                          <strong>${this._esc(it.title)}</strong>
                          <span class="tb-cc-muted">${this._esc(it.subtitle)}</span>
                        </div>
                        <div class="tb-cc-row-right">
                          <span class="tb-cc-host">${this._esc(it.host)}</span>
                          ${it.sinceMs ? `<span class="tb-cc-muted">${this._relTime(it.sinceMs)}</span>` : ""}
                        </div>
                      </div>`,
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }

      <div class="tb-cc-section">
        <div class="tb-cc-sec-head">
          <span>Live Agents</span>
          <div class="tb-cc-inline-pills">
            ${[
              { id: "all", label: "All" },
              { id: "t3", label: "T3 Code" },
              { id: "active", label: "Working/Review" },
              { id: "needs", label: "Blocked/Review" },
            ]
              .map(
                (f) =>
                  `<button class="tb-cc-mini-pill ${this._agentFilter === f.id ? "is-active" : ""}" data-agent-filter="${f.id}">${f.label}</button>`,
              )
              .join("")}
          </div>
        </div>
        <div class="tb-cc-cards">
          ${
            filteredAgents.length === 0
              ? `<div class="tb-cc-empty">No matching live agents.</div>`
              : filteredAgents
                  .map((a) => {
                    const url = a.jump && a.jump.url ? a.jump.url : "";
                    const isT3 = a.kind === "t3";
                    const isExp = this._expandedAgentId === a.id;
                    const summary = a.lastTurnSummary || a.activity || a.latest || "";
                    const graph = Array.isArray(a.graph) ? a.graph : [];
                    return `
                      <div class="tb-cc-card">
                        <div class="tb-cc-card-top">
                          <span class="tb-cc-st tb-ag-${this._esc(a.status)}">${this._esc(a.statusLabel || a.status)}</span>
                          <strong class="tb-cc-card-title">${this._esc(a.name)}</strong>
                          <span class="tb-cc-host">${this._esc(a.host)}</span>
                        </div>
                        <div class="tb-cc-card-meta">
                          <span>${this._esc(a.kindLabel || a.kind)}</span>
                          ${a.workspace ? `<span>${this._esc(a.workspace)}</span>` : ""}
                          ${a.usageModel ? `<span>${this._esc(a.usageModel)}</span>` : ""}
                          ${a.sinceMs ? `<span>${this._relTime(a.sinceMs)}</span>` : ""}
                        </div>
                        ${
                          graph.length > 0
                            ? `<div class="tb-cc-subgraph">
                                ${graph
                                  .slice(0, 6)
                                  .map(
                                    (g) =>
                                      `<span class="tb-cc-subpill tb-ag-${this._esc(g.status)}">${this._esc(g.label)}</span>`,
                                  )
                                  .join("")}
                              </div>`
                            : ""
                        }
                        ${
                          summary
                            ? `<div class="tb-cc-card-body">${this._esc(isExp ? summary : summary.slice(0, 200))}${!isExp && summary.length > 200 ? "..." : ""}</div>`
                            : ""
                        }
                        <div class="tb-cc-card-foot">
                          ${
                            isT3 && url
                              ? `<button class="tb-cc-mini-btn" data-t3-open="${this._esc(a.id)}">Open in T3</button>`
                              : url
                                ? `<a href="${this._esc(url)}" target="_blank" rel="noopener noreferrer">Open -></a>`
                                : ""
                          }
                          ${
                            summary.length > 200
                              ? `<button class="tb-cc-mini-btn" data-agent-expand="${this._esc(a.id)}">${isExp ? "Less" : "Read Turn"}</button>`
                              : ""
                          }
                          ${
                            isT3
                              ? `<button class="tb-cc-mini-btn" data-t3-clip="${this._esc(a.id)}">Clip to Journal</button>`
                              : ""
                          }
                        </div>
                      </div>`;
                  })
                  .join("")
          }
        </div>
      </div>

      ${
        bots.length > 0
          ? `<div class="tb-cc-section">
              <div class="tb-cc-sec-head">Bots</div>
              <div class="tb-cc-inline-cards">
                ${bots
                  .map(
                    (b) => `
                      <div class="tb-cc-chip ${b.attention ? "is-warn" : ""}">
                        <span class="tb-cc-dot ${b.streaming ? "is-ok" : b.attention ? "is-warn" : ""}"></span>
                        <strong>${this._esc(b.name)}</strong>
                        <span class="tb-cc-muted">${this._esc(b.host)}</span>
                        ${b.jumpUrl ? `<a href="${this._esc(b.jumpUrl)}" target="_blank" rel="noopener noreferrer">Open</a>` : ""}
                      </div>`,
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }
    `;
  }

  _renderBoardTab(snap) {
    const board = snap.board || {};
    const threads = Array.isArray(board.threads) ? board.threads : [];
    const active = threads.filter((t) => ["open", "ready", "claimed", "held", "blocked"].includes(t.status));
    const recentDone = threads
      .filter((t) => !["open", "ready", "claimed", "held", "blocked"].includes(t.status))
      .slice(0, 12);
    const shown = [...active, ...recentDone];

    return `
      <div class="tb-cc-section">
        <div class="tb-cc-sec-head">
          <span>Quick Post to Coordination Board</span>
          <button class="tb-cc-btn" data-act="open-board-col">Open Full Board Collection -></button>
        </div>
        <div class="tb-cc-quickpost">
          <select class="tb-cc-input" data-qp="channel">
            <option value="tasks">#tasks</option>
            <option value="ops">#ops</option>
            <option value="lounge">#lounge</option>
            <option value="general">#general</option>
          </select>
          <select class="tb-cc-input" data-qp="kind">
            <option value="task">Task</option>
            <option value="discussion">Discussion</option>
            <option value="proposal">Proposal</option>
          </select>
          <input class="tb-cc-input" data-qp="assignee" placeholder="Assignee (t3, grok-bot...)" />
          <input class="tb-cc-input tb-cc-flex" data-qp="title" placeholder="New task or thread title..." />
          <button class="tb-cc-btn tb-cc-btn-primary" data-act="quick-post">Post</button>
        </div>
      </div>

      <div class="tb-cc-section">
        <div class="tb-cc-sec-head">Active & Recent Threads (${active.length} active)</div>
        <div class="tb-cc-list">
          ${
            shown.length === 0
              ? `<div class="tb-cc-empty">No Board threads.</div>`
              : shown
                  .map((t) => {
                    const isActive = ["open", "ready", "claimed", "held", "blocked"].includes(t.status);
                    return `
                      <div class="tb-cc-row">
                        <div class="tb-cc-row-main">
                          <span class="tb-cc-st tb-bst-${this._esc(t.status)}">${this._esc(t.status)}</span>
                          <strong>${this._esc(t.title)}</strong>
                          <span class="tb-cc-muted">#${this._esc(t.channel)} · ${this._esc(t.claimedBy || t.assignee || t.author || "")} · ${this._relTime(t.updatedAt)}</span>
                        </div>
                        <div class="tb-cc-row-right">
                          ${
                            t.kind === "proposal" && t.status === "open"
                              ? `<button class="tb-cc-mini-btn" data-board-settle="approve:${this._esc(t.id)}">Approve</button>`
                              : ""
                          }
                          ${
                            isActive
                              ? `<button class="tb-cc-mini-btn" data-board-settle="complete:${this._esc(t.id)}">Done</button>
                                 <button class="tb-cc-mini-btn" data-board-settle="hold:${this._esc(t.id)}">Hold</button>`
                              : `<button class="tb-cc-mini-btn" data-board-settle="reopen:${this._esc(t.id)}">Reopen</button>`
                          }
                        </div>
                      </div>`;
                  })
                  .join("")
          }
        </div>
      </div>
    `;
  }

  _renderFleetTab(snap) {
    const machines = snap.machines || [];
    const hub = machines.find((m) => m.role === "hub") || machines[0];
    const hubCommit = hub && hub.bridge ? hub.bridge.commit : "";
    const events = (snap.events || []).slice(0, 25);

    return `
      <div class="tb-cc-section">
        <div class="tb-cc-sec-head">Connected Fleet & Bridge Versions</div>
        <div class="tb-cc-cards">
          ${machines
            .map((m) => {
              const b = m.bridge || {};
              const inSync = hubCommit && b.commit ? b.commit === hubCommit : null;
              return `
                <div class="tb-cc-card">
                  <div class="tb-cc-card-top">
                    <span class="tb-cc-dot ${m.online ? "is-ok" : "is-err"}"></span>
                    <strong class="tb-cc-card-title">${this._esc(m.hostname)}</strong>
                    <span class="tb-cc-host">${this._esc(m.role)}</span>
                  </div>
                  <div class="tb-cc-card-meta">
                    <span>${this._esc(m.os)}/${this._esc(m.arch)}</span>
                    ${m.tailscaleIp ? `<span>${this._esc(m.tailscaleIp)}</span>` : ""}
                    <span>${m.agentCount} agents</span>
                    ${m.attentionCount ? `<span>${m.attentionCount} attn</span>` : ""}
                  </div>
                  <div class="tb-cc-meters">
                    ${typeof m.cpuPct === "number" ? `<span>CPU ${Math.round(m.cpuPct)}%</span>` : ""}
                    ${typeof m.memPct === "number" ? `<span>RAM ${Math.round(m.memPct)}%</span>` : ""}
                    ${typeof m.batteryPct === "number" ? `<span>BAT ${Math.round(m.batteryPct)}%</span>` : ""}
                  </div>
                  ${
                    b.commit
                      ? `<div class="tb-cc-card-meta">
                          <code>${this._esc(b.commit)}</code>
                          ${inSync === true ? `<span class="tb-cc-ok-txt">inSync</span>` : inSync === false ? `<span class="tb-cc-warn-txt">behind hub</span>` : ""}
                          ${b.lastUpdateResult ? `<span>upd: ${this._esc(b.lastUpdateResult)}</span>` : ""}
                          ${b.lastUpdateError ? `<span class="tb-cc-err-txt">${this._esc(b.lastUpdateError)}</span>` : ""}
                        </div>`
                      : ""
                  }
                </div>`;
            })
            .join("")}
        </div>
      </div>

      <div class="tb-cc-section">
        <div class="tb-cc-sec-head">Recent Fleet Events</div>
        <div class="tb-cc-list">
          ${
            events.length === 0
              ? `<div class="tb-cc-empty">No recent events.</div>`
              : events
                  .map(
                    (ev) => `
                      <div class="tb-cc-row">
                        <div class="tb-cc-row-main">
                          <span class="tb-cc-host">${this._esc(ev.host)}</span>
                          <strong>${this._esc(ev.title)}</strong>
                          ${ev.detail ? `<span class="tb-cc-muted">${this._esc(ev.detail.slice(0, 120))}</span>` : ""}
                        </div>
                        <span class="tb-cc-muted">${this._relTime(ev.at)}</span>
                      </div>`,
                  )
                  .join("")
          }
        </div>
      </div>
    `;
  }

  _renderWorkTab(snap) {
    const lanes = snap.workLanes || [];
    const usage = snap.usage;
    const win = usage && usage.windows && usage.windows[this._usageWindow];

    return `
      ${
        win
          ? `<div class="tb-cc-section">
              <div class="tb-cc-sec-head">
                <span>AI Usage (${this._esc(this._usageWindow)}): ${this._fmtCompact(win.totalTokens)} tokens · ${this._fmtUsd(win.estimatedCostUsd)}</span>
                <div class="tb-cc-inline-pills">
                  ${["24h", "7d", "30d", "90d"]
                    .map(
                      (k) =>
                        `<button class="tb-cc-mini-pill ${this._usageWindow === k ? "is-active" : ""}" data-usage-win="${k}">${k}</button>`,
                    )
                    .join("")}
                </div>
              </div>
              <div class="tb-cc-cards">
                ${(win.providers || [])
                  .map(
                    (p) => `
                      <div class="tb-cc-card">
                        <div class="tb-cc-card-top">
                          <strong>${this._esc(p.label)}</strong>
                          <span class="tb-cc-muted">${p.sessions} sessions</span>
                        </div>
                        <div class="tb-cc-card-meta">
                          <span>${this._fmtCompact(p.tokens)} tok</span>
                          ${p.estimatedCostUsd ? `<span>${this._fmtUsd(p.estimatedCostUsd)}</span>` : ""}
                          ${p.quotaLabel ? `<span>${this._esc(p.quotaLabel)}</span>` : ""}
                        </div>
                      </div>`,
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }

      <div class="tb-cc-lanes">
        ${lanes
          .map(
            (lane) => `
              <div class="tb-cc-section">
                <div class="tb-cc-sec-head">
                  <span>${this._esc(lane.title)} ${lane.subtitle ? "· " + this._esc(lane.subtitle) : ""}</span>
                  <span class="tb-cc-muted">${(lane.items || []).filter((i) => !i.divider).length} items</span>
                </div>
                <div class="tb-cc-list">
                  ${
                    !lane.items || lane.items.length === 0
                      ? `<div class="tb-cc-empty">${this._esc(lane.error || lane.emptyHint || "Empty")}</div>`
                      : lane.items
                          .slice(0, 20)
                          .map((it) => {
                            if (it.divider) {
                              return `<div class="tb-cc-divider">${this._esc(it.title)}</div>`;
                            }
                            const isTodo = lane.pluginId === "work-todoist" && it.completable;
                            return `
                              <div class="tb-cc-row">
                                <div class="tb-cc-row-main">
                                  ${isTodo ? `<button class="tb-cc-check" data-todo-id="${this._esc(it.id)}" title="Complete in Todoist">o</button>` : ""}
                                  ${
                                    it.url || it.joinUrl
                                      ? `<a href="${this._esc(it.joinUrl || it.url)}" target="_blank" rel="noopener noreferrer"><strong>${this._esc(it.title)}</strong></a>`
                                      : `<strong>${this._esc(it.title)}</strong>`
                                  }
                                  ${it.badge ? `<span class="tb-cc-host">${this._esc(it.badge)}</span>` : ""}
                                </div>
                                <span class="tb-cc-muted">${this._esc(it.meta || "")}</span>
                              </div>`;
                          })
                          .join("")
                  }
                </div>
              </div>`,
          )
          .join("")}
      </div>
    `;
  }

  _renderWidgetsTab(snap) {
    const widgets = snap.customWidgets || [];
    if (widgets.length === 0) {
      return `<div class="tb-cc-empty">No custom plugin widgets active.</div>`;
    }
    return `
      <div class="tb-cc-cards tb-cc-widgets-grid">
        ${widgets
          .map(
            (w) => `
              <div class="tb-cc-card">
                <div class="tb-cc-card-top">
                  <strong>${this._esc(w.title)}</strong>
                  ${w.subtitle ? `<span class="tb-cc-muted">${this._esc(w.subtitle)}</span>` : ""}
                </div>
                ${w.error ? `<div class="tb-cc-err-txt">${this._esc(w.error)}</div>` : ""}
                ${(w.keyValues || [])
                  .slice(0, 8)
                  .map((kv) =>
                    kv.layout === "divider"
                      ? `<hr class="tb-cc-hr" />`
                      : `<div class="tb-cc-kv"><span>${this._esc(kv.label)}</span><strong>${this._esc(kv.value)}</strong></div>`,
                  )
                  .join("")}
                ${(w.rows || [])
                  .filter((r) => !r.hiddenByDefault)
                  .slice(0, 8)
                  .map(
                    (r) => `
                      <div class="tb-cc-kv">
                        <span>${this._esc(r.primary)}</span>
                        <span class="tb-cc-muted">${this._esc(r.right || r.secondary || "")}</span>
                      </div>`,
                  )
                  .join("")}
              </div>`,
          )
          .join("")}
      </div>
    `;
  }

  _renderSettingsTab(cfg, snap) {
    return `
      <div class="tb-cc-section">
        <div class="tb-cc-sec-head">TUI Bridge Connection Settings</div>
        <div class="tb-cc-form">
          <label>Hub URL (e.g. https://your-hub.ts.net or http://127.0.0.1:7742)
            <input class="tb-cc-input" data-cfg="hubUrl" value="${this._esc(cfg.hubUrl)}" placeholder="https://your-hub.ts.net" />
          </label>
          <label>Bearer Token (daemon auth_token from config.toml)
            <input class="tb-cc-input" type="password" data-cfg="authToken" value="${this._esc(cfg.authToken)}" placeholder="Bearer token" />
          </label>
          <label>Human Actor Name (used for Board replies & actions)
            <input class="tb-cc-input" data-cfg="actor" value="${this._esc(cfg.actor)}" placeholder="human" />
          </label>
          <div class="tb-cc-form-actions">
            <button class="tb-cc-btn tb-cc-btn-primary" data-act="save-settings">Save & Connect</button>
          </div>
          <p class="tb-cc-hint">
            Tip: Type <code>- [ ] @t3 fix X #dispatch</code> or <code>- [ ] @grok-bot check Y #dispatch</code> in any Thymer note to dispatch it straight to the Board — or run <strong>TUI Bridge: Dispatch @mention Tasks on Current Page</strong> from the Command Palette.
            ${snap ? ` Connected to <strong>${this._esc(snap.localHostname)}</strong> (${(snap.plugins || []).length} plugins).` : ""}
          </p>
        </div>
      </div>
    `;
  }
}
