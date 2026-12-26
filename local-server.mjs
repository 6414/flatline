import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import dns from "node:dns/promises";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  binanceSymbol,
  coinFromBinance,
  marketPayload,
  mergeQuotes,
  parseBinanceLast,
  parseBinanceMarks,
  parseHyperliquidCtxs,
} from "./market.mjs";
import { formatNotify, normalizeAddress, parseClearinghouseState } from "./safety.mjs";
import { createFeed } from "./server/feed.mjs";
import { createWatcher, validWatchKey } from "./server/watcher.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(root, "public");
const nativeEngine = path.join(root, "engine", "bin", "flatline-engine");
const wasmEngine = path.join(root, "engine", "bin", "flatline-engine.wasm");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

const cache = {
  hyperliquid: { at: 0, payload: null },
  binance: { at: 0, payload: null },
};
const inflight = {
  hyperliquid: null,
  binance: null,
};
const MARKET_TTL_MS = 400;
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

async function fetchJson(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", ...options, signal: ctrl.signal });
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
    const res = await fetchJson(url);
    if (!res.ok || !Array.isArray(res.data)) {
      lastError = res.data?.msg || `Binance ${res.status} from ${url}`;
      continue;
    }
    return { url, rows: res.data };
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
  const hit = cache[key];
  if (hit.payload && Date.now() - hit.at < MARKET_TTL_MS) return hit.payload;
  if (inflight[key]) return inflight[key];
  inflight[key] = (async () => {
    try {
      const payload = key === "binance" ? await loadBinance() : await loadHyperliquid();
      cache[key] = { at: Date.now(), payload };
      return payload;
    } finally {
      inflight[key] = null;
    }
  })();
  return inflight[key];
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

async function evaluateAlerts(alerts, prices, nowMs) {
  const text = await runEngine({
    op: "eval",
    now_ms: nowMs,
    snooze_ms: 300000,
    ack_ids: [],
    prices,
    alerts,
  });
  const data = JSON.parse(text);
  if (!data?.ok) throw new Error(data?.error || "engine failed");
  return data.alerts || [];
}

const feed = createFeed({ loadMarket: market });
const watcher = createWatcher({
  getSnapshot: (source, basis) => feed.snapshot(source, basis),
  evaluate: evaluateAlerts,
  dispatch: dispatchNotify,
});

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
  ".webmanifest": "application/manifest+json; charset=utf-8",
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

async function loadHyperliquidPositions(address) {
  const user = normalizeAddress(address);
  if (!user) throw new Error("wallet address must be a public 0x address");
  const res = await fetchJson("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "clearinghouseState", user }),
  }, 5000);
  if (!res.ok) throw new Error(`Hyperliquid clearinghouseState unavailable (${res.status})`);
  return {
    ok: true,
    address: user,
    positions: parseClearinghouseState(res.data),
    fetched_at: Date.now(),
  };
}

async function dispatchNotify(channel, config, payload) {
  const formatted = formatNotify(channel, config, payload);
  if (formatted.webhook || channel === "ntfy") {
    await assertPublicWebhook(formatted.url);
  } else {
    const host = new URL(formatted.url).hostname;
    if (channel === "telegram" && host !== "api.telegram.org") throw new Error("telegram host is not allowed");
    if (channel === "pushover" && host !== "api.pushover.net") throw new Error("pushover host is not allowed");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(formatted.url, {
      method: formatted.method,
      redirect: "manual",
      signal: ctrl.signal,
      headers: formatted.headers,
      body: formatted.body,
    });
    if (res.status >= 300 && res.status < 400) throw new Error("notify redirects are not followed");
    if (!res.ok) throw new Error(`notify returned ${res.status}`);
    return { ok: true, status: res.status, channel };
  } finally {
    clearTimeout(timer);
  }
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

    if (req.method === "POST" && url.pathname === "/api/hyperliquid/positions") {
      const raw = await readBody(req, 4_000);
      let body;
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        send(res, 400, { ok: false, error: "invalid json" });
        return;
      }
      try {
        send(res, 200, await loadHyperliquidPositions(body.address || body.user));
      } catch (error) {
        send(res, 400, { ok: false, error: error.message || "positions unavailable" });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/notify") {
      const ip = req.socket.remoteAddress || "unknown";
      if (!allowWebhook(ip)) {
        send(res, 429, { ok: false, error: "notify rate limit" });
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
        const result = await dispatchNotify(
          String(body.channel || ""),
          body.config && typeof body.config === "object" ? body.config : {},
          body.payload && typeof body.payload === "object" ? body.payload : {},
        );
        send(res, 200, result);
      } catch (error) {
        send(res, 400, { ok: false, error: error.message || "notify failed" });
      }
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

    if (req.method === "GET" && url.pathname === "/api/watcher/status") {
      send(res, 200, watcher.status());
      return;
    }

    if (url.pathname === "/api/watcher/state" || url.pathname === "/api/watcher/disarm") {
      const key = String(req.headers["x-flatline-watch-key"] || "");
      if (!validWatchKey(key)) {
        send(res, 401, { ok: false, error: "watch key required" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/watcher/state") {
        const state = watcher.read(key);
        send(res, 200, state || { ok: true, enabled: false, alerts: [], incidents: [], channels: {}, rules: {} });
        return;
      }
      if (req.method === "PUT" && url.pathname === "/api/watcher/state") {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          send(res, 400, { ok: false, error: "invalid json" });
          return;
        }
        try {
          const saved = watcher.sync(key, body);
          for (const alert of saved.alerts || []) feed.subscribeHl(alert.symbol);
          send(res, 200, saved);
        } catch (error) {
          send(res, 400, { ok: false, error: error.message || "watch sync failed" });
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/watcher/disarm") {
        const raw = await readBody(req, 4_000);
        let body;
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          send(res, 400, { ok: false, error: "invalid json" });
          return;
        }
        const saved = watcher.disarm(key, { id: body.id, all: Boolean(body.all) });
        if (!saved) {
          send(res, 404, { ok: false, error: "watch not found" });
          return;
        }
        send(res, 200, saved);
        return;
      }
      send(res, 405, { ok: false, error: "method not allowed" });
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
  server.listen(PORT, HOST, async () => {
    await feed.start().catch(() => {});
    watcher.start();
    console.log(`FLATLINE listening on http://127.0.0.1:${PORT}`);
  });
}

export { binanceSymbol, coinFromBinance, server, assertPublicWebhook, isPrivateIp, loadHyperliquidPositions, watcher, feed };
