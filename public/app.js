const STORE = "flatline.v1";
const QUICK = ["BTC", "ETH", "SOL", "HYPE", "DOGE"];
const REST_FALLBACK_MS = 1500;
const REST_RECONCILE_MS = 5000;
const STALE_MS = 5000;
const TAPE_MAX = 90;

const siren = new window.FlatlineSiren();
const pings = new window.FlatlinePing();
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
  }, 200);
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
  state.ping = cleanPing(saved.ping || state.ping);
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
  return {
    mark: Object.prototype.hasOwnProperty.call(patch || {}, "mark") ? patch.mark : base.mark ?? null,
    mid: Object.prototype.hasOwnProperty.call(patch || {}, "mid") ? patch.mid : base.mid ?? null,
    last: Object.prototype.hasOwnProperty.call(patch || {}, "last") ? patch.last : base.last ?? null,
  };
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
  return {
    ...cleanPing(state.ping),
    movePct: movePct(),
    warningPct: Math.max(0.1, Number(state.ping.warningPct) || 2),
  };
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
    state.quotes[symbol] = {
      mark: quote.mark ?? null,
      mid: quote.mid ?? null,
      last: quote.last ?? null,
    };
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
    alerts: state.alerts,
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

function cardiacTone() {
  if (alarmingRows().length) return "flatline";
  const near = nearestLine();
  const severity = near?.view?.severity;
  if (severity === "APPROACHING" || severity === "CRITICAL") return "elevated";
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
    card.className = `card${view.alarm ? " triggered" : ""}`;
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
    card.querySelector(".trig").textContent = `trigger ${fmtPrice(alert.trigger)}${alert.entry ? ` · entry ${fmtPrice(alert.entry)}` : ""}`;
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
  $("alarmLine").textContent = `${fmtPrice(row.price)} ${used}  vs  ${row.direction} ${fmtPrice(row.trigger)}`;
  const started = row.triggered_at_ms || Date.now();
  const elapsed = Math.max(0, Math.floor((Date.now() - started) / 1000));
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  $("alarmElapsed").textContent = `${mm}:${ss}`;
  drawAlarmWave();
  if (!state.testing) {
    siren.unlock().then(() => {
      if (!siren.playing) siren.start(state.sound);
    }).catch(() => {});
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
  $("armSleep").textContent = state.sleepArmed ? "sleep mode armed" : "arm sleep mode";
  $("armSleep").classList.toggle("armed", state.sleepArmed);
  document.body.classList.toggle("sleeping", state.sleepArmed);
  renderLive();
  renderOverlay();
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
  try {
    if (navigator.wakeLock?.request) {
      state.wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch {
    /* wake lock is best-effort */
  }
  state.sleepArmed = true;
  persist();
  render();
}

function startHold() {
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

function bind() {
  $("alertForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const trigger = Number($("trigger").value);
    if (!Number.isFinite(trigger) || trigger <= 0) return;
    state.alerts.push({
      id: uid(),
      symbol: state.symbol,
      direction: state.direction,
      trigger,
      entry: Number($("entry").value) || 0,
      label: $("label").value.trim(),
      note: $("note").value.trim(),
      latched: false,
      silenced: false,
      snooze_until_ms: 0,
      triggered_at_ms: 0,
    });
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
    if (state.sleepArmed) {
      try {
        state.wakeLock = await navigator.wakeLock.request("screen");
      } catch {
        /* ignore */
      }
      if (alarmingRows().length) siren.unlock().then(() => siren.start(state.sound)).catch(() => {});
    }
  });

  window.addEventListener("online", () => {
    window.FlatlineStream?.reconnect();
    tick();
  });
}

async function boot() {
  applySaved(loadLocal());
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
  await tick();
  setInterval(() => {
    renderLive();
    if (alarmingRows().length) renderOverlay();
    else drawSpark();
  }, 500);
}

boot();
