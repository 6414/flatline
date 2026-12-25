import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { coinFromBinance, binanceSymbol, assertPublicWebhook, isPrivateIp } from "../local-server.mjs";
import {
  assembleBinanceQuotes,
  normalizeBasis,
  parseBinancePremiumIndex,
  parseBinanceTickerPrice,
  parseHyperliquidMetaAndAssetCtxs,
  pricesForBasis,
  selectQuote,
  tapeLabel,
} from "../lib/quotes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const engine = path.join(root, "engine", "bin", "flatline-engine");

function evalEngine(payload) {
  const result = spawnSync(engine, ["eval"], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("binance symbols map onto Hyperliquid-style coins", () => {
  assert.equal(coinFromBinance("BTCUSDT"), "BTC");
  assert.equal(coinFromBinance("1000PEPEUSDT"), "kPEPE");
  assert.equal(binanceSymbol("BTC"), "BTCUSDT");
  assert.equal(binanceSymbol("kPEPE"), "1000PEPEUSDT");
});

const HL_FIXTURE = [
  {
    universe: [{ name: "BTC" }, { name: "MATIC" }, { name: "HYPE" }, { name: "@107" }],
  },
  [
    { markPx: "50068.0", midPx: "50068.5" },
    { markPx: "0.37621", midPx: null },
    { markPx: "70.298", midPx: "70.3035" },
    { markPx: "1.0", midPx: "1.0" },
  ],
];

test("metaAndAssetCtxs parsing keeps mark and nullable mid", () => {
  const parsed = parseHyperliquidMetaAndAssetCtxs(HL_FIXTURE);
  assert.equal(parsed.marks.BTC, 50068);
  assert.equal(parsed.mids.BTC, 50068.5);
  assert.equal(parsed.prices.BTC, 50068);
  assert.equal(parsed.marks.MATIC, 0.37621);
  assert.equal(parsed.mids.MATIC, null);
  assert.equal(parsed.prices.MATIC, 0.37621);
  assert.equal(parsed.symbols.includes("MATIC"), true);
  assert.equal(parsed.symbols.includes("@107"), false);
  assert.equal(Number.isFinite(parsed.prices.MATIC), true);
});

test("midPx null falls back to mark without dropping the coin", () => {
  const market = { source: "hyperliquid", ...parseHyperliquidMetaAndAssetCtxs(HL_FIXTURE) };
  const mid = selectQuote(market, "BTC", "mid");
  assert.equal(mid.price, 50068.5);
  assert.equal(mid.basis, "mid");
  assert.equal(mid.fallback, false);

  const thin = selectQuote(market, "MATIC", "mid");
  assert.equal(thin.price, 0.37621);
  assert.equal(thin.basis, "mark");
  assert.equal(thin.fallback, true);
  assert.equal(thin.note, "mid unavailable · using mark");
  assert.equal(Number.isNaN(thin.price), false);

  const selected = pricesForBasis(market, "mid");
  assert.equal(selected.MATIC, 0.37621);
  assert.equal(selected.BTC, 50068.5);
});

test("Binance premiumIndex mark parsing and last-price switch", () => {
  const marks = parseBinancePremiumIndex([
    { symbol: "BTCUSDT", markPrice: "50054.10000000" },
    { symbol: "1000PEPEUSDT", markPrice: "0.00394305" },
    { symbol: "BTCUSDT_250328", markPrice: "50100" },
    { symbol: "ETHUSDT", markPrice: "not-a-price" },
  ]);
  const lasts = parseBinanceTickerPrice([
    { symbol: "BTCUSDT", price: "50054.10" },
    { symbol: "1000PEPEUSDT", price: "0.0039410" },
  ]);
  assert.equal(marks.BTC, 50054.1);
  assert.equal(marks.kPEPE, 0.00394305);
  assert.equal(marks.ETH, undefined);
  const market = { source: "binance", ...assembleBinanceQuotes(marks, lasts) };
  assert.equal(market.prices.BTC, 50054.1);
  assert.equal(selectQuote(market, "BTC", "mark").price, 50054.1);
  assert.equal(selectQuote(market, "BTC", "last").price, 50054.1);
  assert.equal(selectQuote(market, "kPEPE", "last").price, 0.003941);
  assert.equal(selectQuote(market, "kPEPE", "last").basis, "last");
});

test("basis switching remaps mid and last by venue", () => {
  assert.equal(normalizeBasis(undefined, "hyperliquid"), "mark");
  assert.equal(normalizeBasis("mid", "hyperliquid"), "mid");
  assert.equal(normalizeBasis("last", "hyperliquid"), "mid");
  assert.equal(normalizeBasis("mid", "binance"), "last");
  assert.equal(normalizeBasis("last", "binance"), "last");
  assert.equal(tapeLabel("hyperliquid", "mark"), "hyperliquid perp · mark");
  assert.equal(tapeLabel("hyperliquid", "mid"), "hyperliquid perp · mid");
  assert.equal(tapeLabel("binance", "mark"), "binance perp · mark");
  assert.equal(tapeLabel("binance", "last"), "binance perp · last");

  const hl = { source: "hyperliquid", ...parseHyperliquidMetaAndAssetCtxs(HL_FIXTURE) };
  assert.equal(pricesForBasis(hl, "mark").BTC, 50068);
  assert.equal(pricesForBasis(hl, "mid").BTC, 50068.5);
});

test("Blood engine latches a below cross and holds through a bounce", () => {
  const first = evalEngine({
    op: "eval",
    now_ms: 10,
    prices: [{ symbol: "BTC", price: 99 }],
    alerts: [{ id: "a1", symbol: "BTC", direction: "BELOW", trigger: 100 }],
  });
  assert.equal(first.ok, true);
  assert.equal(first.engine, "flatline-blood");
  assert.equal(first.alerts[0].alarm, true);
  assert.equal(first.alerts[0].state, "ALARM_TRIGGERED");

  const bounce = evalEngine({
    op: "eval",
    now_ms: 11,
    prices: [{ symbol: "BTC", price: 108 }],
    alerts: [{
      id: "a1",
      symbol: "BTC",
      direction: "BELOW",
      trigger: 100,
      latched: true,
      triggered_at_ms: 10,
    }],
  });
  assert.equal(bounce.alerts[0].crossed, false);
  assert.equal(bounce.alerts[0].latched, true);
  assert.equal(bounce.alerts[0].alarm, true);
});

test("Blood engine fires ABOVE for shorts and take-profit", () => {
  const hit = evalEngine({
    op: "eval",
    now_ms: 20,
    prices: [{ symbol: "ETH", price: 2100 }],
    alerts: [{ id: "e1", symbol: "ETH", direction: "ABOVE", trigger: 2000 }],
  });
  assert.equal(hit.alerts[0].alarm, true);
  const safe = evalEngine({
    op: "eval",
    now_ms: 21,
    prices: [{ symbol: "ETH", price: 1900 }],
    alerts: [{ id: "e1", symbol: "ETH", direction: "ABOVE", trigger: 2000 }],
  });
  assert.equal(safe.alerts[0].alarm, false);
  assert.equal(safe.alerts[0].severity, "SAFE");
});

test("Blood CLI demo reports a held latch", () => {
  const result = spawnSync(engine, ["demo"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /DEMO OK/);
  assert.match(result.stdout, /ALARM_TRIGGERED/);
});

test("Blood watch CLI stays latched until ACK", () => {
  const result = spawnSync(engine, ["watch", "BTC", "BELOW", "100"], {
    input: "104\n99.2\n103.5\nACK\n",
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ALARM_TRIGGERED/);
  assert.match(result.stdout, /ack/);
});

test("webhook guard rejects private and non-https destinations", async () => {
  assert.equal(isPrivateIp("127.0.0.1"), true);
  assert.equal(isPrivateIp("10.0.0.8"), true);
  assert.equal(isPrivateIp("192.168.1.4"), true);
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.equal(isPrivateIp("198.18.128.19"), false);
  await assert.rejects(() => assertPublicWebhook("http://ntfy.sh/demo"), /https/);
  await assert.rejects(() => assertPublicWebhook("https://127.0.0.1/hook"), /public name/);
  await assert.rejects(() => assertPublicWebhook("https://localhost/hook"), /not allowed/);
  await assert.rejects(() => assertPublicWebhook("https://user:pass@ntfy.sh/demo"), /credentials/);
});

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

async function evalWasm(payload) {
  const input = new TextEncoder().encode(JSON.stringify(payload));
  let offset = 0;
  let stdout = "";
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
      if (fd !== 2) stdout += text;
      view.setUint32(nwritten, written, true);
      return 0;
    },
    proc_exit(code) {
      throw new Error(`exit ${code}`);
    },
  };
  const bytes = fs.readFileSync(path.join(root, "public", "flatline-engine.wasm"));
  const { instance } = await WebAssembly.instantiate(bytes, { wasi_snapshot_preview1: wasi });
  memory = instance.exports.memory;
  instance.exports.__wasm_call_ctors();
  try {
    instance.exports._start();
  } catch (error) {
    if (String(error.message) !== "exit 0") throw error;
  }
  return JSON.parse(stdout);
}

test("Blood wasm eval latches a below cross", async () => {
  const hit = await evalWasm({
    op: "eval",
    now_ms: 10,
    prices: [{ symbol: "BTC", price: 99 }],
    alerts: [{ id: "a1", symbol: "BTC", direction: "BELOW", trigger: 100 }],
  });
  assert.equal(hit.ok, true);
  assert.equal(hit.engine, "flatline-blood");
  assert.equal(hit.alerts[0].alarm, true);
});

test("live server serves the app, Hyperliquid prices, and Blood eval", async () => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["local-server.mjs"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server start timeout")), 8000);
      child.stdout.on("data", (chunk) => {
        if (String(chunk).includes("FLATLINE listening")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited ${code}`));
      });
    });

    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /FLATLINE/);
    assert.match(html, /pingLog/);
    assert.match(html, /spark/);
    assert.match(html, /data-basis="mark"/);
    assert.match(html, /id="basisAlt"/);

    const blocked = await fetch(`http://127.0.0.1:${port}/api/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://127.0.0.1/secret", payload: { title: "nope" } }),
    });
    assert.equal(blocked.status, 400);

    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((res) => res.json());
    assert.equal(health.ok, true);
    assert.equal(health.engine, "native");

    const market = await fetch(`http://127.0.0.1:${port}/api/market?source=hyperliquid`).then((res) => res.json());
    assert.equal(market.ok, true);
    assert.equal(market.default_basis, "mark");
    assert.ok(market.prices.BTC > 0);
    assert.ok(market.marks.BTC > 0);
    assert.equal(market.prices.BTC, market.marks.BTC);
    assert.ok(market.mids.BTC == null || market.mids.BTC > 0);
    assert.ok(market.symbols.includes("HYPE"));
    assert.ok(market.symbols.includes("BTC"));

    const binance = await fetch(`http://127.0.0.1:${port}/api/market?source=binance`).then((res) => res.json());
    assert.equal(binance.ok, true);
    if (binance.source === "binance") {
      assert.ok(binance.marks.BTC > 0);
      assert.ok(binance.lasts.BTC > 0);
      assert.equal(binance.prices.BTC, binance.marks.BTC);
    }

    const trigger = market.prices.BTC * 1.01;
    const evaluated = await fetch(`http://127.0.0.1:${port}/api/eval`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        op: "eval",
        now_ms: Date.now(),
        prices: [{ symbol: "BTC", price: market.prices.BTC }],
        alerts: [{ id: "live", symbol: "BTC", direction: "BELOW", trigger }],
      }),
    }).then((res) => res.json());
    assert.equal(evaluated.ok, true);
    assert.equal(evaluated.alerts[0].alarm, true);
  } finally {
    child.kill("SIGTERM");
  }
});
