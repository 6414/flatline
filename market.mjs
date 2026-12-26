import { fundingView } from "./safety.mjs";

const SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;

function withFunding(quote, rate, source) {
  const view = fundingView(rate, source);
  return { ...quote, ...view, fundingRate: view.funding };
}

export function coinFromBinance(symbol) {
  if (!symbol.endsWith("USDT") || symbol.includes("_")) return null;
  const base = symbol.slice(0, -4);
  if (/^1000[A-Z0-9]+$/.test(base)) return `k${base.slice(4)}`;
  return base;
}

export function binanceSymbol(coin) {
  if (/^k[A-Z0-9]+$/.test(coin)) return `1000${coin.slice(1)}USDT`;
  if (coin.endsWith("USDT")) return coin;
  return `${coin}USDT`;
}

export function finitePrice(value) {
  if (value == null || value === "") return null;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : null;
}

export function normalizeBasis(basis, source) {
  const value = String(basis || "mark").toLowerCase();
  if (source === "binance") return value === "last" || value === "mid" ? "last" : "mark";
  return value === "mid" || value === "last" ? "mid" : "mark";
}

export function parseHyperliquidCtxs(payload) {
  if (!Array.isArray(payload) || payload.length < 2) {
    throw new Error("Hyperliquid metaAndAssetCtxs unavailable");
  }
  const meta = payload[0] && typeof payload[0] === "object" ? payload[0] : {};
  const ctxs = Array.isArray(payload[1]) ? payload[1] : [];
  const universe = Array.isArray(meta.universe) ? meta.universe : [];
  const quotes = {};
  for (let i = 0; i < universe.length; i += 1) {
    const name = universe[i]?.name;
    if (typeof name !== "string" || !SYMBOL_RE.test(name) || name.startsWith("#") || name.startsWith("@")) continue;
    const ctx = ctxs[i] && typeof ctxs[i] === "object" ? ctxs[i] : {};
    const mark = finitePrice(ctx.markPx);
    const mid = finitePrice(ctx.midPx);
    if (mark == null && mid == null) continue;
    quotes[name] = withFunding({ mark, mid, last: null }, ctx.funding, "hyperliquid");
  }
  return quotes;
}

export function parseBinanceMarks(rows) {
  if (!Array.isArray(rows)) throw new Error("Binance mark prices unavailable");
  const quotes = {};
  for (const row of rows) {
    const coin = coinFromBinance(String(row?.symbol || ""));
    const mark = finitePrice(row?.markPrice);
    if (!coin || !SYMBOL_RE.test(coin) || mark == null) continue;
    quotes[coin] = withFunding({ mark, mid: null, last: null }, row?.lastFundingRate, "binance");
  }
  return quotes;
}

export function parseBinanceLast(rows) {
  if (!Array.isArray(rows)) throw new Error("Binance last prices unavailable");
  const quotes = {};
  for (const row of rows) {
    const coin = coinFromBinance(String(row?.symbol || ""));
    const last = finitePrice(row?.price);
    if (!coin || !SYMBOL_RE.test(coin) || last == null) continue;
    quotes[coin] = { mark: null, mid: null, last };
  }
  return quotes;
}

export function mergeQuotes(...maps) {
  const quotes = {};
  for (const map of maps) {
    for (const [symbol, quote] of Object.entries(map || {})) {
      const prev = quotes[symbol] || { mark: null, mid: null, last: null };
      quotes[symbol] = {
        mark: quote.mark ?? prev.mark,
        mid: quote.mid ?? prev.mid,
        last: quote.last ?? prev.last,
        funding: quote.funding ?? prev.funding ?? null,
        fundingRate: quote.fundingRate ?? prev.fundingRate ?? quote.funding ?? prev.funding ?? null,
        fundingHourly: quote.fundingHourly ?? prev.fundingHourly ?? null,
        funding8h: quote.funding8h ?? prev.funding8h ?? null,
        fundingAnnual: quote.fundingAnnual ?? prev.fundingAnnual ?? null,
      };
    }
  }
  return quotes;
}

export function selectQuote(quote, basis, source) {
  const wanted = normalizeBasis(basis, source);
  if (!quote) return { price: null, basis: "mark", wanted, fallback: false, note: "" };
  if (source === "binance") {
    if (wanted === "last") {
      if (quote.last != null) return { price: quote.last, basis: "last", wanted, fallback: false, note: "" };
      if (quote.mark != null) {
        return { price: quote.mark, basis: "mark", wanted, fallback: true, note: "last unavailable · using mark" };
      }
    }
    if (quote.mark != null) return { price: quote.mark, basis: "mark", wanted, fallback: false, note: "" };
    if (quote.last != null) {
      return { price: quote.last, basis: "last", wanted, fallback: true, note: "mark unavailable · using last" };
    }
    return { price: null, basis: "mark", wanted, fallback: false, note: "" };
  }
  if (wanted === "mid") {
    if (quote.mid != null) return { price: quote.mid, basis: "mid", wanted, fallback: false, note: "" };
    if (quote.mark != null) {
      return { price: quote.mark, basis: "mark", wanted, fallback: true, note: "mid unavailable · using mark" };
    }
  }
  if (quote.mark != null) return { price: quote.mark, basis: "mark", wanted, fallback: false, note: "" };
  if (quote.mid != null) {
    return { price: quote.mid, basis: "mid", wanted, fallback: true, note: "mark unavailable · using mid" };
  }
  return { price: null, basis: "mark", wanted, fallback: false, note: "" };
}

export function pricesFromQuotes(quotes, basis, source) {
  const prices = {};
  const notes = {};
  for (const [symbol, quote] of Object.entries(quotes || {})) {
    const picked = selectQuote(quote, basis, source);
    if (picked.price == null) continue;
    prices[symbol] = picked.price;
    if (picked.note) notes[symbol] = picked.note;
  }
  return { prices, notes };
}

export function marketPayload(source, quotes, extra = {}) {
  const selected = pricesFromQuotes(quotes, "mark", source);
  return {
    ok: true,
    source,
    fetched_at: Date.now(),
    symbols: Object.keys(quotes).sort((a, b) => a.localeCompare(b)),
    quotes,
    prices: selected.prices,
    basis: "mark",
    ...extra,
  };
}

export function unwrapBinancePayload(payload) {
  if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.data != null) {
    return payload.data;
  }
  return payload;
}

export function parseHyperliquidActiveAssetCtx(message) {
  const payload = typeof message === "string" ? JSON.parse(message) : message;
  if (!payload || typeof payload !== "object") return null;
  const channel = payload.channel;
  if (channel && channel !== "activeAssetCtx" && channel !== "activeSpotAssetCtx") return null;
  const data = payload.data && typeof payload.data === "object" ? payload.data : payload;
  const coin = data.coin;
  if (typeof coin !== "string" || !SYMBOL_RE.test(coin) || coin.startsWith("#") || coin.startsWith("@")) return null;
  const ctx = data.ctx && typeof data.ctx === "object" ? data.ctx : {};
  const mark = finitePrice(ctx.markPx);
  const mid = finitePrice(ctx.midPx);
  if (mark == null && mid == null) return null;
  return { symbol: coin, quote: withFunding({ mark, mid, last: null }, ctx.funding, "hyperliquid") };
}

export function parseBinanceMarkPriceArr(payload) {
  const rows = unwrapBinancePayload(payload);
  if (!Array.isArray(rows)) return {};
  const quotes = {};
  for (const row of rows) {
    if (row?.st != null && Number(row.st) !== 1) continue;
    const coin = coinFromBinance(String(row?.symbol || row?.s || ""));
    const mark = finitePrice(row?.markPrice ?? row?.p);
    if (!coin || !SYMBOL_RE.test(coin) || mark == null) continue;
    quotes[coin] = withFunding({ mark }, row?.r, "binance");
  }
  return quotes;
}

export function parseBinanceMiniTickerArr(payload) {
  const rows = unwrapBinancePayload(payload);
  if (!Array.isArray(rows)) return {};
  const quotes = {};
  for (const row of rows) {
    if (row?.st != null && Number(row.st) !== 1) continue;
    const coin = coinFromBinance(String(row?.symbol || row?.s || ""));
    const last = finitePrice(row?.price ?? row?.c);
    if (!coin || !SYMBOL_RE.test(coin) || last == null) continue;
    quotes[coin] = { last };
  }
  return quotes;
}

export function acceptFresher(current = {}, incoming = {}) {
  const currentSeq = Number(current.seq);
  const incomingSeq = Number(incoming.seq);
  const currentAt = Number(current.at);
  const incomingAt = Number(incoming.at);
  if (Number.isFinite(incomingSeq) && Number.isFinite(currentSeq) && incomingSeq < currentSeq) return false;
  if (Number.isFinite(incomingAt) && Number.isFinite(currentAt) && incomingAt < currentAt) return false;
  return true;
}

export function applyQuotePatch(prev, patch) {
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
