import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fundingAgainstSide, wickMove } from "../safety.mjs";
import { evaluateBoard } from "./eval.mjs";
import { readJson, writeJsonAtomic } from "./store.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MASK = "********";
const KEY_RE = /^flw_[a-f0-9]{32}$/;

export function newWatchKey() {
  return `flw_${crypto.randomBytes(16).toString("hex")}`;
}

export function validWatchKey(value) {
  return KEY_RE.test(String(value || ""));
}

function maskSecret(value) {
  return value ? MASK : "";
}

function keepSecret(incoming, previous) {
  const next = String(incoming || "").trim();
  if (!next || next === MASK) return String(previous || "");
  return next;
}

export function maskChannels(channels = {}) {
  return {
    webhook: channels.webhook ? MASK : "",
    webhookSet: Boolean(channels.webhook),
    telegram: {
      botToken: maskSecret(channels.telegram?.botToken),
      chatId: channels.telegram?.chatId || "",
      botTokenSet: Boolean(channels.telegram?.botToken),
    },
    ntfy: {
      topicUrl: channels.ntfy?.topicUrl || "",
      token: maskSecret(channels.ntfy?.token),
      tokenSet: Boolean(channels.ntfy?.token),
    },
    pushover: {
      appToken: maskSecret(channels.pushover?.appToken),
      userKey: maskSecret(channels.pushover?.userKey),
      appTokenSet: Boolean(channels.pushover?.appToken),
      userKeySet: Boolean(channels.pushover?.userKey),
    },
  };
}

function cleanAlert(alert = {}) {
  return {
    id: String(alert.id || "").slice(0, 64),
    symbol: String(alert.symbol || "").slice(0, 32),
    direction: String(alert.direction || "BELOW").toUpperCase() === "ABOVE" ? "ABOVE" : "BELOW",
    trigger: Number(alert.trigger) || 0,
    entry: Number(alert.entry) || 0,
    label: String(alert.label || "").slice(0, 48),
    note: String(alert.note || "").slice(0, 80),
    latched: Boolean(alert.latched),
    silenced: Boolean(alert.silenced),
    snooze_until_ms: Number(alert.snooze_until_ms) || 0,
    triggered_at_ms: Number(alert.triggered_at_ms) || 0,
    warn_on: alert.warn_on !== false,
    warn_pct: Math.max(0, Number(alert.warn_pct ?? 2) || 0),
    trailing: Boolean(alert.trailing),
    trail_pct: Math.max(0.1, Number(alert.trail_pct) || 2),
    trail_amount: Math.max(0, Number(alert.trail_amount) || 0),
    peak_price: Number(alert.peak_price) || 0,
  };
}

function emptyWatch(key) {
  return {
    key,
    enabled: false,
    source: "hyperliquid",
    basis: "mark",
    alerts: [],
    rules: {
      fundOn: false,
      fundThr: 0.05,
      wickOn: false,
      wickPct: 2.5,
      feedGuard: true,
      feedTimeout: 15,
      repeatMinutes: 5,
    },
    channels: {
      webhook: "",
      telegram: { botToken: "", chatId: "" },
      ntfy: { topicUrl: "", token: "" },
      pushover: { appToken: "", userKey: "" },
    },
    views: {},
    incidents: [],
    dedupe: {},
    wickTape: {},
    fundSign: {},
    feedLost: false,
    updatedAt: Date.now(),
  };
}

export function createWatcher({
  statePath = process.env.FLATLINE_WATCHER_STATE || path.join(root, "data", "watcher-state.json"),
  getSnapshot,
  evaluate,
  dispatch,
  now = () => Date.now(),
  intervalMs = 1000,
} = {}) {
  const startedAt = now();
  let timer = null;
  let lastTickAt = 0;
  let ticking = false;
  let store = readJson(statePath, { watches: {} });
  if (!store || typeof store !== "object" || !store.watches) store = { watches: {} };

  function persist() {
    writeJsonAtomic(statePath, store);
  }

  function getWatch(key) {
    if (!validWatchKey(key)) return null;
    return store.watches[key] || null;
  }

  function ensureWatch(key) {
    if (!validWatchKey(key)) throw new Error("watch key is invalid");
    if (!store.watches[key]) store.watches[key] = emptyWatch(key);
    return store.watches[key];
  }

  function publicWatch(watch) {
    return {
      ok: true,
      enabled: Boolean(watch.enabled),
      source: watch.source,
      basis: watch.basis,
      alerts: watch.alerts,
      rules: watch.rules,
      channels: maskChannels(watch.channels),
      views: watch.views,
      incidents: watch.incidents.slice(0, 80),
      feedLost: Boolean(watch.feedLost),
      updatedAt: watch.updatedAt,
      lastTickAt,
    };
  }

  function note(watch, kind, title, extra = {}) {
    watch.incidents.unshift({ at: now(), kind, title, ...extra });
    watch.incidents = watch.incidents.slice(0, 200);
  }

  async function send(watch, kind, title, body, extra = {}) {
    const payload = { kind, title, body, symbol: extra.symbol || "", price: extra.price || 0 };
    const jobs = [];
    if (watch.channels.webhook) jobs.push(dispatch("webhook", { url: watch.channels.webhook }, payload));
    if (watch.channels.telegram?.botToken && watch.channels.telegram?.chatId) {
      jobs.push(dispatch("telegram", watch.channels.telegram, payload));
    }
    if (watch.channels.ntfy?.topicUrl) jobs.push(dispatch("ntfy", watch.channels.ntfy, payload));
    if (watch.channels.pushover?.appToken && watch.channels.pushover?.userKey) {
      jobs.push(dispatch("pushover", watch.channels.pushover, payload));
    }
    await Promise.allSettled(jobs);
  }

  function shouldSend(watch, key, cooldownMs) {
    const prev = watch.dedupe[key] || 0;
    if (now() - prev < cooldownMs) return false;
    watch.dedupe[key] = now();
    return true;
  }

  async function evaluateWatch(watch) {
    if (!watch.enabled || !watch.alerts.length) {
      watch.views = {};
      watch.feedLost = false;
      return;
    }
    const snap = getSnapshot(watch.source, watch.basis);
    const timeout = Math.max(5, Number(watch.rules.feedTimeout) || 15) * 1000;
    const warming = !snap?.fetched_at && now() - startedAt < timeout;
    if (warming) return;
    const stale = !snap?.fetched_at || now() - snap.fetched_at > timeout;
    if (watch.rules.feedGuard !== false && stale) {
      if (!watch.feedLost) {
        watch.feedLost = true;
        note(watch, "disconnect", "feed lost");
        if (shouldSend(watch, "disconnect", 60_000)) {
          await send(watch, "disconnect", "FLATLINE feed lost", "live prices stopped while the server watch is armed.");
        }
      }
      return;
    }
    if (watch.feedLost && !stale) {
      watch.feedLost = false;
      note(watch, "reconnect", "feed restored");
    }

    const prices = Object.entries(snap.prices || {}).map(([symbol, price]) => ({ symbol, price }));
    let rows;
    try {
      rows = evaluate ? await evaluate(watch.alerts, prices, now()) : evaluateBoard(watch.alerts, prices, now());
    } catch {
      rows = evaluateBoard(watch.alerts, prices, now());
    }

    const byId = new Map(rows.map((row) => [row.id, row]));
    watch.alerts = watch.alerts.map((alert) => {
      const row = byId.get(alert.id);
      if (!row) return alert;
      return {
        ...alert,
        latched: row.latched,
        silenced: row.silenced,
        snooze_until_ms: row.snooze_until_ms,
        triggered_at_ms: row.triggered_at_ms,
        peak_price: Number(row.peak_price) || alert.peak_price || 0,
      };
    });
    watch.views = Object.fromEntries(rows.map((row) => [row.id, row]));

    for (const row of rows) {
      if (row.warning && shouldSend(watch, `warn:${row.id}`, 60_000)) {
        note(watch, "warning", `${row.symbol} warning`, { symbol: row.symbol, price: row.price, trigger: row.effective_trigger });
        await send(watch, "warning", `${row.symbol} warning`, `${row.symbol} is ${Number(row.distance_pct).toFixed(2)}% from ${row.direction} ${row.effective_trigger}.`, row);
      }
      if (row.alarm) {
        const firstKey = `breach:${row.id}`;
        const repeatKey = `repeat:${row.id}`;
        const repeatMs = Math.max(0, Number(watch.rules.repeatMinutes) || 0) * 60_000;
        const first = !watch.dedupe[firstKey];
        const repeat = !first && repeatMs > 0 && now() - (watch.dedupe[repeatKey] || 0) >= repeatMs;
        if (first || repeat) {
          watch.dedupe[firstKey] = now();
          watch.dedupe[repeatKey] = now();
          note(watch, "breach", `${row.symbol} breached`, { symbol: row.symbol, price: row.price, trigger: row.effective_trigger });
          await send(watch, "alarm", `${row.symbol} alarm triggered`, `${row.symbol} ${row.price} crossed ${row.direction} ${row.effective_trigger}.`, row);
        }
      } else {
        delete watch.dedupe[`breach:${row.id}`];
        delete watch.dedupe[`repeat:${row.id}`];
      }
      const alert = watch.alerts.find((item) => item.id === row.id);
      if (alert?.trailing && row.peak_price && row.effective_trigger !== alert.trigger) {
        const mark = `trail:${row.id}:${row.peak_price}`;
        if (!watch.dedupe[mark]) {
          watch.dedupe[mark] = now();
          note(watch, "trail", `${row.symbol} trail ${row.effective_trigger}`, { symbol: row.symbol, price: row.price, trigger: row.effective_trigger });
        }
      }
    }

    const symbols = new Set(watch.alerts.map((alert) => alert.symbol));
    for (const symbol of symbols) {
      const price = snap.prices?.[symbol];
      if (!Number.isFinite(price)) continue;
      const tape = watch.wickTape[symbol] || [];
      tape.push({ at: now(), price });
      watch.wickTape[symbol] = tape.filter((item) => now() - item.at <= 60_000);
      if (watch.rules.wickOn) {
        const wick = wickMove(watch.wickTape[symbol], now(), 60_000);
        const wickPct = wick ? Math.max(Math.abs(wick.movePct), wick.rangePct) : 0;
        if (wick && wickPct >= watch.rules.wickPct && shouldSend(watch, `wick:${symbol}`, 60_000)) {
          note(watch, "wick", `${symbol} wick ${wickPct.toFixed(2)}%`, { symbol, price });
          await send(watch, "wick", `${symbol} 1m wick ${wickPct.toFixed(2)}%`, `${symbol} moved ${wickPct.toFixed(2)}% inside one minute.`, { symbol, price });
        }
      }
      if (watch.rules.fundOn) {
        const hourly = Number(snap.quotes?.[symbol]?.fundingHourly);
        const hourlyPct = hourly * 100;
        const alert = watch.alerts.find((item) => item.symbol === symbol);
        const against = fundingAgainstSide(hourly, alert?.direction);
        const spike = Number.isFinite(hourlyPct) && Math.abs(hourlyPct) >= watch.rules.fundThr;
        const prev = watch.fundSign[symbol];
        const sign = Number.isFinite(hourly) ? Math.sign(hourly) : 0;
        const flipped = prev != null && sign && prev && sign !== prev && against;
        if (Number.isFinite(hourly)) watch.fundSign[symbol] = sign;
        if ((spike || flipped) && shouldSend(watch, `fund:${symbol}`, 300_000)) {
          note(watch, "funding", `${symbol} funding ${hourlyPct.toFixed(4)}%/hr`, { symbol, price });
          await send(watch, "funding", `${symbol} funding ${hourlyPct.toFixed(4)}%/hr`, flipped ? `${symbol} funding flipped against the armed side.` : `${symbol} funding exceeded ${watch.rules.fundThr}%/hr.`, { symbol, price });
        }
      }
    }
    watch.updatedAt = now();
  }

  async function tickOnce() {
    if (ticking) return;
    ticking = true;
    try {
      for (const watch of Object.values(store.watches)) {
        await evaluateWatch(watch);
      }
      lastTickAt = now();
      persist();
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tickOnce().catch(() => {});
    }, intervalMs);
    tickOnce().catch(() => {});
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  function status() {
    const watches = Object.values(store.watches);
    const activeLines = watches.reduce((sum, watch) => sum + (watch.enabled ? watch.alerts.length : 0), 0);
    return {
      ok: true,
      watching: activeLines > 0,
      watches: watches.filter((watch) => watch.enabled).length,
      activeLines,
      lastTickAt,
      startedAt,
      uptimeMs: now() - startedAt,
    };
  }

  function read(key) {
    const watch = getWatch(key);
    if (!watch) return null;
    return publicWatch(watch);
  }

  function sync(key, body = {}) {
    const watch = ensureWatch(key);
    const prev = watch.channels;
    watch.enabled = body.enabled !== false;
    watch.source = body.source === "binance" ? "binance" : "hyperliquid";
    watch.basis = String(body.basis || "mark");
    watch.alerts = Array.isArray(body.alerts) ? body.alerts.slice(0, 32).map(cleanAlert).filter((alert) => alert.id && alert.symbol && alert.trigger > 0) : [];
    watch.rules = {
      fundOn: Boolean(body.rules?.fundOn),
      fundThr: Math.max(0.001, Number(body.rules?.fundThr) || 0.05),
      wickOn: Boolean(body.rules?.wickOn),
      wickPct: Math.max(0.1, Number(body.rules?.wickPct) || 2.5),
      feedGuard: body.rules?.feedGuard !== false,
      feedTimeout: Math.max(5, Number(body.rules?.feedTimeout) || 15),
      repeatMinutes: Math.max(0, Number(body.rules?.repeatMinutes ?? 5) || 0),
    };
    const channels = body.channels && typeof body.channels === "object" ? body.channels : {};
    watch.channels = {
      webhook: keepSecret(channels.webhook, prev.webhook),
      telegram: {
        botToken: keepSecret(channels.telegram?.botToken, prev.telegram?.botToken),
        chatId: String(channels.telegram?.chatId || prev.telegram?.chatId || "").trim(),
      },
      ntfy: {
        topicUrl: String(channels.ntfy?.topicUrl || "").trim(),
        token: keepSecret(channels.ntfy?.token, prev.ntfy?.token),
      },
      pushover: {
        appToken: keepSecret(channels.pushover?.appToken, prev.pushover?.appToken),
        userKey: keepSecret(channels.pushover?.userKey, prev.pushover?.userKey),
      },
    };
    watch.updatedAt = now();
    persist();
    return publicWatch(watch);
  }

  function disarm(key, { id, all } = {}) {
    const watch = getWatch(key);
    if (!watch) return null;
    if (all) {
      watch.alerts = [];
      watch.views = {};
      watch.enabled = false;
      note(watch, "disarm", "disarmed all server lines");
    } else if (id) {
      watch.alerts = watch.alerts.filter((alert) => alert.id !== id);
      delete watch.views[id];
      delete watch.dedupe[`breach:${id}`];
      delete watch.dedupe[`repeat:${id}`];
      note(watch, "disarm", `disarmed ${id}`);
    }
    watch.updatedAt = now();
    persist();
    return publicWatch(watch);
  }

  return {
    start,
    stop,
    tickOnce,
    status,
    read,
    sync,
    disarm,
    statePath,
    store: () => store,
  };
}
