const STORE = "flatline.v1";
const QUICK = ["BTC", "ETH", "SOL", "HYPE", "DOGE"];
const REST_FALLBACK_MS = 1500;
const REST_RECONCILE_MS = 5000;
const STALE_MS = 5000;
const TAPE_MAX = 90;

const siren = new window.FlatlineSiren();
const pings = new window.FlatlinePing();
const overnight = new window.FlatlineOvernight();
const state = {
  source: "hyperliquid",
  basis: "mark",
  symbol: "BTC",
  direction: "BELOW",
  alerts: [],
  sound: "klaxon",
  volume: 0.86,
  sleepArmed: false,
  prices: {},
  quotes: {},
  priceNotes: {},
  symbols: [],
  sim: {},
  market: null,
  lastBeat: 0,
  testing: false,
  holdTimer: null,
  holdStart: 0,
  wakeLock: null,
  tape: {},
  lastHero: null,
  lastCard: {},
  hover: null,
  transport: "rest",
  wsLive: false,
  quoteSeq: 0,
  symbolAt: {},
  restInFlight: false,
  restQueued: false,
  restSeq: 0,
  appliedRestSeq: 0,
  evalInFlight: false,
  evalQueued: false,
  pollTimer: null,
  ping: {
    moveMode: "2",
    customMove: 3,
    warningPct: 2,
    onMove: true,
    onWarning: true,
    onAlarm: true,
    chime: true,
    browser: false,
    webhook: "",
  },
  wakeLockOn: true,
  feedGuard: true,
  feedTimeout: 15,
  escalate: true,
  holdDisarm: true,
  fundOn: false,
  fundThr: 0.05,
  wickOn: false,
  wickPct: 2.5,
  channels: {
    telegram: { botToken: "", chatId: "" },
    ntfy: { topicUrl: "", token: "" },
    pushover: { appToken: "", userKey: "" },
  },
  wallet: "",
  walletRemember: false,
  imported: [],
  warnChimeAt: 0,
  feedLost: false,
  wickTape: {},
  fundSide: {},
  serverWatchOn: false,
  watchKey: "",
  repeatMinutes: 5,
  serverWatchLive: false,
  serverWatchLines: 0,
};

const $ = (id) => document.getElementById(id);

function uid() {
  return `ln_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function loadLocal() {
  try {
    return JSON.parse(localStorage.getItem(STORE) || "null");
  } catch {
    return null;
  }
}

function cleanAlert(alert) {
  return {
    id: alert.id,
    symbol: alert.symbol,
    direction: alert.direction,
    trigger: alert.trigger,
    entry: alert.entry || 0,
    label: alert.label || "",
    note: alert.note || "",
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

function cleanPing(ping) {
  const moveMode = ["1", "2", "5", "custom"].includes(ping?.moveMode) ? ping.moveMode : "2";
  return {
    moveMode,
    customMove: Math.max(0.1, Number(ping?.customMove) || 3),
    warningPct: Math.max(0.1, Number(ping?.warningPct) || 2),
    onMove: ping?.onMove !== false,
    onWarning: ping?.onWarning !== false,
    onAlarm: ping?.onAlarm !== false,
    chime: ping?.chime !== false,
    browser: Boolean(ping?.browser),
    webhook: typeof ping?.webhook === "string" ? ping.webhook.trim() : "",
    telegram: {
      botToken: typeof ping?.telegram?.botToken === "string" ? ping.telegram.botToken.trim() : "",
      chatId: typeof ping?.telegram?.chatId === "string" ? ping.telegram.chatId.trim() : "",
    },
    ntfy: {
      topicUrl: typeof ping?.ntfy?.topicUrl === "string" ? ping.ntfy.topicUrl.trim() : "",
      token: typeof ping?.ntfy?.token === "string" ? ping.ntfy.token.trim() : "",
    },
    pushover: {
      appToken: typeof ping?.pushover?.appToken === "string" ? ping.pushover.appToken.trim() : "",
      userKey: typeof ping?.pushover?.userKey === "string" ? ping.pushover.userKey.trim() : "",
    },
  };
}

function snapshot() {
  return {
    source: state.source,
    basis: state.basis,
    symbol: state.symbol,
    alerts: state.alerts.map(cleanAlert),
    sound: state.sound,
    volume: state.volume,
    sleepArmed: state.sleepArmed,
    ping: cleanPing(state.ping),
    wakeLockOn: state.wakeLockOn,
    feedGuard: state.feedGuard,
    feedTimeout: state.feedTimeout,
    escalate: state.escalate,
    holdDisarm: state.holdDisarm,
    fundOn: state.fundOn,
    fundThr: state.fundThr,
    wickOn: state.wickOn,
    wickPct: state.wickPct,
    channels: state.channels,
    wallet: state.walletRemember ? state.wallet : "",
    walletRemember: state.walletRemember,
    serverWatchOn: state.serverWatchOn,
    watchKey: state.watchKey,
    repeatMinutes: state.repeatMinutes,
  };
}

let lastSaved = "";
let saveTimer = null;

function persist() {
  const data = snapshot();
  const raw = JSON.stringify(data);
  if (raw === lastSaved) return;
  lastSaved = raw;
  localStorage.setItem(STORE, raw);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fetch("/api/state", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alerts: data.alerts, settings: data }),
    }).catch(() => {});
    syncServerWatch().catch(() => {});
  }, 200);
}

function watchHeaders() {
  return {
    "content-type": "application/json",
    "x-flatline-watch-key": state.watchKey,
  };
}

function ensureWatchKey() {
  if (/^flw_[a-f0-9]{32}$/.test(state.watchKey)) return state.watchKey;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  state.watchKey = `flw_${[...bytes].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  return state.watchKey;
}

function watchPayload() {
  return {
    enabled: state.serverWatchOn,
    source: state.source,
    basis: state.basis,
    alerts: state.alerts.map(cleanAlert),
    rules: {
      fundOn: state.fundOn,
      fundThr: state.fundThr,
      wickOn: state.wickOn,
      wickPct: state.wickPct,
      feedGuard: state.feedGuard,
      feedTimeout: state.feedTimeout,
      repeatMinutes: state.repeatMinutes,
    },
    channels: {
      webhook: state.ping.webhook,
      telegram: state.channels.telegram,
      ntfy: state.channels.ntfy,
      pushover: state.channels.pushover,
    },
  };
}

async function syncServerWatch() {
  if (!state.watchKey) return;
  try {
    const res = await fetch("/api/watcher/state", {
      method: "PUT",
      headers: watchHeaders(),
      body: JSON.stringify(watchPayload()),
    });
    state.serverWatchLive = res.ok && state.serverWatchOn;
    if (res.ok) {
      const data = await res.json();
      state.serverWatchLines = Array.isArray(data.alerts) ? data.alerts.length : 0;
    }
  } catch {
    state.serverWatchLive = false;
  }
  renderWatchStatus();
}

async function refreshWatchStatus() {
  try {
    const res = await fetch("/api/watcher/status", { cache: "no-store" });
    if (!res.ok) throw new Error("no watcher");
    const data = await res.json();
    state.serverWatchLive = Boolean(state.serverWatchOn && data.ok);
    if (state.serverWatchOn) state.serverWatchLines = state.alerts.length;
  } catch {
    state.serverWatchLive = false;
  }
  renderWatchStatus();
}

function renderWatchStatus() {
  const pill = $("watchStatus");
  if (!pill) return;
  const lines = state.serverWatchLines || state.alerts.length;
  pill.textContent = state.serverWatchLive
    ? `SERVER WATCHING · ${lines} LINE${lines === 1 ? "" : "S"}`
    : "BROWSER ONLY";
  window.flatlineDesktop?.setArmedCount?.(state.alerts.length);
}

function applySaved(saved) {
  if (!saved) return;
  state.source = saved.source === "binance" ? "binance" : "hyperliquid";
  state.basis = normalizeBasis(saved.basis, state.source);
  state.symbol = saved.symbol || "BTC";
  state.alerts = Array.isArray(saved.alerts) ? saved.alerts.map(cleanAlert) : [];
  state.sound = saved.sound || "klaxon";
  state.volume = Number(saved.volume ?? 0.86);
  state.sleepArmed = Boolean(saved.sleepArmed);
  state.ping = cleanPing({ ...(saved.ping || state.ping), ...(saved.channels || {}) });
  state.wakeLockOn = saved.wakeLockOn !== false;
  state.feedGuard = saved.feedGuard !== false;
  state.feedTimeout = Math.max(5, Number(saved.feedTimeout) || 15);
  state.escalate = saved.escalate !== false;
  state.holdDisarm = saved.holdDisarm !== false;
  state.fundOn = Boolean(saved.fundOn);
  state.fundThr = Math.max(0.001, Number(saved.fundThr) || 0.05);
  state.wickOn = Boolean(saved.wickOn);
  state.wickPct = Math.max(0.1, Number(saved.wickPct) || 2.5);
  state.channels = {
    telegram: state.ping.telegram,
    ntfy: state.ping.ntfy,
    pushover: state.ping.pushover,
  };
  state.walletRemember = Boolean(saved.walletRemember);
  state.wallet = state.walletRemember ? String(saved.wallet || "") : "";
  state.serverWatchOn = Boolean(saved.serverWatchOn);
  state.watchKey = String(saved.watchKey || state.watchKey || "");
  state.repeatMinutes = Math.max(0, Number(saved.repeatMinutes ?? 5) || 0);
}

function fmtPrice(n) {
  if (!Number.isFinite(n)) return "—";
  if (n >= 1000) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString(undefined, { maximumFractionDigits: 4 });
  return n.toLocaleString(undefined, { maximumSignificantDigits: 6 });
}

function fmtPct(n) {
  if (!Number.isFinite(n)) return "—";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}

function venueSource() {
  return state.market?.source || state.source;
}

function normalizeBasis(basis, source = venueSource()) {
  if (window.FlatlineRuntime?.normalizeBasis) return window.FlatlineRuntime.normalizeBasis(basis, source);
  const value = String(basis || "mark").toLowerCase();
  if (source === "binance") return value === "last" || value === "mid" ? "last" : "mark";
  return value === "mid" || value === "last" ? "mid" : "mark";
}

function selectedQuote(symbol) {
  const quote = state.quotes[symbol];
  if (window.FlatlineRuntime?.selectQuote) {
    return window.FlatlineRuntime.selectQuote(quote, state.basis, venueSource());
  }
  const price = state.prices[symbol];
  return { price: Number.isFinite(price) ? price : null, basis: "mark", wanted: "mark", fallback: false, note: "" };
}

function applyQuotes() {
  if (window.FlatlineRuntime?.pricesFromQuotes && Object.keys(state.quotes).length) {
    const selected = window.FlatlineRuntime.pricesFromQuotes(state.quotes, state.basis, venueSource());
    state.prices = selected.prices;
    state.priceNotes = selected.notes;
    return;
  }
  state.priceNotes = {};
}

function resetTape() {
  state.tape = {};
  state.lastHero = null;
  state.lastCard = {};
  state.quotes = {};
  state.prices = {};
  state.priceNotes = {};
  state.symbolAt = {};
  state.quoteSeq = 0;
  state.appliedRestSeq = 0;
  pings.resetRefs();
}

function watchedCoins() {
  return [...new Set([state.symbol, ...state.alerts.map((alert) => alert.symbol)].filter(Boolean))];
}

function quotePatch(prev, patch) {
  if (window.FlatlineRuntime?.applyQuotePatch) return window.FlatlineRuntime.applyQuotePatch(prev, patch);
  const base = prev && typeof prev === "object" ? prev : { mark: null, mid: null, last: null };
  const next = {
    mark: Object.prototype.hasOwnProperty.call(patch || {}, "mark") ? patch.mark : base.mark ?? null,
    mid: Object.prototype.hasOwnProperty.call(patch || {}, "mid") ? patch.mid : base.mid ?? null,
    last: Object.prototype.hasOwnProperty.call(patch || {}, "last") ? patch.last : base.last ?? null,
  };
  for (const key of ["funding", "fundingRate", "fundingHourly", "funding8h", "fundingAnnual"]) {
    next[key] = Object.prototype.hasOwnProperty.call(patch || {}, key) ? patch[key] : base[key] ?? null;
  }
  return next;
}

function fresherThan(current, incoming) {
  if (window.FlatlineRuntime?.acceptFresher) return window.FlatlineRuntime.acceptFresher(current, incoming);
  if (Number.isFinite(incoming?.seq) && Number.isFinite(current?.seq) && incoming.seq < current.seq) return false;
  if (Number.isFinite(incoming?.at) && Number.isFinite(current?.at) && incoming.at < current.at) return false;
  return true;
}

function pushWatchedTape() {
  for (const [symbol, price] of Object.entries(livePrices())) {
    if (symbol === state.symbol || state.alerts.some((alert) => alert.symbol === symbol)) {
      pushTape(symbol, price);
    }
  }
}

function syncStream() {
  window.FlatlineStream?.start({
    source: state.source,
    basis: normalizeBasis(state.basis, state.source),
    coins: watchedCoins(),
    onQuotes: ingestWsQuotes,
    onStatus: (status) => {
      const live = Boolean(status?.connected);
      if (state.wsLive === live) return;
      state.wsLive = live;
      if (!live) state.transport = "rest";
      schedulePoll();
      renderLive();
    },
  });
}

function livePrices() {
  return { ...state.prices, ...state.sim };
}

function priceRows() {
  return Object.entries(livePrices()).map(([symbol, price]) => ({ symbol, price }));
}

function movePct() {
  if (state.ping.moveMode === "custom") return Math.max(0.1, Number(state.ping.customMove) || 3);
  return Number(state.ping.moveMode) || 2;
}

function pingSettings() {
  const ping = cleanPing(state.ping);
  return {
    ...ping,
    movePct: movePct(),
    warningPct: Math.max(0.1, Number(state.ping.warningPct) || 2),
    telegram: state.channels.telegram,
    ntfy: state.channels.ntfy,
    pushover: state.channels.pushover,
  };
}

function logIncident(kind, title, extra = {}) {
  overnight.push({ kind, title, ...extra });
}

function pushTape(symbol, price) {
  if (!Number.isFinite(price) || price <= 0) return;
  const rows = state.tape[symbol] || [];
  const last = rows[rows.length - 1];
  if (last && last.price === price && Date.now() - last.at < 800) return;
  rows.push({ at: Date.now(), price });
  state.tape[symbol] = rows.slice(-TAPE_MAX);
}

async function fetchMarket() {
  let data = null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`/api/market?source=${state.source}`, { cache: "no-store", signal: ctrl.signal });
    if (res.ok) data = await res.json();
  } catch {
    data = null;
  } finally {
    clearTimeout(timer);
  }
  if (!data?.ok) data = await window.FlatlineRuntime.market(state.source);
  if (!data?.ok) throw new Error(data?.error || "feed failed");
  return data;
}

function ingestRest(data, startedAt, seq) {
  if (!fresherThan({ seq: state.appliedRestSeq, at: 0 }, { seq, at: startedAt })) return false;
  if (state.market?.source && data.source && state.market.source !== data.source) resetTape();
  state.market = data;
  const quotes = data.quotes && typeof data.quotes === "object" ? { ...data.quotes } : {};
  if (!Object.keys(quotes).length && data.prices) {
    for (const [symbol, price] of Object.entries(data.prices)) {
      const n = Number(price);
      if (Number.isFinite(n) && n > 0) quotes[symbol] = { mark: n, mid: null, last: null };
    }
  }
  let applied = 0;
  for (const [symbol, quote] of Object.entries(quotes)) {
    if ((state.symbolAt[symbol] || 0) > startedAt) continue;
    state.quotes[symbol] = quotePatch(state.quotes[symbol], quote);
    state.symbolAt[symbol] = startedAt;
    applied += 1;
  }
  state.symbols = data.symbols || Object.keys(state.quotes);
  state.appliedRestSeq = seq;
  if (applied) {
    state.quoteSeq += 1;
    state.lastBeat = Date.now();
    if (!state.wsLive) state.transport = "rest";
  } else if (!state.lastBeat) {
    state.lastBeat = Date.now();
  }
  applyQuotes();
  return true;
}

function ingestWsQuotes(quotes) {
  const at = Date.now();
  let applied = 0;
  for (const [symbol, patch] of Object.entries(quotes || {})) {
    if (!fresherThan({ at: state.symbolAt[symbol] || 0 }, { at })) continue;
    state.quotes[symbol] = quotePatch(state.quotes[symbol], patch);
    state.symbolAt[symbol] = at;
    applied += 1;
  }
  if (!applied) return;
  state.quoteSeq += 1;
  state.lastBeat = at;
  state.transport = "ws";
  state.wsLive = true;
  if (!state.market) {
    state.market = { ok: true, source: state.source, fetched_at: at, symbols: Object.keys(state.quotes) };
  } else {
    state.market = { ...state.market, fetched_at: at };
  }
  if (!state.symbols.length) state.symbols = Object.keys(state.quotes);
  applyQuotes();
  pushWatchedTape();
  refreshBoard();
}

async function evalBoard(op = "eval", ackIds = [], snoozeMs = 300000) {
  const payload = {
    op,
    now_ms: Date.now(),
    snooze_ms: snoozeMs,
    ack_ids: ackIds,
    prices: priceRows(),
    alerts: state.alerts.map(cleanAlert),
  };
  let data = null;
  try {
    const res = await fetch("/api/eval", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) data = await res.json();
  } catch {
    data = null;
  }
  if (!data?.ok) data = await window.FlatlineRuntime.evaluate(payload);
  if (!data?.ok) throw new Error(data?.error || "engine failed");
  const byId = new Map(data.alerts.map((row) => [row.id, row]));
  state.alerts = state.alerts.map((alert) => {
    const row = byId.get(alert.id);
    if (!row) return alert;
    return {
      ...alert,
      latched: row.latched,
      silenced: row.silenced,
      snooze_until_ms: row.snooze_until_ms,
      triggered_at_ms: row.triggered_at_ms,
      peak_price: Number(row.peak_price) || alert.peak_price || 0,
      view: row,
    };
  });
  return data;
}

function setLive(kind, label) {
  $("liveLabel").textContent = label;
  $("heartbeat").className = `dot ${kind}`;
}

function flash(el, prev, next) {
  if (!el || !Number.isFinite(prev) || !Number.isFinite(next) || prev === next) return;
  el.classList.remove("tick-up", "tick-down");
  void el.offsetWidth;
  el.classList.add(next > prev ? "tick-up" : "tick-down");
}

function warningRows() {
  return state.alerts.filter((alert) => alert.view?.warning && !alert.view?.alarm);
}

function cardiacTone() {
  if (alarmingRows().length) return "flatline";
  if (warningRows().length) return "elevated";
  const near = nearestLine();
  const severity = near?.view?.severity;
  if (severity === "APPROACHING" || severity === "CRITICAL" || severity === "WARNING") return "elevated";
  return "sinus";
}

function drawSpark() {
  const scope = window.FlatlineScope;
  if (!scope) return;
  scope.update({
    rows: state.tape[state.symbol] || [],
    price: livePrices()[state.symbol],
    lines: state.alerts.filter((alert) => alert.symbol === state.symbol),
    hover: state.hover,
    tone: cardiacTone(),
    symbol: state.symbol,
  });
}

function drawAlarmWave() {
  window.FlatlineScope?.drawEcg($("alarmWave"), true);
}

function nearestLine() {
  const price = livePrices()[state.symbol];
  const lines = state.alerts.filter((alert) => alert.symbol === state.symbol && alert.view);
  if (!lines.length || !Number.isFinite(price)) return null;
  return lines.slice().sort((a, b) => Math.abs(a.view.distance_pct) - Math.abs(b.view.distance_pct))[0];
}

function renderHero() {
  $("heroSymbol").textContent = state.symbol;
  const price = livePrices()[state.symbol];
  $("heroPrice").textContent = fmtPrice(price);
  flash($("heroPrice"), state.lastHero, price);
  if (Number.isFinite(state.lastHero) && Number.isFinite(price) && state.lastHero !== price) {
    const delta = ((price - state.lastHero) / state.lastHero) * 100;
    $("tickDelta").textContent = `${delta > 0 ? "up" : "down"} ${fmtPct(delta)}`;
    $("tickDelta").className = `tick-delta ${delta > 0 ? "up" : "down"}`;
  } else if (!Number.isFinite(price)) {
    $("tickDelta").textContent = "no print";
    $("tickDelta").className = "tick-delta";
  }
  if (Number.isFinite(price)) state.lastHero = price;
  const picked = selectedQuote(state.symbol);
  const used = picked.basis || "mark";
  $("sourceKicker").textContent = `${state.market?.source || state.source} perp · ${used}`;
  const note = state.sim[state.symbol] ? "" : (picked.note || state.priceNotes[state.symbol] || "");
  $("basisNote").hidden = !note;
  $("basisNote").textContent = note;

  const near = nearestLine();
  const meter = $("heroMeter");
  if (!near) {
    $("proxLabel").textContent = "no line armed";
    $("proxValue").textContent = "—";
    meter.className = "meter";
    meter.firstElementChild.style.width = "0%";
  } else {
    const view = near.view;
    $("proxLabel").textContent = `${near.direction.toLowerCase()} ${fmtPrice(near.trigger)}`;
    $("proxValue").textContent = `${fmtPct(view.distance_pct)} room · ${String(view.severity || "safe").toLowerCase()}`;
    meter.className = `meter ${String(view.severity || "safe").toLowerCase()}`;
    meter.firstElementChild.style.width = `${Math.max(4, Number(view.score || 0))}%`;
  }

  const pills = $("pills");
  pills.replaceChildren();
  for (const symbol of QUICK) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `tab${state.symbol === symbol ? " active" : ""}`;
    btn.textContent = symbol;
    btn.addEventListener("click", () => {
      state.symbol = symbol;
      state.lastHero = livePrices()[symbol] || null;
      persist();
      syncStream();
      render();
    });
    pills.append(btn);
  }
  document.querySelectorAll("[data-source]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.source === state.source);
  });
  const alt = venueSource() === "binance" ? "last" : "mid";
  const altBtn = $("basisAlt");
  altBtn.dataset.basis = alt;
  altBtn.textContent = alt;
  const wanted = normalizeBasis(state.basis, venueSource());
  document.querySelectorAll("[data-basis]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.basis === wanted);
  });
  drawSpark();
}

function renderSounds() {
  const box = $("sounds");
  box.replaceChildren();
  for (const [id, name] of Object.entries(siren.names())) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = state.sound === id ? "active" : "";
    btn.textContent = name;
    btn.addEventListener("click", () => {
      state.sound = id;
      siren.setKind(id);
      persist();
      renderSounds();
    });
    box.append(btn);
  }
  $("volume").value = String(state.volume);
}

function renderAlerts() {
  const box = $("alerts");
  box.replaceChildren();
  $("boardMeta").textContent = state.alerts.length
    ? `${state.alerts.length} line${state.alerts.length === 1 ? "" : "s"} on watch`
    : "no lines yet. set a trigger before you sleep.";
  for (const alert of state.alerts) {
    const view = alert.view || {};
    const card = document.createElement("article");
    card.className = `card${view.alarm ? " triggered" : view.warning ? " warning" : ""}`;
    const sev = view.severity || "SAFE";
    const score = Number(view.score || 0);
    const price = view.price || livePrices()[alert.symbol];
    card.innerHTML = `
      <div class="card-top">
        <div>
          <h4></h4>
          <p class="label"></p>
        </div>
        <div class="px"></div>
      </div>
      <div class="meter ${sev.toLowerCase()}"><span></span></div>
      <div class="meter-row">
        <span class="sev ${sev}"></span>
        <span class="room"></span>
      </div>
      <div class="card-meta">
        <span class="trig"></span>
        <span class="note"></span>
      </div>
      <div class="card-actions">
        <button type="button" class="ghost drop-line">drop through line</button>
        <button type="button" class="danger remove">remove</button>
      </div>
    `;
    card.querySelector("h4").textContent = `${alert.symbol} ${alert.direction}`;
    card.querySelector(".label").textContent = alert.label || "untitled line";
    const px = card.querySelector(".px");
    px.textContent = fmtPrice(price);
    flash(px, state.lastCard[alert.id], price);
    if (Number.isFinite(price)) state.lastCard[alert.id] = price;
    card.querySelector(".meter > span").style.width = `${Math.max(4, score)}%`;
    card.querySelector(".sev").textContent = (view.state || "ARMED").toLowerCase();
    card.querySelector(".room").textContent = `${fmtPct(view.distance_pct)} room`;
    const liveLine = Number(view.effective_trigger) || alert.trigger;
    const peak = Number(view.peak_price) || alert.peak_price;
    card.querySelector(".trig").textContent = `trigger ${fmtPrice(liveLine)}${alert.trailing && peak ? ` · peak ${fmtPrice(peak)}` : ""}${alert.entry ? ` · entry ${fmtPrice(alert.entry)}` : ""}`;
    card.querySelector(".note").textContent = alert.note || "";
    card.querySelector(".drop-line").addEventListener("click", () => simulateDrop(alert.id));
    if (alert.silenced) {
      const rearm = document.createElement("button");
      rearm.type = "button";
      rearm.className = "ghost";
      rearm.textContent = "re-arm";
      rearm.addEventListener("click", () => {
        alert.silenced = false;
        alert.latched = false;
        persist();
        tick();
      });
      card.querySelector(".card-actions").prepend(rearm);
    }
    card.querySelector(".remove").addEventListener("click", () => {
      logIncident("disarm", `${alert.symbol} disarmed`, { symbol: alert.symbol, trigger: alert.trigger });
      state.alerts = state.alerts.filter((row) => row.id !== alert.id);
      persist();
      syncStream();
      tick();
    });
    box.append(card);
  }
}

function renderPings() {
  document.querySelectorAll("[data-move]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.move === state.ping.moveMode);
  });
  $("customMoveWrap").hidden = state.ping.moveMode !== "custom";
  $("customMove").value = String(state.ping.customMove);
  $("warningPct").value = String(state.ping.warningPct);
  $("pingMove").checked = state.ping.onMove;
  $("pingWarn").checked = state.ping.onWarning;
  $("pingAlarm").checked = state.ping.onAlarm;
  $("pingChime").checked = state.ping.chime;
  if (document.activeElement !== $("webhook")) $("webhook").value = state.ping.webhook;
  const perm = "Notification" in window ? Notification.permission : "unsupported";
  if (perm === "granted") $("noteStatus").textContent = "browser notifications are on.";
  else if (perm === "denied") $("noteStatus").textContent = "browser notifications are blocked in this browser.";
  else if (perm === "unsupported") $("noteStatus").textContent = "this browser has no notification support. webhook pings still work.";
  else $("noteStatus").textContent = "notifications are off until you enable them.";

  const log = $("pingLog");
  log.replaceChildren();
  if (!pings.log.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "no pings yet. a test ping will land here.";
    log.append(empty);
    return;
  }
  for (const row of pings.log) {
    const li = document.createElement("li");
    const time = document.createElement("span");
    time.textContent = new Date(row.at).toLocaleTimeString();
    const kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = row.kind;
    const body = document.createElement("span");
    body.textContent = row.title;
    li.append(time, kind, body);
    log.append(li);
  }
}

function alarmingRows() {
  return state.alerts.filter((alert) => alert.view?.alarm);
}

function renderOverlay() {
  const rows = alarmingRows();
  const overlay = $("overlay");
  if (!rows.length) {
    overlay.hidden = true;
    document.body.classList.remove("alarming");
    if (!state.testing) siren.stop();
    return;
  }
  const row = rows[0].view;
  overlay.hidden = false;
  document.body.classList.add("alarming");
  $("alarmSymbol").textContent = row.symbol;
  const used = selectedQuote(row.symbol).basis || "mark";
  $("alarmLine").textContent = `${fmtPrice(row.price)} ${used}  vs  ${row.direction} ${fmtPrice(row.effective_trigger || row.trigger)}`;
  const started = row.triggered_at_ms || Date.now();
  const elapsed = Math.max(0, Math.floor((Date.now() - started) / 1000));
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  $("alarmElapsed").textContent = `${mm}:${ss}`;
  drawAlarmWave();
  if (!state.testing) {
    siren.setEscalate(state.escalate);
    siren.unlock().then(() => {
      if (!siren.playing) siren.start(state.sound);
    }).catch(() => {});
  }
  window.flatlineDesktop?.triggerBreachFocus?.();
}

function renderGuards() {
  const armed = state.alerts.length > 0;
  const wakeSupported = Boolean(navigator.wakeLock?.request);
  $("wakeStatus").textContent = !wakeSupported ? "UNSUPPORTED" : state.wakeLock ? "WAKE LOCK ON" : "WAKE LOCK OFF";
  $("wakeToggle").textContent = state.wakeLockOn ? "WAKE LOCK" : "WAKE LOCK OFF";
  const quote = state.quotes[state.symbol] || {};
  const hourly = Number(quote.fundingHourly);
  $("fundRead").textContent = Number.isFinite(hourly)
    ? `funding ${(hourly * 100).toFixed(4)}%/hr · ${(Number(quote.fundingAnnual) * 100).toFixed(2)}% ann`
    : "funding —";
  const warns = warningRows();
  $("warnBanner").hidden = !warns.length || alarmingRows().length > 0;
  if (warns.length) {
    const row = warns[0].view;
    $("warnBanner").textContent = `${row.symbol} warning · ${fmtPct(row.distance_pct)} room to ${fmtPrice(row.effective_trigger || row.trigger)}`;
  }
  $("feedLost").hidden = !state.feedLost;
  renderWatchStatus();
  if (armed && state.wakeLockOn) requestWakeLock();
}

async function requestWakeLock() {
  if (!state.wakeLockOn || !state.alerts.length || !navigator.wakeLock?.request) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
  } catch {
    state.wakeLock = null;
  }
}

function checkFeedLost() {
  const armed = state.alerts.length > 0 && state.feedGuard;
  const timeout = Math.max(5, Number(state.feedTimeout) || 15) * 1000;
  const stale = !state.lastBeat || Date.now() - state.lastBeat > timeout || navigator.onLine === false;
  if (armed && stale) {
    if (!state.feedLost) {
      state.feedLost = true;
      logIncident("disconnect", "feed lost", { symbol: state.symbol });
      siren.feedLost().catch(() => {});
      pings.emit(pingSettings(), {
        kind: "disconnect",
        title: "FLATLINE feed lost",
        body: "live prices stopped while alarms are armed.",
        symbol: state.symbol,
        price: livePrices()[state.symbol] || 0,
      }).catch(() => {});
    } else {
      siren.feedLost().catch(() => {});
    }
  } else if (state.feedLost && !stale) {
    state.feedLost = false;
    logIncident("reconnect", "feed restored", { symbol: state.symbol });
  }
}

async function considerWatchPings() {
  const now = Date.now();
  const symbols = new Set([state.symbol, ...state.alerts.map((alert) => alert.symbol)]);
  for (const symbol of symbols) {
    const price = livePrices()[symbol];
    if (!Number.isFinite(price)) continue;
    const rows = state.wickTape[symbol] || [];
    rows.push({ at: now, price });
    state.wickTape[symbol] = rows.filter((row) => now - row.at <= 60000);
    if (state.wickOn) {
      const wick = window.FlatlineSafety?.wickMove(state.wickTape[symbol], now, 60000);
      const wickPct = wick ? Math.max(Math.abs(wick.movePct), wick.rangePct) : 0;
      if (wick && wickPct >= state.wickPct) {
        const key = `${symbol}:${Math.round(now / 60000)}`;
        if (state.fundSide[`wick:${key}`] !== true) {
          state.fundSide[`wick:${key}`] = true;
          logIncident("wick", `${symbol} wick ${wickPct.toFixed(2)}%`, { symbol, price, room: wickPct });
          await pings.emit(pingSettings(), {
            kind: "wick",
            title: `${symbol} 1m wick ${wickPct.toFixed(2)}%`,
            body: `${symbol} moved ${wickPct.toFixed(2)}% inside one minute.`,
            symbol,
            price,
          });
        }
      }
    }
    if (state.fundOn) {
      const hourly = Number(state.quotes[symbol]?.fundingHourly);
      const hourlyPct = hourly * 100;
      const alert = state.alerts.find((row) => row.symbol === symbol);
      const against = window.FlatlineSafety?.fundingAgainstSide(hourly, alert?.direction);
      const spike = Number.isFinite(hourlyPct) && Math.abs(hourlyPct) >= state.fundThr;
      const key = `fund:${symbol}`;
      const signKey = `fundSign:${symbol}`;
      const prevSign = state.fundSide[signKey];
      const sign = Number.isFinite(hourly) ? Math.sign(hourly) : 0;
      const flipped = prevSign != null && sign !== 0 && prevSign !== 0 && sign !== prevSign && against;
      if (Number.isFinite(hourly)) state.fundSide[signKey] = sign;
      if ((spike || flipped) && !state.fundSide[key]) {
        state.fundSide[key] = true;
        logIncident("funding", `${symbol} funding ${hourlyPct.toFixed(4)}%/hr`, { symbol, price });
        await pings.emit(pingSettings(), {
          kind: "funding",
          title: `${symbol} funding ${hourlyPct.toFixed(4)}%/hr`,
          body: flipped ? `${symbol} funding flipped against the armed side.` : `${symbol} funding exceeded ${state.fundThr}%/hr.`,
          symbol,
          price,
        });
      } else if (!spike && !flipped) {
        state.fundSide[key] = false;
      }
    }
  }
  for (const alert of state.alerts) {
    const view = alert.view;
    if (!view) continue;
    overnight.noteApproach(alert, view.price, view.effective_trigger || alert.trigger);
    if (view.warning && !alert._warned) {
      alert._warned = true;
      logIncident("warning", `${alert.symbol} warning`, { symbol: alert.symbol, price: view.price, trigger: view.effective_trigger, room: view.distance_pct });
    }
    if (!view.warning) alert._warned = false;
    if (view.alarm && !alert._breached) {
      alert._breached = true;
      logIncident("breach", `${alert.symbol} breached`, { symbol: alert.symbol, price: view.price, trigger: view.effective_trigger });
    }
    if (!view.alarm) alert._breached = false;
    if (alert.trailing && view.peak_price && view.peak_price !== alert._peakLogged && view.effective_trigger !== alert.trigger) {
      alert._peakLogged = view.peak_price;
      logIncident("trail", `${alert.symbol} trail ${fmtPrice(view.effective_trigger)}`, { symbol: alert.symbol, price: view.price, trigger: view.effective_trigger });
    }
  }
  if (warningRows().length && !alarmingRows().length && Date.now() - state.warnChimeAt > 4000) {
    state.warnChimeAt = Date.now();
    siren.warningChime().catch(() => {});
  }
}

function formatAge(ms) {
  const age = Math.max(0, ms);
  if (age < 10000) return `${(age / 1000).toFixed(1)}s`;
  return `${Math.round(age / 1000)}s`;
}

function renderLive() {
  const age = Date.now() - state.lastBeat;
  const ageLabel = state.lastBeat ? formatAge(age) : "";
  if (!state.lastBeat) setLive("", "connecting");
  else if (age > STALE_MS) setLive("stale", `stale · ${ageLabel}`);
  else setLive("beat", `live · ${state.wsLive ? "ws" : "rest"} · ${ageLabel}`);
  if (state.market) {
    const src = state.market.fallback_from ? `${state.market.source} fallback` : state.market.source;
    const used = selectedQuote(state.symbol).basis || normalizeBasis(state.basis);
    $("feedMeta").textContent = `${src} · ${used} · ${state.symbols.length} perps · ${new Date(state.market.fetched_at).toLocaleTimeString()}`;
  }
}

function render() {
  renderHero();
  renderAlerts();
  renderSounds();
  renderPings();
  renderControls();
  renderWallet();
  $("armSleep").textContent = state.sleepArmed ? "sleep mode armed" : "arm sleep mode";
  $("armSleep").classList.toggle("armed", state.sleepArmed);
  document.body.classList.toggle("sleeping", state.sleepArmed);
  renderLive();
  renderGuards();
  renderOvernight();
  renderOverlay();
}

function renderOvernight() {
  const summary = overnight.summary();
  $("logSummary").textContent = summary.events
    ? `${summary.events} events · ${summary.approaches.length} lines tracked`
    : "no overnight events yet.";
  const log = $("incidentLog");
  log.replaceChildren();
  for (const row of overnight.log.slice(0, 40)) {
    const li = document.createElement("li");
    const time = document.createElement("span");
    time.textContent = new Date(row.at).toLocaleTimeString();
    const kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = row.kind;
    const body = document.createElement("span");
    body.textContent = row.title;
    li.append(time, kind, body);
    log.append(li);
  }
  const presets = $("presetList");
  presets.replaceChildren();
  for (const preset of overnight.presets) {
    const row = document.createElement("div");
    row.className = "import-row";
    const label = document.createElement("span");
    label.textContent = `${preset.name} · ${preset.alerts.length} lines`;
    const load = document.createElement("button");
    load.type = "button";
    load.className = "text-btn";
    load.textContent = "load";
    load.addEventListener("click", () => {
      state.alerts = preset.alerts.map(cleanAlert);
      persist();
      syncStream();
      tick();
    });
    const drop = document.createElement("button");
    drop.type = "button";
    drop.className = "text-btn";
    drop.textContent = "delete";
    drop.addEventListener("click", () => {
      overnight.deletePreset(preset.name);
      renderOvernight();
    });
    row.append(label, load, drop);
    presets.append(row);
  }
}

function downloadText(name, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

async function considerPings() {
  const settings = pingSettings();
  const prices = livePrices();
  const symbols = new Set([state.symbol, ...state.alerts.map((alert) => alert.symbol)]);
  for (const symbol of symbols) {
    const picked = selectedQuote(symbol);
    await pings.consider(settings, symbol, prices[symbol], state.alerts, {
      basis: picked.basis || "mark",
      note: state.sim[symbol] ? "" : picked.note || "",
    });
  }
}

async function refreshBoard() {
  if (state.evalInFlight) {
    state.evalQueued = true;
    return;
  }
  state.evalInFlight = true;
  try {
    if (state.alerts.length) await evalBoard();
    await considerPings();
    await considerWatchPings();
    checkFeedLost();
    persist();
    render();
    $("heartbeat").classList.remove("beat");
    requestAnimationFrame(() => $("heartbeat").classList.add("beat"));
  } catch (error) {
    setLive("stale", "feed down");
    $("feedMeta").textContent = error.message;
  } finally {
    state.evalInFlight = false;
    if (state.evalQueued) {
      state.evalQueued = false;
      refreshBoard();
    }
  }
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  const wait = state.wsLive ? REST_RECONCILE_MS : REST_FALLBACK_MS;
  state.pollTimer = setTimeout(() => {
    tick();
  }, wait);
}

async function tick() {
  if (state.restInFlight) {
    state.restQueued = true;
    return;
  }
  state.restInFlight = true;
  const seq = ++state.restSeq;
  const startedAt = Date.now();
  try {
    const data = await fetchMarket();
    ingestRest(data, startedAt, seq);
    pushWatchedTape();
    await refreshBoard();
  } catch (error) {
    setLive("stale", "feed down");
    $("feedMeta").textContent = error.message;
  } finally {
    state.restInFlight = false;
    if (state.restQueued) {
      state.restQueued = false;
      tick();
    } else {
      schedulePoll();
    }
  }
}

function simulateDrop(id) {
  const alert = state.alerts.find((row) => row.id === id) || state.alerts[0];
  if (!alert) return;
  alert.silenced = false;
  alert.latched = false;
  alert.triggered_at_ms = 0;
  const live = livePrices()[alert.symbol] || alert.trigger;
  const next = alert.direction === "ABOVE" ? alert.trigger * 1.01 : alert.trigger * 0.99;
  state.sim[alert.symbol] = next || live;
  persist();
  tick();
}

async function armSleep() {
  await siren.unlock();
  siren.setVolume(state.volume);
  await requestWakeLock();
  state.sleepArmed = true;
  persist();
  render();
}

function startHold() {
  if (!state.holdDisarm) {
    finishHold("ack");
    return;
  }
  state.holdStart = Date.now();
  $("holdFill").style.width = "0%";
  state.holdTimer = setInterval(() => {
    const pct = Math.min(100, ((Date.now() - state.holdStart) / 2000) * 100);
    $("holdFill").style.width = `${pct}%`;
    if (pct >= 100) finishHold("ack");
  }, 40);
}

function cancelHold() {
  clearInterval(state.holdTimer);
  state.holdTimer = null;
  $("holdFill").style.width = "0%";
}

async function finishHold(op) {
  cancelHold();
  const ids = alarmingRows().map((row) => row.id);
  if (!ids.length) return;
  await evalBoard(op, ids, 300000);
  persist();
  render();
}

function readPingForm() {
  state.ping.customMove = Math.max(0.1, Number($("customMove").value) || 3);
  state.ping.warningPct = Math.max(0.1, Number($("warningPct").value) || 2);
  state.ping.onMove = $("pingMove").checked;
  state.ping.onWarning = $("pingWarn").checked;
  state.ping.onAlarm = $("pingAlarm").checked;
  state.ping.chime = $("pingChime").checked;
  state.ping.webhook = $("webhook").value.trim();
  persist();
}

function readChannels() {
  state.channels.telegram = { botToken: $("tgToken").value.trim(), chatId: $("tgChat").value.trim() };
  state.channels.ntfy = { topicUrl: $("ntfyUrl").value.trim(), token: $("ntfyToken").value.trim() };
  state.channels.pushover = { appToken: $("poToken").value.trim(), userKey: $("poUser").value.trim() };
  state.ping.telegram = state.channels.telegram;
  state.ping.ntfy = state.channels.ntfy;
  state.ping.pushover = state.channels.pushover;
  persist();
}

function readWatchForm() {
  state.fundOn = $("fundOn").checked;
  state.wickOn = $("wickOn").checked;
  state.feedGuard = $("feedGuard").checked;
  state.escalate = $("escalateOn").checked;
  state.holdDisarm = $("holdDisarm").checked;
  state.fundThr = Math.max(0.001, Number($("fundThr").value) || 0.05);
  state.wickPct = Math.max(0.1, Number($("wickPct").value) || 2.5);
  state.feedTimeout = Math.max(5, Number($("feedTimeout").value) || 15);
  siren.setEscalate(state.escalate);
  persist();
  renderGuards();
}

function renderControls() {
  if (document.activeElement !== $("walletAddress")) $("walletAddress").value = state.wallet;
  $("walletRemember").checked = state.walletRemember;
  if (document.activeElement !== $("tgToken")) $("tgToken").value = state.channels.telegram?.botToken || "";
  if (document.activeElement !== $("tgChat")) $("tgChat").value = state.channels.telegram?.chatId || "";
  if (document.activeElement !== $("ntfyUrl")) $("ntfyUrl").value = state.channels.ntfy?.topicUrl || "";
  if (document.activeElement !== $("ntfyToken")) $("ntfyToken").value = state.channels.ntfy?.token || "";
  if (document.activeElement !== $("poToken")) $("poToken").value = state.channels.pushover?.appToken || "";
  if (document.activeElement !== $("poUser")) $("poUser").value = state.channels.pushover?.userKey || "";
  $("fundOn").checked = state.fundOn;
  $("wickOn").checked = state.wickOn;
  $("feedGuard").checked = state.feedGuard;
  $("escalateOn").checked = state.escalate;
  $("holdDisarm").checked = state.holdDisarm;
  if (document.activeElement !== $("fundThr")) $("fundThr").value = String(state.fundThr);
  if (document.activeElement !== $("wickPct")) $("wickPct").value = String(state.wickPct);
  if (document.activeElement !== $("feedTimeout"))   $("feedTimeout").value = String(state.feedTimeout);
  $("serverWatchOn").checked = state.serverWatchOn;
  if (document.activeElement !== $("repeatMinutes")) $("repeatMinutes").value = String(state.repeatMinutes);
  if (document.activeElement !== $("watchKey")) $("watchKey").value = state.watchKey;
  $("holdSilence").querySelector("span:last-child").textContent = state.holdDisarm ? "hold to silence" : "silence";
  document.querySelector(".hold-hint").textContent = state.holdDisarm
    ? "hold for 2 seconds. a sleepy tap will not kill it."
    : "tap to silence.";
}

function newAlert(partial) {
  return cleanAlert({
    id: uid(),
    latched: false,
    silenced: false,
    snooze_until_ms: 0,
    triggered_at_ms: 0,
    warn_on: $("warnOn")?.checked !== false,
    warn_pct: Math.max(0, Number($("warnPct")?.value) || 2),
    trailing: Boolean($("trailOn")?.checked),
    trail_pct: Math.max(0.1, Number($("trailPct")?.value) || 2),
    trail_amount: 0,
    peak_price: 0,
    ...partial,
  });
}

function armImported(position) {
  const buffer = Math.max(0.1, Number($("walletBuffer").value) || 2);
  const trigger = window.FlatlineSafety.defaultTrigger(position, buffer);
  if (!Number.isFinite(trigger) || trigger <= 0) return false;
  state.alerts.push(newAlert({
    symbol: position.coin,
    direction: position.side === "short" ? "ABOVE" : "BELOW",
    trigger,
    entry: position.entryPx || 0,
    label: `${position.side} ${position.leverage ? `${position.leverage}x` : ""}`.trim(),
    note: position.liquidationPx ? `liq ${fmtPrice(position.liquidationPx)}` : "",
    warn_on: true,
    warn_pct: buffer,
    trailing: false,
  }));
  logIncident("arm", `imported ${position.coin} ${position.side}`, { symbol: position.coin, trigger });
  return true;
}

function renderWallet() {
  const box = $("walletPositions");
  box.replaceChildren();
  for (const position of state.imported) {
    const row = document.createElement("div");
    row.className = "import-row";
    const label = document.createElement("span");
    const liq = position.liquidationPx ? ` · liq ${fmtPrice(position.liquidationPx)}` : "";
    label.textContent = `${position.coin} ${position.side} ${position.size}${liq}`;
    const arm = document.createElement("button");
    arm.type = "button";
    arm.className = "text-btn";
    arm.textContent = "import / arm";
    arm.addEventListener("click", () => {
      if (!armImported(position)) {
        $("walletStatus").textContent = `${position.coin} has no usable liquidation or entry price.`;
        return;
      }
      persist();
      syncStream();
      tick();
    });
    row.append(label, arm);
    box.append(row);
  }
}

function bind() {
  $("alertForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const trigger = Number($("trigger").value);
    if (!Number.isFinite(trigger) || trigger <= 0) return;
    const live = livePrices()[state.symbol];
    const already = Number.isFinite(live) && (state.direction === "ABOVE" ? live > trigger : live < trigger);
    state.alerts.push(newAlert({
      symbol: state.symbol,
      direction: state.direction,
      trigger,
      entry: Number($("entry").value) || 0,
      label: $("label").value.trim(),
      note: $("note").value.trim(),
    }));
    logIncident("arm", `${state.symbol} ${state.direction} ${fmtPrice(trigger)}`, { symbol: state.symbol, trigger, price: live });
    if (already) {
      $("boardMeta").textContent = `${state.symbol} is already through ${fmtPrice(trigger)}. the alarm will latch; hold to silence if you meant to arm it.`;
    }
    $("trigger").value = "";
    $("entry").value = "";
    $("label").value = "";
    $("note").value = "";
    persist();
    syncStream();
    tick();
  });

  document.querySelectorAll("[data-dir]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.direction = btn.dataset.dir;
      document.querySelectorAll("[data-dir]").forEach((el) => el.classList.toggle("active", el === btn));
    });
  });

  document.querySelectorAll("[data-source]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.source === btn.dataset.source) return;
      state.source = btn.dataset.source;
      state.basis = normalizeBasis(state.basis, state.source);
      state.wsLive = false;
      state.transport = "rest";
      resetTape();
      persist();
      syncStream();
      tick();
    });
  });

  document.querySelectorAll("[data-basis]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const next = normalizeBasis(btn.dataset.basis, venueSource());
      if (normalizeBasis(state.basis, venueSource()) === next) return;
      state.basis = next;
      resetTape();
      applyQuotes();
      persist();
      syncStream();
      tick();
      try {
        if (state.alerts.length) await evalBoard();
        await considerPings();
      } catch {
        /* next poll will retry */
      }
      render();
    });
  });

  document.querySelectorAll("[data-move]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.ping.moveMode = btn.dataset.move;
      persist();
      renderPings();
    });
  });

  ["customMove", "warningPct", "pingMove", "pingWarn", "pingAlarm", "pingChime", "webhook"].forEach((id) => {
    $(id).addEventListener("change", readPingForm);
  });

  $("enableNotes").addEventListener("click", async () => {
    if (!("Notification" in window)) {
      renderPings();
      return;
    }
    const perm = await Notification.requestPermission();
    state.ping.browser = perm === "granted";
    persist();
    renderPings();
  });

  $("wakeToggle").addEventListener("click", async () => {
    state.wakeLockOn = !state.wakeLockOn;
    if (!state.wakeLockOn && state.wakeLock) {
      try { await state.wakeLock.release(); } catch { /* already released */ }
      state.wakeLock = null;
    }
    persist();
    renderGuards();
  });

  ["fundOn", "wickOn", "feedGuard", "escalateOn", "holdDisarm", "fundThr", "wickPct", "feedTimeout"].forEach((id) => {
    $(id).addEventListener("change", readWatchForm);
  });

  ["tgToken", "tgChat", "ntfyUrl", "ntfyToken", "poToken", "poUser"].forEach((id) => {
    $(id).addEventListener("change", readChannels);
  });

  $("walletRemember").addEventListener("change", () => {
    state.walletRemember = $("walletRemember").checked;
    state.wallet = $("walletAddress").value.trim();
    persist();
  });

  $("walletFetch").addEventListener("click", async () => {
    const address = $("walletAddress").value.trim();
    state.wallet = address;
    state.walletRemember = $("walletRemember").checked;
    persist();
    $("walletStatus").textContent = "fetching open positions…";
    try {
      const data = await window.FlatlineSafety.fetchPositions(address);
      state.imported = data.positions || [];
      $("walletStatus").textContent = state.imported.length
        ? `${state.imported.length} open position${state.imported.length === 1 ? "" : "s"}`
        : "no open perp positions on that address.";
      renderWallet();
    } catch (error) {
      state.imported = [];
      $("walletStatus").textContent = error.message || "positions unavailable";
      renderWallet();
    }
  });

  $("walletArmAll").addEventListener("click", () => {
    let armed = 0;
    for (const position of state.imported) {
      if (armImported(position)) armed += 1;
    }
    $("walletStatus").textContent = armed ? `armed ${armed} imported line${armed === 1 ? "" : "s"}` : "nothing to arm.";
    persist();
    syncStream();
    tick();
  });

  document.querySelectorAll("[data-test-channel]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      readChannels();
      readPingForm();
      const channel = btn.dataset.testChannel;
      const entry = {
        kind: "test",
        title: "FLATLINE test ping",
        body: `${channel} notices are wired.`,
        symbol: "",
        price: 0,
      };
      $("channelStatus").textContent = `testing ${channel}…`;
      let result;
      if (channel === "webhook") result = await pings.webhook(state.ping.webhook, entry);
      else result = await pings.dispatch(channel, state.channels[channel] || {}, entry);
      $("channelStatus").textContent = result?.ok
        ? `${channel} test delivered.`
        : `${channel} test failed: ${result?.error || "unknown error"}`;
    });
  });

  $("armAll").addEventListener("click", () => {
    for (const alert of state.alerts) {
      alert.silenced = false;
      alert.latched = false;
    }
    logIncident("arm", "arm all");
    persist();
    tick();
  });

  $("disarmAll").addEventListener("click", () => {
    for (const alert of state.alerts) {
      logIncident("disarm", `${alert.symbol} disarmed`, { symbol: alert.symbol, trigger: alert.trigger });
    }
    state.alerts = [];
    persist();
    syncStream();
    tick();
  });

  $("presetSave").addEventListener("click", () => {
    try {
      overnight.savePreset($("presetName").value, state.alerts.map(cleanAlert));
      $("presetName").value = "";
      renderOvernight();
    } catch (error) {
      $("logSummary").textContent = error.message;
    }
  });

  $("logJson").addEventListener("click", () => downloadText("flatline-incidents.json", overnight.exportJson(), "application/json"));
  $("logCsv").addEventListener("click", () => downloadText("flatline-incidents.csv", overnight.exportCsv(), "text/csv"));
  $("logClear").addEventListener("click", () => {
    overnight.clear();
    renderOvernight();
  });

  $("serverWatchOn").addEventListener("change", () => {
    state.serverWatchOn = $("serverWatchOn").checked;
    persist();
    syncServerWatch().catch(() => {});
  });
  $("repeatMinutes").addEventListener("change", () => {
    state.repeatMinutes = Math.max(0, Number($("repeatMinutes").value) || 0);
    persist();
  });
  $("copyWatchKey").addEventListener("click", async () => {
    ensureWatchKey();
    $("watchKey").value = state.watchKey;
    try {
      await navigator.clipboard.writeText(state.watchKey);
      $("watchSyncStatus").textContent = "watch key copied.";
    } catch {
      $("watchSyncStatus").textContent = state.watchKey;
    }
    persist();
  });
  $("restoreWatchKey").addEventListener("click", async () => {
    const key = $("watchKey").value.trim();
    if (!/^flw_[a-f0-9]{32}$/.test(key)) {
      $("watchSyncStatus").textContent = "watch key must look like flw_ followed by 32 hex characters.";
      return;
    }
    state.watchKey = key;
    persist();
    try {
      const res = await fetch("/api/watcher/state", { headers: watchHeaders(), cache: "no-store" });
      if (!res.ok) throw new Error("server watch is unavailable on this host");
      const data = await res.json();
      if (Array.isArray(data.alerts) && data.alerts.length) state.alerts = data.alerts.map(cleanAlert);
      if (data.rules) {
        state.fundOn = Boolean(data.rules.fundOn);
        state.wickOn = Boolean(data.rules.wickOn);
        state.feedGuard = data.rules.feedGuard !== false;
        state.feedTimeout = Math.max(5, Number(data.rules.feedTimeout) || 15);
        state.fundThr = Math.max(0.001, Number(data.rules.fundThr) || 0.05);
        state.wickPct = Math.max(0.1, Number(data.rules.wickPct) || 2.5);
        state.repeatMinutes = Math.max(0, Number(data.rules.repeatMinutes ?? 5) || 0);
      }
      state.serverWatchOn = Boolean(data.enabled);
      $("watchSyncStatus").textContent = "watch key restored.";
      persist();
      syncStream();
      tick();
    } catch (error) {
      $("watchSyncStatus").textContent = error.message || "restore failed";
    }
  });
  $("desktopReleaseLink").addEventListener("click", (event) => {
    if (window.flatlineDesktop?.openExternal) {
      event.preventDefault();
      window.flatlineDesktop.openExternal("https://github.com/6414/flatline/releases");
    }
  });

  $("testPing").addEventListener("click", async () => {
    readPingForm();
    await siren.unlock().catch(() => {});
    const result = await pings.test(pingSettings());
    renderPings();
    if (state.ping.webhook) {
      $("webhookStatus").textContent = result?.ok
        ? "test ping logged and webhook delivered."
        : `test ping logged. webhook failed: ${result?.error || "unknown error"}`;
    } else {
      $("webhookStatus").textContent = "";
    }
  });

  $("search").addEventListener("input", () => {
    const q = $("search").value.trim().toUpperCase();
    const list = $("results");
    if (!q) {
      list.hidden = true;
      return;
    }
    const hits = state.symbols
      .filter((symbol) => symbol.toUpperCase().includes(q))
      .sort((a, b) => {
        const au = a.toUpperCase();
        const bu = b.toUpperCase();
        const rank = (value) => (value === q ? 0 : value.startsWith(q) ? 1 : 2);
        return rank(au) - rank(bu) || au.localeCompare(bu);
      })
      .slice(0, 12);
    list.replaceChildren();
    for (const symbol of hits) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.innerHTML = `<span></span><span></span>`;
      btn.children[0].textContent = symbol;
      btn.children[1].textContent = fmtPrice(livePrices()[symbol]);
      btn.addEventListener("click", () => {
        state.symbol = symbol;
        state.lastHero = livePrices()[symbol] || null;
        $("search").value = "";
        list.hidden = true;
        persist();
        syncStream();
        render();
      });
      li.append(btn);
      list.append(li);
    }
    list.hidden = hits.length === 0;
  });

  $("volume").addEventListener("input", () => {
    state.volume = Number($("volume").value);
    siren.setVolume(state.volume);
    persist();
  });

  $("testAlarm").addEventListener("click", async () => {
    await siren.unlock();
    if (state.testing) {
      state.testing = false;
      siren.stop();
      $("testAlarm").textContent = "test alarm";
      return;
    }
    state.testing = true;
    siren.setVolume(state.volume);
    siren.start(state.sound);
    $("testAlarm").textContent = "stop test";
  });

  $("simulate").addEventListener("click", () => simulateDrop());
  $("armSleep").addEventListener("click", () => armSleep());

  const hold = $("holdSilence");
  hold.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    startHold();
  });
  hold.addEventListener("pointerup", cancelHold);
  hold.addEventListener("pointerleave", cancelHold);
  hold.addEventListener("pointercancel", cancelHold);
  $("snooze").addEventListener("click", () => finishHold("snooze"));

  const spark = $("spark");
  const hoverAt = (event) => {
    const next = window.FlatlineScope?.hoverAt(event.clientX);
    if (next == null) return;
    state.hover = next;
    drawSpark();
  };
  spark.addEventListener("pointerdown", hoverAt);
  spark.addEventListener("pointermove", hoverAt);
  spark.addEventListener("pointerleave", () => {
    state.hover = null;
    drawSpark();
  });

  window.addEventListener("resize", () => {
    drawSpark();
    drawAlarmWave();
  });

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible") return;
    window.FlatlineStream?.reconnect();
    tick();
    if (state.alerts.length && state.wakeLockOn) await requestWakeLock();
    if (state.sleepArmed && alarmingRows().length) {
      siren.unlock().then(() => siren.start(state.sound)).catch(() => {});
    }
  });

  window.addEventListener("online", () => {
    window.FlatlineStream?.reconnect();
    tick();
  });
  window.addEventListener("offline", () => {
    checkFeedLost();
    renderGuards();
  });
}

async function boot() {
  applySaved(loadLocal());
  ensureWatchKey();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
  if (!state.alerts.length) {
    try {
      const remote = await fetch("/api/state").then((res) => res.json());
      if (remote?.settings) applySaved({ ...remote.settings, alerts: remote.alerts || remote.settings.alerts });
    } catch {
      /* first run */
    }
  }
  if ("Notification" in window && Notification.permission === "granted") state.ping.browser = true;
  siren.setVolume(state.volume);
  siren.setEscalate(state.escalate);
  window.FlatlineScope.mount({
    spark: $("spark"),
    ecg: $("ecg"),
    alarmWave: $("alarmWave"),
    tip: $("chartTip"),
    read: $("ecgRead"),
    fmtPrice,
  });
  window.FlatlineScope.start();
  bind();
  render();
  syncStream();
  refreshWatchStatus();
  setInterval(refreshWatchStatus, 5000);
  await tick();
  setInterval(() => {
    renderLive();
    checkFeedLost();
    renderGuards();
    if (alarmingRows().length) renderOverlay();
    else drawSpark();
  }, 500);
}

boot();
