(() => {
  let wasmBytes = null;

  async function fetchJson(url, options = {}) {
    const res = await fetch(url, options);
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  }

  async function loadHyperliquid() {
    const quotes = window.FlatlineQuotes;
    const res = await fetchJson("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    });
    if (!res.ok || !Array.isArray(res.data)) {
      throw new Error(`Hyperliquid metaAndAssetCtxs unavailable (${res.status})`);
    }
    const parsed = quotes.parseHyperliquidMetaAndAssetCtxs(res.data);
    if (!parsed.symbols.length) throw new Error("Hyperliquid returned no usable perp prices");
    return {
      ok: true,
      source: "hyperliquid",
      endpoint: "https://api.hyperliquid.xyz/info",
      default_basis: "mark",
      fetched_at: Date.now(),
      ...parsed,
    };
  }

  async function loadBinance() {
    const quotes = window.FlatlineQuotes;
    const hosts = ["https://fapi.binance.com", "https://www.binance.com"];
    let lastError = "Binance futures unavailable";
    for (const host of hosts) {
      try {
        const [premium, ticker] = await Promise.all([
          fetchJson(`${host}/fapi/v1/premiumIndex`),
          fetchJson(`${host}/fapi/v1/ticker/price`),
        ]);
        let marks = {};
        let lasts = {};
        if (premium.ok && Array.isArray(premium.data)) marks = quotes.parseBinancePremiumIndex(premium.data);
        if (ticker.ok && Array.isArray(ticker.data)) lasts = quotes.parseBinanceTickerPrice(ticker.data);
        if (!Object.keys(marks).length && !Object.keys(lasts).length) {
          lastError = premium.data?.msg || ticker.data?.msg || `Binance ${premium.status}/${ticker.status} from ${host}`;
          continue;
        }
        return {
          ok: true,
          source: "binance",
          endpoint: `${host}/fapi/v1/premiumIndex`,
          default_basis: "mark",
          fetched_at: Date.now(),
          ...quotes.assembleBinanceQuotes(marks, lasts),
          note: host.includes("fapi.binance.com") ? "" : "fapi.binance.com was unreachable; using Binance futures mirror",
        };
      } catch (error) {
        lastError = error.message || lastError;
      }
    }
    throw new Error(lastError);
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
    coinFromBinance: (...args) => window.FlatlineQuotes.coinFromBinance(...args),
  };
})();
