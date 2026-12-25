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
    const [mids, meta] = await Promise.all([
      fetchJson("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "allMids" }),
      }),
      fetchJson("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "meta" }),
      }),
    ]);
    if (!mids.ok || !mids.data || typeof mids.data !== "object") {
      throw new Error(`Hyperliquid mids unavailable (${mids.status})`);
    }
    const universe = Array.isArray(meta.data?.universe) ? meta.data.universe : [];
    const names = universe.map((row) => row?.name).filter((name) => typeof name === "string" && SYMBOL_RE.test(name));
    const prices = {};
    for (const name of names.length ? names : Object.keys(mids.data)) {
      if (!SYMBOL_RE.test(name) || name.startsWith("#") || name.startsWith("@")) continue;
      const price = Number(mids.data[name]);
      if (Number.isFinite(price) && price > 0) prices[name] = price;
    }
    return {
      ok: true,
      source: "hyperliquid",
      endpoint: "https://api.hyperliquid.xyz/info",
      fetched_at: Date.now(),
      symbols: Object.keys(prices).sort((a, b) => a.localeCompare(b)),
      prices,
    };
  }

  async function loadBinance() {
    const urls = [
      "https://fapi.binance.com/fapi/v1/ticker/price",
      "https://www.binance.com/fapi/v1/ticker/price",
    ];
    let lastError = "Binance futures unavailable";
    for (const url of urls) {
      try {
        const res = await fetchJson(url);
        if (!res.ok || !Array.isArray(res.data)) {
          lastError = res.data?.msg || `Binance ${res.status} from ${url}`;
          continue;
        }
        const prices = {};
        for (const row of res.data) {
          const coin = coinFromBinance(String(row.symbol || ""));
          const price = Number(row.price);
          if (!coin || !SYMBOL_RE.test(coin) || !Number.isFinite(price) || price <= 0) continue;
          prices[coin] = price;
        }
        return {
          ok: true,
          source: "binance",
          endpoint: url,
          fetched_at: Date.now(),
          symbols: Object.keys(prices).sort((a, b) => a.localeCompare(b)),
          prices,
          note: url.includes("fapi.binance.com") ? "" : "fapi.binance.com was unreachable; using Binance futures mirror",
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

  window.FlatlineRuntime = { market, evaluate, postWebhook, coinFromBinance };
})();
