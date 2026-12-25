const STORE = "flatline.v1";
const QUICK = ["BTC", "ETH", "SOL", "HYPE", "DOGE"];
const POLL_MS = 2500;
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
  state.basis = window.FlatlineQuotes.normalizeBasis(saved.basis, state.source);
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

function activeSource() {
  return state.market?.source || state.source;
}

function activeBasis() {
  return window.FlatlineQuotes.normalizeBasis(state.basis, activeSource());
}

function quoteFor(symbol) {
  if (state.sim[symbol] != null) {
    return { price: state.sim[symbol], basis: activeBasis(), requested: activeBasis(), fallback: false, note: "" };
  }
  if (!state.market) {
    return { price: null, basis: activeBasis(), requested: activeBasis(), fallback: false, note: "" };
  }
  return window.FlatlineQuotes.selectQuote(state.market, symbol, activeBasis());
}

function livePrices() {
  const selected = window.FlatlineQuotes.pricesForBasis(
    state.market || { source: state.source, prices: state.prices, symbols: state.symbols },
    activeBasis(),
  );
  return { ...selected, ...state.sim };
}

function resetTape() {
  state.tape = {};
  state.lastHero = null;
  state.lastCard = {};
  state.hover = null;
  pings.reset();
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
  try {
    const res = await fetch(`/api/market?source=${state.source}`);
    if (res.ok) data = await res.json();
  } catch {
    data = null;
  }
  if (!data?.ok) data = await window.FlatlineRuntime.market(state.source);
  if (!data?.ok) throw new Error(data?.error || "feed failed");
  state.market = data;
  state.basis = window.FlatlineQuotes.normalizeBasis(state.basis, data.source || state.source);
  state.prices = window.FlatlineQuotes.pricesForBasis(data, state.basis);
  state.symbols = data.symbols || Object.keys(state.prices);
  state.lastBeat = Date.now();
  return data;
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

function fitCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 860;
  const height = canvas.clientHeight || 200;
  const w = Math.max(1, Math.round(width * ratio));
  const h = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { ctx, width, height };
}

function drawSpark() {
  const canvas = $("spark");
  if (!canvas) return;
  const { ctx, width, height } = fitCanvas(canvas);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#131211";
  ctx.fillRect(0, 0, width, height);

  const rows = state.tape[state.symbol] || [];
  const price = livePrices()[state.symbol];
  const lines = state.alerts.filter((alert) => alert.symbol === state.symbol);
  const values = rows.map((row) => row.price);
  if (Number.isFinite(price)) values.push(price);
  for (const alert of lines) values.push(alert.trigger);
  if (values.length < 2) {
    ctx.fillStyle = "#686868";
    ctx.font = "12px 'OpenMono Kinky', monospace";
    ctx.fillText("collecting prints", 12, 22);
    return;
  }

  let min = Math.min(...values);
  let max = Math.max(...values);
  const pad = Math.max((max - min) * 0.18, max * 0.0015, 0.0000001);
  min -= pad;
  max += pad;
  const xAt = (i, n) => 10 + (i / Math.max(1, n - 1)) * (width - 20);
  const yAt = (value) => 12 + (1 - (value - min) / (max - min)) * (height - 28);

  ctx.strokeStyle = "#262626";
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i += 1) {
    const y = (height / 4) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  const beat = (Date.now() % 1400) / 1400;
  ctx.beginPath();
  ctx.strokeStyle = "rgba(220, 31, 58, 0.18)";
  ctx.lineWidth = 1.2;
  for (let x = 0; x <= width; x += 2) {
    const t = x / width + beat;
    const phase = (t * 8) % 1;
    let y = height * 0.78;
    if (phase > 0.42 && phase < 0.5) y -= 18;
    else if (phase >= 0.5 && phase < 0.56) y += 10;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  if (rows.length) {
    ctx.beginPath();
    rows.forEach((row, i) => {
      const x = xAt(i, rows.length);
      const y = yAt(row.price);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = "#f2f2f2";
    ctx.lineWidth = 1.6;
    ctx.stroke();

    const last = rows[rows.length - 1];
    const lx = xAt(rows.length - 1, rows.length);
    const ly = yAt(last.price);
    ctx.fillStyle = "#dc1f3a";
    ctx.beginPath();
    ctx.arc(lx, ly, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }

  for (const alert of lines) {
    const y = yAt(alert.trigger);
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = alert.direction === "ABOVE" ? "#9ccb7e" : "#ff4258";
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#8a8a8a";
    ctx.font = "11px 'OpenMono Kinky', monospace";
    ctx.fillText(`${alert.direction.toLowerCase()} ${fmtPrice(alert.trigger)}`, 10, Math.max(12, y - 4));
  }

  if (state.hover != null && rows[state.hover]) {
    const row = rows[state.hover];
    const x = xAt(state.hover, rows.length);
    ctx.strokeStyle = "#686868";
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
    $("scopeRead").textContent = `${state.symbol}  ${fmtPrice(row.price)}  ·  ${new Date(row.at).toLocaleTimeString()}`;
  }
}

function drawAlarmWave() {
  const canvas = $("alarmWave");
  if (!canvas || $("overlay").hidden) return;
  const { ctx, width, height } = fitCanvas(canvas);
  ctx.clearRect(0, 0, width, height);
  const t = Date.now() / 180;
  ctx.beginPath();
  ctx.strokeStyle = "#ff4258";
  ctx.lineWidth = 2;
  for (let x = 0; x <= width; x += 3) {
    const phase = (x / 46 + t) % (Math.PI * 2);
    let y = height / 2 + Math.sin(phase) * 8;
    const spike = (x / width * 6 + t / 3) % 1;
    if (spike > 0.46 && spike < 0.5) y -= 34;
    else if (spike >= 0.5 && spike < 0.54) y += 22;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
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
  const quote = quoteFor(state.symbol);
  const usedBasis = quote.fallback ? quote.basis : activeBasis();
  $("sourceKicker").textContent = window.FlatlineQuotes.tapeLabel(activeSource(), usedBasis);
  $("basisNote").hidden = !quote.note;
  $("basisNote").textContent = quote.note || "";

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
      render();
    });
    pills.append(btn);
  }
  document.querySelectorAll("[data-source]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.source === state.source);
  });
  const alt = window.FlatlineQuotes.altBasis(activeSource());
  $("basisAlt").textContent = alt;
  $("basisAlt").dataset.basis = alt;
  document.querySelectorAll("[data-basis]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.basis === activeBasis());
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
  $("alarmLine").textContent = `${fmtPrice(row.price)} ${quoteFor(row.symbol).basis}  vs  ${row.direction} ${fmtPrice(row.trigger)}`;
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

function render() {
  renderHero();
  renderAlerts();
  renderSounds();
  renderPings();
  $("armSleep").textContent = state.sleepArmed ? "sleep mode armed" : "arm sleep mode";
  $("armSleep").classList.toggle("armed", state.sleepArmed);
  document.body.classList.toggle("sleeping", state.sleepArmed);
  const age = Date.now() - state.lastBeat;
  if (!state.lastBeat) setLive("", "connecting");
  else if (age > 8000) setLive("stale", "stale");
  else setLive("beat", "live");
  if (state.market) {
    const src = state.market.fallback_from ? `${state.market.source} fallback` : state.market.source;
    $("feedMeta").textContent = `${src} · ${state.symbols.length} perps · ${new Date(state.market.fetched_at).toLocaleTimeString()}`;
  }
  renderOverlay();
}

async function considerPings() {
  const settings = pingSettings();
  const prices = livePrices();
  const symbols = new Set([state.symbol, ...state.alerts.map((alert) => alert.symbol)]);
  for (const symbol of symbols) {
    await pings.consider(settings, symbol, prices[symbol], state.alerts, quoteFor(symbol).basis);
  }
}

async function tick() {
  try {
    await fetchMarket();
    for (const [symbol, price] of Object.entries(livePrices())) {
      if (symbol === state.symbol || state.alerts.some((alert) => alert.symbol === symbol)) {
        pushTape(symbol, price);
      }
    }
    if (state.alerts.length) await evalBoard();
    await considerPings();
    persist();
    render();
    $("heartbeat").classList.remove("beat");
    requestAnimationFrame(() => $("heartbeat").classList.add("beat"));
  } catch (error) {
    setLive("stale", "feed down");
    $("feedMeta").textContent = error.message;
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
      state.basis = window.FlatlineQuotes.normalizeBasis(state.basis, state.source);
      resetTape();
      persist();
      tick();
    });
  });

  $("basisTabs").addEventListener("click", (event) => {
    const btn = event.target.closest("[data-basis]");
    if (!btn) return;
    const next = window.FlatlineQuotes.normalizeBasis(btn.dataset.basis, activeSource());
    if (next === activeBasis()) return;
    state.basis = next;
    resetTape();
    persist();
    tick();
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
    const rows = state.tape[state.symbol] || [];
    if (!rows.length) return;
    const rect = spark.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    state.hover = Math.max(0, Math.min(rows.length - 1, Math.round(x * (rows.length - 1))));
    drawSpark();
  };
  spark.addEventListener("pointermove", hoverAt);
  spark.addEventListener("pointerleave", () => {
    state.hover = null;
    $("scopeRead").textContent = "hover the tape for a print";
    drawSpark();
  });

  window.addEventListener("resize", () => {
    drawSpark();
    drawAlarmWave();
  });

  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible" && state.sleepArmed) {
      try {
        state.wakeLock = await navigator.wakeLock.request("screen");
      } catch {
        /* ignore */
      }
      if (alarmingRows().length) siren.unlock().then(() => siren.start(state.sound)).catch(() => {});
    }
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
  bind();
  render();
  await tick();
  setInterval(tick, POLL_MS);
  setInterval(() => {
    if (alarmingRows().length) renderOverlay();
    else drawSpark();
  }, 500);
  const loop = () => {
    if (!$("overlay").hidden) drawAlarmWave();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

boot();
