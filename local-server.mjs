import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import dns from "node:dns/promises";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, "public");
const nativeEngine = path.join(root, "engine", "bin", "flatline-engine");
const wasmEngine = path.join(root, "engine", "bin", "flatline-engine.wasm");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

const SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;
const cache = {
  hyperliquid: { at: 0, payload: null },
  binance: { at: 0, payload: null },
};
let memoryState = { alerts: [], settings: {} };
const webhookHits = new Map();

function send(res, status, body, headers = {}) {
  const payload = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": typeof body === "string" || Buffer.isBuffer(body) ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit = 256_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function fetchJson(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data, text };
  } finally {
    clearTimeout(timer);
  }
}

function coinFromBinance(symbol) {
  if (!symbol.endsWith("USDT") || symbol.includes("_")) return null;
  const base = symbol.slice(0, -4);
  if (/^1000[A-Z0-9]+$/.test(base)) return `k${base.slice(4)}`;
  return base;
}

function binanceSymbol(coin) {
  if (/^k[A-Z0-9]+$/.test(coin)) return `1000${coin.slice(1)}USDT`;
  if (coin.endsWith("USDT")) return coin;
  return `${coin}USDT`;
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
  const symbols = Object.keys(prices).sort((a, b) => a.localeCompare(b));
  return {
    ok: true,
    source: "hyperliquid",
    endpoint: "https://api.hyperliquid.xyz/info",
    fetched_at: Date.now(),
    symbols,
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
  }
  throw new Error(lastError);
}

async function market(source) {
  const key = source === "binance" ? "binance" : "hyperliquid";
  const hit = cache[key];
  if (hit.payload && Date.now() - hit.at < 1200) return hit.payload;
  const payload = key === "binance" ? await loadBinance() : await loadHyperliquid();
  cache[key] = { at: Date.now(), payload };
  return payload;
}

function runNative(input) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(nativeEngine)) {
      reject(new Error("native engine missing"));
      return;
    }
    const child = spawn(nativeEngine, ["eval"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("engine timeout"));
    }, 4000);
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(err || `engine exit ${code}`));
        return;
      }
      resolve(out);
    });
    child.stdin.end(input);
  });
}

async function runEngine(payload) {
  try {
    return await runNative(JSON.stringify(payload));
  } catch (error) {
    throw new Error(`Blood engine failed: ${error.message}`);
  }
}

function loadState() {
  return memoryState;
}

function saveState(state) {
  memoryState = state;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function ipv4Private(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0)
  );
}

function isPrivateIp(ip) {
  const value = String(ip || "").toLowerCase();
  if (!value) return true;
  if (value.startsWith("::ffff:")) return isPrivateIp(value.slice(7));
  if (net.isIP(value) === 4) return ipv4Private(value);
  if (net.isIP(value) === 6) {
    return (
      value === "::1" ||
      value === "::" ||
      value.startsWith("fc") ||
      value.startsWith("fd") ||
      value.startsWith("fe80") ||
      value.startsWith("ff")
    );
  }
  return true;
}

function webhookKind(url) {
  const host = url.hostname.toLowerCase();
  if (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) {
    if (!url.pathname.startsWith("/api/webhooks/")) {
      throw new Error("discord webhook path must start with /api/webhooks/");
    }
    return "discord";
  }
  if (host === "ntfy.sh" || host.endsWith(".ntfy.sh") || host.includes("ntfy")) return "ntfy";
  return "json";
}

async function assertPublicWebhook(raw) {
  let url;
  try {
    url = new URL(String(raw || ""));
  } catch {
    throw new Error("webhook url is invalid");
  }
  if (url.protocol !== "https:") throw new Error("webhook url must use https");
  if (url.username || url.password) throw new Error("webhook url must not include credentials");
  if (url.port && url.port !== "443") throw new Error("webhook url must use port 443");
  if (String(raw).length > 500) throw new Error("webhook url is too long");
  const host = url.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("webhook host is not allowed");
  }
  if (net.isIP(host)) throw new Error("webhook host must be a public name");
  const records = await dns.lookup(host, { all: true });
  if (!records.length) throw new Error("webhook host did not resolve");
  for (const row of records) {
    if (isPrivateIp(row.address)) throw new Error("webhook host resolved to a private address");
  }
  return { url, kind: webhookKind(url) };
}

function allowWebhook(ip) {
  const now = Date.now();
  const recent = (webhookHits.get(ip) || []).filter((at) => now - at < 60_000);
  if (recent.length >= 20) return false;
  recent.push(now);
  webhookHits.set(ip, recent);
  return true;
}

async function forwardWebhook(rawUrl, payload) {
  const { url, kind } = await assertPublicWebhook(rawUrl);
  const title = String(payload?.title || "FLATLINE ping").slice(0, 180);
  const body = String(payload?.body || title).slice(0, 500);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    let res;
    if (kind === "ntfy") {
      res = await fetch(url, {
        method: "POST",
        redirect: "manual",
        signal: ctrl.signal,
        headers: { title, "content-type": "text/plain; charset=utf-8" },
        body,
      });
    } else if (kind === "discord") {
      res = await fetch(url, {
        method: "POST",
        redirect: "manual",
        signal: ctrl.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: `${title}\n${body}`.slice(0, 1800) }),
      });
    } else {
      res = await fetch(url, {
        method: "POST",
        redirect: "manual",
        signal: ctrl.signal,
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
    if (res.status >= 300 && res.status < 400) throw new Error("webhook redirects are not followed");
    if (!res.ok) throw new Error(`webhook returned ${res.status}`);
    return { ok: true, status: res.status, kind };
  } finally {
    clearTimeout(timer);
  }
}

function safePublic(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const rel = decoded === "/" ? "/index.html" : decoded;
  const resolved = path.normalize(path.join(publicDir, rel));
  if (!resolved.startsWith(publicDir)) return null;
  return resolved;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

    if (req.method === "GET" && url.pathname === "/api/health") {
      send(res, 200, {
        ok: true,
        app: "flatline",
        engine: fs.existsSync(nativeEngine) ? "native" : fs.existsSync(wasmEngine) ? "wasm" : "missing",
        now: Date.now(),
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/market") {
      const source = url.searchParams.get("source") === "binance" ? "binance" : "hyperliquid";
      try {
        const payload = await market(source);
        send(res, 200, { ...payload, heartbeat: Date.now() });
      } catch (error) {
        if (source === "binance") {
          try {
            const fallback = await market("hyperliquid");
            send(res, 200, {
              ...fallback,
              heartbeat: Date.now(),
              fallback_from: "binance",
              note: `Binance feed failed (${error.message}). Showing Hyperliquid.`,
            });
            return;
          } catch (fallbackError) {
            send(res, 502, { ok: false, error: fallbackError.message });
            return;
          }
        }
        send(res, 502, { ok: false, error: error.message });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/eval") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        send(res, 400, { ok: false, error: "invalid json" });
        return;
      }
      const alerts = Array.isArray(body.alerts) ? body.alerts.slice(0, 32) : [];
      const prices = Array.isArray(body.prices) ? body.prices.slice(0, 64) : [];
      const ack_ids = Array.isArray(body.ack_ids) ? body.ack_ids.slice(0, 32).map(String) : [];
      const text = await runEngine({
        op: typeof body.op === "string" ? body.op : "eval",
        now_ms: Number(body.now_ms) || Date.now(),
        snooze_ms: Number(body.snooze_ms) || 300000,
        ack_ids,
        prices,
        alerts,
      });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(text.endsWith("\n") ? text : `${text}\n`);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      send(res, 200, loadState());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/webhook") {
      const ip = req.socket.remoteAddress || "unknown";
      if (!allowWebhook(ip)) {
        send(res, 429, { ok: false, error: "webhook rate limit" });
        return;
      }
      const raw = await readBody(req, 8_000);
      let body;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        send(res, 400, { ok: false, error: "invalid json" });
        return;
      }
      try {
        const result = await forwardWebhook(body.url, body.payload && typeof body.payload === "object" ? body.payload : {});
        send(res, 200, result);
      } catch (error) {
        send(res, 400, { ok: false, error: error.message || "webhook failed" });
      }
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/state") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        send(res, 400, { ok: false, error: "invalid json" });
        return;
      }
      const alerts = Array.isArray(body.alerts) ? body.alerts.slice(0, 32) : [];
      saveState({ alerts, settings: body.settings && typeof body.settings === "object" ? body.settings : {} });
      send(res, 200, { ok: true });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, { ok: false, error: "method not allowed" });
      return;
    }

    const file = safePublic(url.pathname);
    if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      send(res, 404, "not found");
      return;
    }
    const ext = path.extname(file);
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(file).pipe(res);
  } catch (error) {
    send(res, 500, { ok: false, error: error.message || "server error" });
  }
});

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    console.log(`FLATLINE listening on http://127.0.0.1:${PORT}`);
  });
}

export { binanceSymbol, coinFromBinance, server, assertPublicWebhook, isPrivateIp };
