(() => {
  const SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;

  function coinFromBinance(symbol) {
    if (!symbol.endsWith("USDT") || symbol.includes("_")) return null;
    const base = symbol.slice(0, -4);
    if (/^1000[A-Z0-9]+$/.test(base)) return `k${base.slice(4)}`;
    return base;
  }

  function finitePrice(value) {
    if (value == null || value === "") return null;
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function allowedCoin(name) {
    return typeof name === "string" && SYMBOL_RE.test(name) && !name.startsWith("#") && !name.startsWith("@");
  }

  function normalizeSource(source) {
    return source === "binance" ? "binance" : "hyperliquid";
  }

  function altBasis(source) {
    return normalizeSource(source) === "binance" ? "last" : "mid";
  }

  function normalizeBasis(basis, source) {
    const value = String(basis || "mark").toLowerCase();
    if (value === "mark") return "mark";
    const alt = altBasis(source);
    if (value === alt || value === "mid" || value === "last") return alt;
    return "mark";
  }

  function sortedSymbols(...maps) {
    const names = new Set();
    for (const map of maps) {
      for (const name of Object.keys(map || {})) names.add(name);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  function defaultPrices(symbols, marks, fallback) {
    const prices = {};
    for (const name of symbols) {
      const price = finitePrice(marks?.[name]) ?? finitePrice(fallback?.[name]);
      if (price != null) prices[name] = price;
    }
    return prices;
  }

  function parseHyperliquidMetaAndAssetCtxs(payload) {
    if (!Array.isArray(payload) || payload.length < 2) {
      throw new Error("Hyperliquid metaAndAssetCtxs payload is invalid");
    }
    const universe = Array.isArray(payload[0]?.universe) ? payload[0].universe : null;
    const ctxs = Array.isArray(payload[1]) ? payload[1] : null;
    if (!universe || !ctxs) {
      throw new Error("Hyperliquid metaAndAssetCtxs payload is invalid");
    }

    const marks = {};
    const mids = {};
    const n = Math.min(universe.length, ctxs.length);
    for (let i = 0; i < n; i += 1) {
      const name = universe[i]?.name;
      if (!allowedCoin(name)) continue;
      const mark = finitePrice(ctxs[i]?.markPx);
      const mid = finitePrice(ctxs[i]?.midPx);
      if (mark == null && mid == null) continue;
      if (mark != null) marks[name] = mark;
      mids[name] = mid;
    }

    const symbols = sortedSymbols(marks, mids);
    return {
      marks,
      mids,
      lasts: {},
      prices: defaultPrices(symbols, marks, mids),
      symbols,
    };
  }

  function parseBinancePremiumIndex(rows) {
    if (!Array.isArray(rows)) {
      throw new Error("Binance premiumIndex payload is invalid");
    }
    const marks = {};
    for (const row of rows) {
      const coin = coinFromBinance(String(row?.symbol || ""));
      const mark = finitePrice(row?.markPrice);
      if (!coin || !allowedCoin(coin) || mark == null) continue;
      marks[coin] = mark;
    }
    return marks;
  }

  function parseBinanceTickerPrice(rows) {
    if (!Array.isArray(rows)) {
      throw new Error("Binance ticker payload is invalid");
    }
    const lasts = {};
    for (const row of rows) {
      const coin = coinFromBinance(String(row?.symbol || ""));
      const last = finitePrice(row?.price);
      if (!coin || !allowedCoin(coin) || last == null) continue;
      lasts[coin] = last;
    }
    return lasts;
  }

  function assembleBinanceQuotes(marks, lasts) {
    const symbols = sortedSymbols(marks, lasts);
    const mids = {};
    for (const name of symbols) mids[name] = null;
    return {
      marks: marks || {},
      mids,
      lasts: lasts || {},
      prices: defaultPrices(symbols, marks, lasts),
      symbols,
    };
  }

  function selectQuote(market, symbol, basis) {
    const source = normalizeSource(market?.source);
    const requested = normalizeBasis(basis, source);
    const mark = finitePrice(market?.marks?.[symbol]);
    const mid = finitePrice(market?.mids?.[symbol]);
    const last = finitePrice(market?.lasts?.[symbol]);
    const listed = finitePrice(market?.prices?.[symbol]);

    if (requested === "mid") {
      if (mid != null) {
        return { price: mid, basis: "mid", requested, fallback: false, note: "" };
      }
      const fallback = mark ?? listed;
      if (fallback != null) {
        return {
          price: fallback,
          basis: mark != null ? "mark" : "mid",
          requested,
          fallback: true,
          note: "mid unavailable · using mark",
        };
      }
      return { price: null, basis: "mid", requested, fallback: false, note: "no print" };
    }

    if (requested === "last") {
      if (last != null) {
        return { price: last, basis: "last", requested, fallback: false, note: "" };
      }
      const fallback = mark ?? listed;
      if (fallback != null) {
        return {
          price: fallback,
          basis: mark != null ? "mark" : "last",
          requested,
          fallback: true,
          note: "last unavailable · using mark",
        };
      }
      return { price: null, basis: "last", requested, fallback: false, note: "no print" };
    }

    if (mark != null) {
      return { price: mark, basis: "mark", requested: "mark", fallback: false, note: "" };
    }
    const alt = source === "binance" ? last : mid;
    if (alt != null) {
      const used = source === "binance" ? "last" : "mid";
      return {
        price: alt,
        basis: used,
        requested: "mark",
        fallback: true,
        note: `mark unavailable · using ${used}`,
      };
    }
    if (listed != null) {
      return { price: listed, basis: "mark", requested: "mark", fallback: false, note: "" };
    }
    return { price: null, basis: "mark", requested: "mark", fallback: false, note: "no print" };
  }

  function pricesForBasis(market, basis) {
    const prices = {};
    const symbols = Array.isArray(market?.symbols) && market.symbols.length
      ? market.symbols
      : Object.keys(market?.prices || market?.marks || {});
    for (const symbol of symbols) {
      const quote = selectQuote(market, symbol, basis);
      if (quote.price != null) prices[symbol] = quote.price;
    }
    return prices;
  }

  function tapeLabel(source, basis) {
    const venue = normalizeSource(source) === "binance" ? "binance perp" : "hyperliquid perp";
    return `${venue} · ${normalizeBasis(basis, source)}`;
  }

  window.FlatlineQuotes = {
    coinFromBinance,
    finitePrice,
    normalizeSource,
    altBasis,
    normalizeBasis,
    parseHyperliquidMetaAndAssetCtxs,
    parseBinancePremiumIndex,
    parseBinanceTickerPrice,
    assembleBinanceQuotes,
    selectQuote,
    pricesForBasis,
    tapeLabel,
  };
})();
