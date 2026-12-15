// TUI Bridge — Shared Memory CollectionPlugin for Thymer
// Bidirectional sync with XOR shared/memory (edit or create notes here and all agents see them).
// Note: Thymer expects no `export` keyword and no `constructor()` override.

class Plugin extends CollectionPlugin {
  onLoad() {
    this._storageKey = "tui_bridge_thymer_cfg";

    this.addCollectionNavigationButton({
      label: "Sync Memory",
      icon: "ti-refresh",
      tooltip: "Sync Shared Memory between Thymer and XOR now",
      onClick: async () => {
        try {
          const cfg = this._getConfig();
          if (!cfg.hubUrl) throw new Error("Configure Hub URL in TUI Bridge Settings first.");
          const headers = { Accept: "application/json", "Content-Type": "application/json" };
          if (cfg.authToken) headers["Authorization"] = "Bearer " + cfg.authToken;
          const res = await fetch(cfg.hubUrl + "/api/board/action", {
            method: "POST",
            headers,
            body: JSON.stringify({ actionId: "thymer_sync", args: {} }),
          });
          const data = await res.json();
          this.ui.addToaster({
            title: "Shared Memory Sync",
            message: data.message || (res.ok ? "Synced" : "Sync failed"),
            dismissible: true,
            autoDestroyTime: 3500,
          });
        } catch (err) {
          this.ui.addToaster({
            title: "Memory Sync Failed",
            message: err && err.message ? err.message : String(err),
            dismissible: true,
            autoDestroyTime: 4500,
          });
        }
      },
    });
  }

  onUnload() {}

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
    return { hubUrl, authToken };
  }
}
