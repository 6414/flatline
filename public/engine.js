(() => {
  const SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;
  let wasmBytes = null;

  function coinFromBinance(symbol) {
    if (!symbol.endsWith("USDT") || symbol.includes("_")) return null;
    const base = symbol.slice(0, -4);
    if (/^1000[A-Z0-9]+$/.test(base)) return `k${base.slice(4)}`;
    return base;
  }

  async function fetchJson(url, options = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(url, { cache: "no-store", ...options, signal: ctrl.signal });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      return { ok: res.ok, status: res.status, data };
    } catch (error) {
      if (error?.name === "AbortError") throw new Error("market request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function finitePrice(value) {
    if (value == null || value === "") return null;
    const price = Number(value);
    return Number.isFinite(price) && price > 0 ? price : null;
  }

  function normalizeBasis(basis, source) {
    const value = String(basis || "mark").toLowerCase();
    if (source === "binance") return value === "last" || value === "mid" ? "last" : "mark";
    return value === "mid" || value === "last" ? "mid" : "mark";
  }

  function parseHyperliquidCtxs(payload) {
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
      const funding = Number(ctx.funding);
      const hourly = Number.isFinite(funding) ? funding : null;
      quotes[name] = {
        mark,
        mid,
        last: null,
        funding: hourly,
        fundingRate: hourly,
        fundingHourly: hourly,
        funding8h: hourly == null ? null : hourly * 8,
        fundingAnnual: hourly == null ? null : hourly * 24 * 365,
      };
    }
    return quotes;
  }

  function parseBinanceMarks(rows) {
    const quotes = {};
    for (const row of rows) {
      const coin = coinFromBinance(String(row?.symbol || ""));
      const mark = finitePrice(row?.markPrice);
      if (!coin || !SYMBOL_RE.test(coin) || mark == null) continue;
      const rate = Number(row?.lastFundingRate);
      const eight = Number.isFinite(rate) ? rate : null;
      quotes[coin] = {
        mark,
        mid: null,
        last: null,
        funding: eight,
        fundingRate: eight,
        fundingHourly: eight == null ? null : eight / 8,
        funding8h: eight,
        fundingAnnual: eight == null ? null : eight * 3 * 365,
      };
    }
    return quotes;
  }

  function parseBinanceLast(rows) {
    const quotes = {};
    for (const row of rows) {
      const coin = coinFromBinance(String(row?.symbol || ""));
      const last = finitePrice(row?.price);
      if (!coin || !SYMBOL_RE.test(coin) || last == null) continue;
      quotes[coin] = { mark: null, mid: null, last };
    }
    return quotes;
  }

  function mergeQuotes(...maps) {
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

  function selectQuote(quote, basis, source) {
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

  function pricesFromQuotes(quotes, basis, source) {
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

  function marketPayload(source, quotes, extra = {}) {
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

  function unwrapBinancePayload(payload) {
    if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.data != null) {
      return payload.data;
    }
    return payload;
  }

  function parseHyperliquidActiveAssetCtx(message) {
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
    const funding = Number(ctx.funding);
    const hourly = Number.isFinite(funding) ? funding : null;
    return {
      symbol: coin,
      quote: {
        mark,
        mid,
        last: null,
        funding: hourly,
        fundingRate: hourly,
        fundingHourly: hourly,
        funding8h: hourly == null ? null : hourly * 8,
        fundingAnnual: hourly == null ? null : hourly * 24 * 365,
      },
    };
  }

  function parseBinanceMarkPriceArr(payload) {
    const rows = unwrapBinancePayload(payload);
    if (!Array.isArray(rows)) return {};
    const quotes = {};
    for (const row of rows) {
      if (row?.st != null && Number(row.st) !== 1) continue;
      const coin = coinFromBinance(String(row?.symbol || row?.s || ""));
      const mark = finitePrice(row?.markPrice ?? row?.p);
      if (!coin || !SYMBOL_RE.test(coin) || mark == null) continue;
      const rate = Number(row?.r);
      const eight = Number.isFinite(rate) ? rate : null;
      quotes[coin] = {
        mark,
        funding: eight,
        fundingRate: eight,
        fundingHourly: eight == null ? null : eight / 8,
        funding8h: eight,
        fundingAnnual: eight == null ? null : eight * 3 * 365,
      };
    }
    return quotes;
  }

  function parseBinanceMiniTickerArr(payload) {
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

  function acceptFresher(current = {}, incoming = {}) {
    const currentSeq = Number(current.seq);
    const incomingSeq = Number(incoming.seq);
    const currentAt = Number(current.at);
    const incomingAt = Number(incoming.at);
    if (Number.isFinite(incomingSeq) && Number.isFinite(currentSeq) && incomingSeq < currentSeq) return false;
    if (Number.isFinite(incomingAt) && Number.isFinite(currentAt) && incomingAt < currentAt) return false;
    return true;
  }

  function applyQuotePatch(prev, patch) {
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

  async function loadHyperliquid() {
    const res = await fetchJson("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    });
    if (!res.ok) throw new Error(`Hyperliquid metaAndAssetCtxs unavailable (${res.status})`);
    const quotes = parseHyperliquidCtxs(res.data);
    if (!Object.keys(quotes).length) throw new Error("Hyperliquid returned no usable mark prices");
    return marketPayload("hyperliquid", quotes, {
      endpoint: "https://api.hyperliquid.xyz/info",
    });
  }

  async function fetchBinanceArray(urls) {
    let lastError = "Binance futures unavailable";
    for (const url of urls) {
      try {
        const res = await fetchJson(url);
        if (!res.ok || !Array.isArray(res.data)) {
          lastError = res.data?.msg || `Binance ${res.status} from ${url}`;
          continue;
        }
        return { url, rows: res.data };
      } catch (error) {
        lastError = error.message || lastError;
      }
    }
    throw new Error(lastError);
  }

  async function loadBinance() {
    const markUrls = [
      "https://fapi.binance.com/fapi/v1/premiumIndex",
      "https://www.binance.com/fapi/v1/premiumIndex",
    ];
    const lastUrls = [
      "https://fapi.binance.com/fapi/v1/ticker/price",
      "https://www.binance.com/fapi/v1/ticker/price",
    ];
    const [marks, lasts] = await Promise.allSettled([
      fetchBinanceArray(markUrls),
      fetchBinanceArray(lastUrls),
    ]);
    const markHit = marks.status === "fulfilled" ? marks.value : null;
    const lastHit = lasts.status === "fulfilled" ? lasts.value : null;
    if (!markHit && !lastHit) {
      throw new Error(marks.reason?.message || lasts.reason?.message || "Binance futures unavailable");
    }
    const quotes = mergeQuotes(
      markHit ? parseBinanceMarks(markHit.rows) : {},
      lastHit ? parseBinanceLast(lastHit.rows) : {},
    );
    if (!Object.keys(quotes).length) throw new Error("Binance returned no usable prices");
    const endpoint = markHit?.url || lastHit.url;
    return marketPayload("binance", quotes, {
      endpoint,
      note: endpoint.includes("fapi.binance.com") ? "" : "fapi.binance.com was unreachable; using Binance futures mirror",
    });
  }

  async function market(source) {
    const key = source === "binance" ? "binance" : "hyperliquid";
    try {
      return key === "binance" ? await loadBinance() : await loadHyperliquid();
    } catch (error) {
      if (key !== "binance") throw error;
      const fallback = await loadHyperliquid();
      return {
        ...fallback,
        fallback_from: "binance",
        note: `Binance feed failed (${error.message}). Showing Hyperliquid.`,
      };
    }
  }

  function readIovs(view, iovs, iovsLen) {
    const parts = [];
    for (let i = 0; i < iovsLen; i += 1) {
      parts.push({
        ptr: view.getUint32(iovs + i * 8, true),
        len: view.getUint32(iovs + i * 8 + 4, true),
      });
    }
    return parts;
  }

  async function loadWasm() {
    if (wasmBytes) return wasmBytes;
    const res = await fetch("/flatline-engine.wasm");
    if (!res.ok) throw new Error("Blood engine wasm missing");
    wasmBytes = await res.arrayBuffer();
    return wasmBytes;
  }

  async function evaluate(payload) {
    const input = new TextEncoder().encode(JSON.stringify(payload));
    let offset = 0;
    let stdout = "";
    let stderr = "";
    const decoder = new TextDecoder();
    let memory;
    const wasi = {
      fd_read(fd, iovs, iovsLen, nread) {
        if (fd !== 0) return 8;
        const view = new DataView(memory.buffer);
        let read = 0;
        for (const iov of readIovs(view, iovs, iovsLen)) {
          const slice = input.subarray(offset, offset + iov.len);
          new Uint8Array(memory.buffer, iov.ptr, slice.length).set(slice);
          offset += slice.length;
          read += slice.length;
          if (offset >= input.length) break;
        }
        view.setUint32(nread, read, true);
        return 0;
      },
      fd_write(fd, iovs, iovsLen, nwritten) {
        const view = new DataView(memory.buffer);
        let written = 0;
        let text = "";
        for (const iov of readIovs(view, iovs, iovsLen)) {
          text += decoder.decode(new Uint8Array(memory.buffer, iov.ptr, iov.len));
          written += iov.len;
        }
        if (fd === 2) stderr += text;
        else stdout += text;
        view.setUint32(nwritten, written, true);
        return 0;
      },
      proc_exit(code) {
        throw new Error(`exit ${code}`);
      },
    };
    const { instance } = await WebAssembly.instantiate(await loadWasm(), {
      wasi_snapshot_preview1: wasi,
    });
    memory = instance.exports.memory;
    instance.exports.__wasm_call_ctors();
    try {
      instance.exports._start();
    } catch (error) {
      if (!String(error.message || error).startsWith("exit ")) throw error;
      if (String(error.message) !== "exit 0") {
        throw new Error(stderr || error.message);
      }
    }
    const data = JSON.parse(stdout);
    if (!data.ok) throw new Error(data.error || "engine failed");
    return data;
  }

  async function postWebhook(url, payload) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("webhook url is invalid");
    }
    if (parsed.protocol !== "https:") throw new Error("webhook url must use https");
    const title = String(payload?.title || "FLATLINE ping").slice(0, 180);
    const body = String(payload?.body || title).slice(0, 500);
    const host = parsed.hostname.toLowerCase();
    let res;
    if (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) {
      res = await fetch(parsed, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: `${title}\n${body}`.slice(0, 1800) }),
      });
    } else if (host === "ntfy.sh" || host.endsWith(".ntfy.sh") || host.includes("ntfy")) {
      res = await fetch(parsed, {
        method: "POST",
        headers: { title, "content-type": "text/plain; charset=utf-8" },
        body,
      });
    } else {
      res = await fetch(parsed, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "flatline",
          kind: payload?.kind || "ping",
          title,
          body,
          symbol: payload?.symbol || "",
          price: Number(payload?.price) || 0,
          at: Date.now(),
        }),
      });
    }
    if (!res.ok) throw new Error(`webhook returned ${res.status}`);
    return { ok: true, status: res.status };
  }

  window.FlatlineRuntime = {
    market,
    evaluate,
    postWebhook,
    coinFromBinance,
    selectQuote,
    pricesFromQuotes,
    normalizeBasis,
    parseHyperliquidActiveAssetCtx,
    parseBinanceMarkPriceArr,
    parseBinanceMiniTickerArr,
    acceptFresher,
    applyQuotePatch,
  };
})();
