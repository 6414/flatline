(() => {
  const LOG_KEY = "flatline.pings.v1";

  function loadLog() {
    try {
      const rows = JSON.parse(localStorage.getItem(LOG_KEY) || "[]");
      return Array.isArray(rows) ? rows.slice(0, 60) : [];
    } catch {
      return [];
    }
  }

  function saveLog(rows) {
    localStorage.setItem(LOG_KEY, JSON.stringify(rows.slice(0, 60)));
  }

  class Ping {
    constructor() {
      this.log = loadLog();
      this.refs = {};
      this.warnState = {};
      this.alarmState = {};
      this.ctx = null;
    }

    resetRefs() {
      this.refs = {};
    }

    push(entry) {
      this.log.unshift({ at: Date.now(), ...entry });
      this.log = this.log.slice(0, 60);
      saveLog(this.log);
    }

    async chime() {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!this.ctx) this.ctx = new Ctx();
      if (this.ctx.state !== "running") await this.ctx.resume();
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = 880;
      gain.gain.value = 0.0001;
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      const now = this.ctx.currentTime;
      gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
      osc.start(now);
      osc.stop(now + 0.3);
    }

    async notify(title, body) {
      if (!("Notification" in window) || Notification.permission !== "granted") return;
      try {
        new Notification(title, { body, silent: true });
      } catch {
        /* some browsers require a service worker */
      }
    }

    async webhook(url, payload) {
      if (!url) return { ok: true, skipped: true };
      let data = null;
      try {
        const res = await fetch("/api/webhook", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url, payload }),
        });
        if (res.ok) data = await res.json().catch(() => null);
        else if (res.status !== 404 && res.status !== 405) {
          data = await res.json().catch(() => ({ ok: false, error: "webhook failed" }));
        }
      } catch {
        data = null;
      }
      if (!data?.ok) {
        try {
          data = await window.FlatlineRuntime.postWebhook(url, payload);
        } catch (error) {
          data = { ok: false, error: error.message || "webhook failed" };
        }
      }
      if (!data?.ok) {
        const error = data?.error || "webhook failed";
        this.push({
          kind: "webhook",
          title: error,
          body: url,
          symbol: payload.symbol || "",
          price: payload.price || 0,
        });
        return { ok: false, error };
      }
      return { ok: true };
    }

    async emit(settings, entry) {
      this.push(entry);
      if (settings.chime) this.chime().catch(() => {});
      if (settings.browser) this.notify(entry.title, entry.body).catch(() => {});
      if (settings.webhook) return this.webhook(settings.webhook, entry).catch((error) => ({ ok: false, error: error.message }));
      return { ok: true, skipped: true };
    }

    async test(settings) {
      return this.emit(settings, {
        kind: "test",
        title: "FLATLINE test ping",
        body: "price-change notices are wired.",
        symbol: "",
        price: 0,
      });
    }

    async consider(settings, symbol, price, alerts, meta = {}) {
      if (!Number.isFinite(price) || price <= 0) return;
      const basis = meta.basis || "mark";
      const note = meta.note ? ` ${meta.note}.` : "";
      const prev = this.refs[symbol];
      if (prev == null) {
        this.refs[symbol] = price;
      } else if (settings.onMove) {
        const move = ((price - prev) / prev) * 100;
        if (Math.abs(move) >= settings.movePct) {
          const dir = move > 0 ? "up" : "down";
          await this.emit(settings, {
            kind: "move",
            title: `${symbol} ${dir} ${Math.abs(move).toFixed(2)}% · ${basis}`,
            body: `${symbol} ${basis} printed ${price} after a ${move.toFixed(2)}% move.${note}`,
            symbol,
            price,
            basis,
          });
          this.refs[symbol] = price;
        }
      } else {
        this.refs[symbol] = price;
      }

      for (const alert of alerts) {
        if (alert.symbol !== symbol || !alert.view) continue;
        const view = alert.view;
        const room = Number(view.distance_pct);
        const inZone = Number.isFinite(room) && room > 0 && room <= settings.warningPct;
        const key = alert.id;
        if (settings.onWarning && inZone && !this.warnState[key]) {
          await this.emit(settings, {
            kind: "warning",
            title: `${symbol} entered the warning zone · ${basis}`,
            body: `${symbol} ${basis} is ${room.toFixed(2)}% from ${alert.direction} ${alert.trigger}.${note}`,
            symbol,
            price,
            basis,
          });
        }
        this.warnState[key] = inZone;

        if (settings.onAlarm && view.alarm && !this.alarmState[key]) {
          await this.emit(settings, {
            kind: "alarm",
            title: `${symbol} alarm triggered · ${basis}`,
            body: `${symbol} ${basis} ${price} crossed ${alert.direction} ${alert.trigger}.${note}`,
            symbol,
            price,
            basis,
          });
        }
        this.alarmState[key] = Boolean(view.alarm);
      }
    }
  }

  window.FlatlinePing = Ping;
})();
