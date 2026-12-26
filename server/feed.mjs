import {
  applyQuotePatch,
  parseBinanceMarkPriceArr,
  parseHyperliquidActiveAssetCtx,
  pricesFromQuotes,
  selectQuote,
} from "../market.mjs";

const HL_WS = "wss://api.hyperliquid.xyz/ws";
const BINANCE_MARK_URLS = [
  "wss://fstream.binance.com/market/ws/!markPrice@arr@1s",
  "wss://fstream.binance.com/ws/!markPrice@arr@1s",
  "wss://fstream.binancefuture.com/market/ws/!markPrice@arr@1s",
];

export function createFeed({ loadMarket }) {
  const books = {
    hyperliquid: { quotes: {}, at: 0, source: "hyperliquid" },
    binance: { quotes: {}, at: 0, source: "binance" },
  };
  const sockets = [];
  const hlCoins = new Set(["BTC", "ETH", "SOL", "HYPE", "DOGE"]);
  let hlSocket = null;
  let restTimer = null;
  let stopped = false;

  function touch(source, quotes) {
    const book = books[source];
    for (const [symbol, quote] of Object.entries(quotes || {})) {
      book.quotes[symbol] = applyQuotePatch(book.quotes[symbol], quote);
    }
    book.at = Date.now();
  }

  async function poll(source) {
    try {
      const payload = await loadMarket(source);
      if (payload?.quotes) touch(source, payload.quotes);
    } catch {
      /* keep last good book */
    }
  }

  function openSocket(url, onMessage) {
    if (typeof WebSocket === "undefined") return null;
    try {
      const socket = new WebSocket(url);
      socket.addEventListener("message", (event) => {
        try {
          onMessage(typeof event.data === "string" ? event.data : String(event.data));
        } catch {
          /* ignore malformed frames */
        }
      });
      sockets.push(socket);
      return socket;
    } catch {
      return null;
    }
  }

  function subscribeHl(coin) {
    if (!coin) return;
    hlCoins.add(coin);
    if (hlSocket && hlSocket.readyState === 1) {
      hlSocket.send(JSON.stringify({ method: "subscribe", subscription: { type: "activeAssetCtx", coin } }));
    }
  }

  function startSockets() {
    const hl = openSocket(HL_WS, (text) => {
      const parsed = parseHyperliquidActiveAssetCtx(text);
      if (parsed) touch("hyperliquid", { [parsed.symbol]: parsed.quote });
    });
    hlSocket = hl;
    hl?.addEventListener("open", () => {
      for (const coin of hlCoins) {
        hl.send(JSON.stringify({ method: "subscribe", subscription: { type: "activeAssetCtx", coin } }));
      }
    });
    for (const url of BINANCE_MARK_URLS) {
      const socket = openSocket(url, (text) => {
        try {
          touch("binance", parseBinanceMarkPriceArr(JSON.parse(text)));
        } catch {
          /* ignore */
        }
      });
      if (socket) break;
    }
  }

  async function start() {
    stopped = false;
    await Promise.allSettled([poll("hyperliquid"), poll("binance")]);
    startSockets();
    restTimer = setInterval(() => {
      if (stopped) return;
      poll("hyperliquid");
      poll("binance");
    }, 1500);
  }

  function stop() {
    stopped = true;
    clearInterval(restTimer);
    for (const socket of sockets) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
    sockets.length = 0;
  }

  function snapshot(source, basis = "mark") {
    const key = source === "binance" ? "binance" : "hyperliquid";
    const book = books[key];
    const selected = pricesFromQuotes(book.quotes, basis, key);
    return {
      source: key,
      quotes: book.quotes,
      prices: selected.prices,
      fetched_at: book.at,
    };
  }

  function priceFor(source, basis, symbol) {
    const key = source === "binance" ? "binance" : "hyperliquid";
    return selectQuote(books[key].quotes[symbol], basis, key).price;
  }

  return { start, stop, snapshot, priceFor, touch, books, subscribeHl };
}
