(() => {
  const LOG_KEY = "flatline.incidents.v1";
  const PRESET_KEY = "flatline.presets.v1";

  function loadLog() {
    try {
      const rows = JSON.parse(localStorage.getItem(LOG_KEY) || "[]");
      return Array.isArray(rows) ? rows.slice(0, 400) : [];
    } catch {
      return [];
    }
  }

  function saveLog(rows) {
    localStorage.setItem(LOG_KEY, JSON.stringify(rows.slice(0, 400)));
  }

  function loadPresets() {
    try {
      const rows = JSON.parse(localStorage.getItem(PRESET_KEY) || "[]");
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }

  function savePresets(rows) {
    localStorage.setItem(PRESET_KEY, JSON.stringify(rows));
  }

  class Overnight {
    constructor() {
      this.log = loadLog();
      this.presets = loadPresets();
      this.approach = {};
    }

    push(entry) {
      this.log.unshift({ at: Date.now(), ...entry });
      this.log = this.log.slice(0, 400);
      saveLog(this.log);
    }

    noteApproach(alert, price, trigger) {
      if (!alert?.id || !Number.isFinite(price) || !Number.isFinite(trigger) || trigger <= 0) return;
      const room = alert.direction === "ABOVE" ? ((trigger - price) / trigger) * 100 : ((price - trigger) / trigger) * 100;
      const prev = this.approach[alert.id];
      if (!prev || room < prev.closestRoom) {
        this.approach[alert.id] = {
          id: alert.id,
          symbol: alert.symbol,
          closestRoom: room,
          closestPrice: price,
          trigger,
          mae: prev ? Math.min(prev.mae, room) : room,
        };
      } else if (room < prev.mae) {
        prev.mae = room;
      }
    }

    summary() {
      const counts = {};
      for (const row of this.log) counts[row.kind] = (counts[row.kind] || 0) + 1;
      const approaches = Object.values(this.approach);
      return { events: this.log.length, counts, approaches };
    }

    clear() {
      this.log = [];
      this.approach = {};
      saveLog(this.log);
    }

    exportJson() {
      return JSON.stringify({ exported_at: Date.now(), summary: this.summary(), log: this.log }, null, 2);
    }

    exportCsv() {
      const lines = ["at,kind,symbol,title,price,trigger,room"];
      for (const row of this.log) {
        const cells = [row.at, row.kind, row.symbol || "", row.title || "", row.price ?? "", row.trigger ?? "", row.room ?? ""];
        lines.push(cells.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(","));
      }
      return lines.join("\n");
    }

    savePreset(name, alerts) {
      const label = String(name || "").trim().slice(0, 40);
      if (!label) throw new Error("preset name is required");
      this.presets = this.presets.filter((row) => row.name !== label);
      this.presets.unshift({ name: label, alerts: alerts.map((alert) => ({ ...alert, view: undefined })), saved_at: Date.now() });
      savePresets(this.presets);
    }

    deletePreset(name) {
      this.presets = this.presets.filter((row) => row.name !== name);
      savePresets(this.presets);
    }
  }

  window.FlatlineOvernight = Overnight;
})();
