(() => {
  const HL_WS = "wss://api.hyperliquid.xyz/ws";
  const BINANCE_MARK_URLS = [
    "wss://fstream.binance.com/market/ws/!markPrice@arr@1s",
    "wss://fstream.binance.com/ws/!markPrice@arr@1s",
    "wss://fstream.binancefuture.com/market/ws/!markPrice@arr@1s",
    "wss://fstream.binancefuture.com/ws/!markPrice@arr@1s",
  ];
  const BINANCE_LAST_URLS = [
    "wss://fstream.binance.com/market/ws/!miniTicker@arr",
    "wss://fstream.binance.com/ws/!miniTicker@arr",
    "wss://fstream.binancefuture.com/market/ws/!miniTicker@arr",
    "wss://fstream.binancefuture.com/ws/!miniTicker@arr",
  ];
  const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
  const OPEN_WAIT_MS = 3500;
  const SILENCE_MS = 12000;

  const runtime = () => window.FlatlineRuntime || {};

  let generation = 0;
  let source = "hyperliquid";
  let basis = "mark";
  let coins = [];
  let onQuotes = () => {};
  let onStatus = () => {};
  let sockets = [];
  let wantedHl = new Set();
  let hlLive = new Set();
  let reconnectTimer = null;
  let pingTimer = null;
  let silenceTimer = null;
  let backoffStep = 0;
  let connected = false;
  let connecting = false;
  let lastMessageAt = 0;
  let binanceUrlIndex = 0;
  let acceptingClose = false;

  function emitStatus() {
    onStatus({
      connected,
      connecting,
      source,
      lastMessageAt,
    });
  }

  function clearTimers() {
    clearTimeout(reconnectTimer);
    clearInterval(pingTimer);
    clearTimeout(silenceTimer);
    reconnectTimer = null;
    pingTimer = null;
    silenceTimer = null;
  }

  function closeSocket(socket) {
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      /* ignore */
    }
  }

  function closeSockets() {
    acceptingClose = false;
    for (const socket of sockets) closeSocket(socket);
    sockets = [];
    hlLive = new Set();
  }

  function backoffDelay() {
    return BACKOFF_MS[Math.min(backoffStep, BACKOFF_MS.length - 1)];
  }

  function scheduleReconnect(gen) {
    if (gen !== generation) return;
    connected = false;
    connecting = false;
    emitStatus();
    clearTimeout(reconnectTimer);
    const wait = backoffDelay();
    backoffStep = Math.min(backoffStep + 1, BACKOFF_MS.length - 1);
    reconnectTimer = setTimeout(() => {
      if (gen !== generation) return;
      connect(gen);
    }, wait);
  }

  function armSilence(gen) {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (gen !== generation) return;
      closeSockets();
      clearInterval(pingTimer);
      pingTimer = null;
      scheduleReconnect(gen);
    }, SILENCE_MS);
  }

  function noteMessage(gen) {
    if (gen !== generation) return;
    lastMessageAt = Date.now();
    backoffStep = 0;
    if (!connected) {
      connected = true;
      connecting = false;
      emitStatus();
    }
    armSilence(gen);
  }

  function sendHl(socket, payload) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }

  function syncHlSubscriptions(socket) {
    for (const coin of wantedHl) {
      if (hlLive.has(coin)) continue;
      sendHl(socket, { method: "subscribe", subscription: { type: "activeAssetCtx", coin } });
      hlLive.add(coin);
    }
    for (const coin of [...hlLive]) {
      if (wantedHl.has(coin)) continue;
      sendHl(socket, { method: "unsubscribe", subscription: { type: "activeAssetCtx", coin } });
      hlLive.delete(coin);
    }
  }

  function handleHlMessage(gen, raw) {
    if (gen !== generation) return;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    if (payload?.channel === "pong" || payload?.channel === "subscriptionResponse") {
      noteMessage(gen);
      return;
    }
    const parsed = runtime().parseHyperliquidActiveAssetCtx?.(payload);
    if (!parsed) return;
    noteMessage(gen);
    onQuotes({ [parsed.symbol]: parsed.quote }, { transport: "ws", source: "hyperliquid" });
  }

  function handleBinanceMark(gen, raw) {
    if (gen !== generation) return;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    const quotes = runtime().parseBinanceMarkPriceArr?.(payload) || {};
    if (!Object.keys(quotes).length) return;
    noteMessage(gen);
    onQuotes(quotes, { transport: "ws", source: "binance", kind: "mark" });
  }

  function handleBinanceLast(gen, raw) {
    if (gen !== generation) return;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    const quotes = runtime().parseBinanceMiniTickerArr?.(payload) || {};
    if (!Object.keys(quotes).length) return;
    noteMessage(gen);
    onQuotes(quotes, { transport: "ws", source: "binance", kind: "last" });
  }

  function bindLiveSocket(socket, gen) {
    socket.addEventListener("close", () => {
      if (!acceptingClose || gen !== generation) return;
      closeSockets();
      clearInterval(pingTimer);
      pingTimer = null;
      scheduleReconnect(gen);
    });
  }

  function openSocket(url, gen, onMessage) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket;
      try {
        socket = new WebSocket(url);
      } catch (error) {
        reject(error);
        return;
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        closeSocket(socket);
        reject(new Error(`websocket open timeout: ${url}`));
      }, OPEN_WAIT_MS);
      socket.addEventListener("open", () => {
        if (gen !== generation) {
          clearTimeout(timer);
          closeSocket(socket);
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sockets.push(socket);
        resolve(socket);
      });
      socket.addEventListener("message", (event) => {
        if (gen !== generation) return;
        onMessage(String(event.data || ""));
      });
      socket.addEventListener("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        closeSocket(socket);
        reject(new Error(`websocket error: ${url}`));
      });
      socket.addEventListener("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`websocket closed: ${url}`));
      });
    });
  }

  async function openFirst(urls, startIndex, gen, onMessage) {
    let lastError = "websocket unavailable";
    for (let i = 0; i < urls.length; i += 1) {
      const index = (startIndex + i) % urls.length;
      try {
        const socket = await openSocket(urls[index], gen, onMessage);
        return { socket, index };
      } catch (error) {
        lastError = error.message || lastError;
      }
    }
    throw new Error(lastError);
  }

  async function connectHyperliquid(gen) {
    const socket = await openSocket(HL_WS, gen, (raw) => handleHlMessage(gen, raw));
    if (gen !== generation) return;
    bindLiveSocket(socket, gen);
    hlLive = new Set();
    syncHlSubscriptions(socket);
    pingTimer = setInterval(() => {
      if (gen !== generation) return;
      sendHl(socket, { method: "ping" });
    }, 30000);
  }

  async function connectBinance(gen) {
    const mark = await openFirst(BINANCE_MARK_URLS, binanceUrlIndex, gen, (raw) => handleBinanceMark(gen, raw));
    if (gen !== generation) return;
    binanceUrlIndex = mark.index;
    bindLiveSocket(mark.socket, gen);
    if (basis === "last") {
      try {
        const last = await openFirst(BINANCE_LAST_URLS, 0, gen, (raw) => handleBinanceLast(gen, raw));
        if (gen !== generation) return;
        bindLiveSocket(last.socket, gen);
      } catch {
        /* REST reconciliation still refreshes last prices */
      }
    }
  }

  async function connect(gen) {
    if (gen !== generation) return;
    connecting = true;
    connected = false;
    acceptingClose = false;
    emitStatus();
    closeSockets();
    try {
      if (source === "binance") await connectBinance(gen);
      else await connectHyperliquid(gen);
      if (gen !== generation) return;
      acceptingClose = true;
      connecting = false;
      armSilence(gen);
      emitStatus();
    } catch {
      if (gen !== generation) return;
      closeSockets();
      scheduleReconnect(gen);
    }
  }

  function stop() {
    generation += 1;
    clearTimers();
    closeSockets();
    connected = false;
    connecting = false;
    lastMessageAt = 0;
    emitStatus();
  }

  function start(options = {}) {
    const nextSource = options.source === "binance" ? "binance" : "hyperliquid";
    const nextBasis = String(options.basis || "mark");
    const nextCoins = Array.isArray(options.coins) ? options.coins.filter(Boolean) : [];
    onQuotes = typeof options.onQuotes === "function" ? options.onQuotes : onQuotes;
    onStatus = typeof options.onStatus === "function" ? options.onStatus : onStatus;
    const sourceChanged = nextSource !== source;
    const basisChanged = nextBasis !== basis;
    const idle = !connected && !connecting && !reconnectTimer;
    source = nextSource;
    basis = nextBasis;
    coins = nextCoins;
    wantedHl = new Set(coins);
    if (sourceChanged || (source === "binance" && basisChanged) || idle) {
      generation += 1;
      clearTimers();
      closeSockets();
      backoffStep = 0;
      connect(generation);
      return;
    }
    if (source === "hyperliquid") {
      const socket = sockets[0];
      if (socket && socket.readyState === WebSocket.OPEN) syncHlSubscriptions(socket);
    }
  }

  function updateWatch(options = {}) {
    start({
      source,
      basis: options.basis || basis,
      coins: options.coins || coins,
      onQuotes,
      onStatus,
    });
  }

  function reconnect() {
    generation += 1;
    clearTimers();
    closeSockets();
    backoffStep = 0;
    connect(generation);
  }

  function status() {
    return { connected, connecting, source, lastMessageAt };
  }

  window.FlatlineStream = {
    start,
    updateWatch,
    reconnect,
    stop,
    status,
  };
})();
