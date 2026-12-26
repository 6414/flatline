import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { coinFromBinance, binanceSymbol, assertPublicWebhook, isPrivateIp } from "../local-server.mjs";
import {
  defaultTrigger,
  effectiveTrigger,
  formatNotify,
  fundingAgainstSide,
  fundingView,
  normalizeAddress,
  parseClearinghouseState,
  ratchetExtreme,
  trailLine,
  wickMove,
} from "../safety.mjs";
import {
  acceptFresher,
  applyQuotePatch,
  mergeQuotes,
  normalizeBasis,
  parseBinanceLast,
  parseBinanceMarks,
  parseBinanceMarkPriceArr,
  parseBinanceMiniTickerArr,
  parseHyperliquidActiveAssetCtx,
  parseHyperliquidCtxs,
  pricesFromQuotes,
  selectQuote,
} from "../market.mjs";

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

test("Hyperliquid metaAndAssetCtxs parsing keeps mark and nullable mid", () => {
  const quotes = parseHyperliquidCtxs([
    { universe: [{ name: "BTC" }, { name: "MATIC" }, { name: "ETH" }, { name: "BAD" }] },
    [
      { markPx: "50068.0", midPx: "50064.5", funding: "0.0001" },
      { markPx: "0.42", midPx: null },
      { markPx: "1800.5", midPx: "NaN" },
      { markPx: "nope", midPx: null },
    ],
  ]);
  assert.equal(quotes.BTC.mark, 50068);
  assert.equal(quotes.BTC.mid, 50064.5);
  assert.equal(quotes.BTC.fundingRate, 0.0001);
  assert.equal(quotes.BTC.fundingHourly, 0.0001);
  assert.equal(quotes.BTC.funding8h, 0.0008);
  assert.equal(quotes.MATIC.mark, 0.42);
  assert.equal(quotes.MATIC.mid, null);
  assert.equal(quotes.ETH.mid, null);
  assert.equal(quotes.BAD, undefined);
  assert.throws(() => parseHyperliquidCtxs({}), /metaAndAssetCtxs/);
});

test("midPx null falls back to mark without dropping the coin", () => {
  const quote = { mark: 0.42, mid: null, last: null };
  const picked = selectQuote(quote, "mid", "hyperliquid");
  assert.equal(picked.price, 0.42);
  assert.equal(picked.basis, "mark");
  assert.equal(picked.fallback, true);
  assert.equal(picked.note, "mid unavailable · using mark");
  const selected = pricesFromQuotes({ MATIC: quote, BTC: { mark: 100, mid: 101, last: null } }, "mid", "hyperliquid");
  assert.equal(selected.prices.MATIC, 0.42);
  assert.equal(selected.prices.BTC, 101);
  assert.equal(selected.notes.MATIC, "mid unavailable · using mark");
  assert.equal(Number.isFinite(selected.prices.MATIC), true);
});

test("Binance premiumIndex mark parsing and last-price merge", () => {
  const marks = parseBinanceMarks([
    { symbol: "BTCUSDT", markPrice: "50059.40", lastFundingRate: "0.0008" },
    { symbol: "1000PEPEUSDT", markPrice: "0.0123" },
    { symbol: "ETHUSDT", markPrice: "nope" },
  ]);
  const lasts = parseBinanceLast([
    { symbol: "BTCUSDT", price: "50061.10" },
    { symbol: "1000PEPEUSDT", price: "0.0124" },
  ]);
  const quotes = mergeQuotes(marks, lasts);
  assert.equal(quotes.BTC.mark, 50059.4);
  assert.equal(quotes.BTC.last, 50061.1);
  assert.equal(quotes.BTC.fundingRate, 0.0008);
  assert.equal(quotes.BTC.funding8h, 0.0008);
  assert.equal(quotes.BTC.fundingHourly, 0.0001);
  assert.equal(quotes.kPEPE.mark, 0.0123);
  assert.equal(quotes.ETH, undefined);
});

test("browser feed uses metaAndAssetCtxs and Binance mark", () => {
  const src = fs.readFileSync(path.join(root, "public", "engine.js"), "utf8");
  assert.match(src, /metaAndAssetCtxs/);
  assert.match(src, /premiumIndex/);
  assert.match(src, /mid unavailable · using mark/);
  assert.doesNotMatch(src, /allMids/);
});

test("Hyperliquid activeAssetCtx WS parsing keeps mark and nullable mid", () => {
  const live = parseHyperliquidActiveAssetCtx({
    channel: "activeAssetCtx",
    data: { coin: "BTC", ctx: { markPx: "50546.0", midPx: "50544.5", funding: "0.00012" } },
  });
  assert.equal(live.symbol, "BTC");
  assert.equal(live.quote.mark, 50546);
  assert.equal(live.quote.mid, 50544.5);
  assert.equal(live.quote.fundingRate, 0.00012);
  const missingMid = parseHyperliquidActiveAssetCtx({
    channel: "activeAssetCtx",
    data: { coin: "MATIC", ctx: { markPx: "0.42", midPx: null } },
  });
  assert.equal(missingMid.quote.mark, 0.42);
  assert.equal(missingMid.quote.mid, null);
  const picked = selectQuote(missingMid.quote, "mid", "hyperliquid");
  assert.equal(picked.price, 0.42);
  assert.equal(picked.note, "mid unavailable · using mark");
  assert.equal(parseHyperliquidActiveAssetCtx({ channel: "pong" }), null);
  assert.equal(parseHyperliquidActiveAssetCtx({ channel: "subscriptionResponse", data: {} }), null);
});

test("Binance markPrice@arr@1s WS array parsing maps USDT perps", () => {
  const quotes = parseBinanceMarkPriceArr([
    { e: "markPriceUpdate", s: "BTCUSDT", p: "50519.82", r: "0.0008", st: 1 },
    { e: "markPriceUpdate", s: "1000PEPEUSDT", p: "0.0123", st: 1 },
    { e: "markPriceUpdate", s: "ETHUSD_PERP", p: "1800", st: 2 },
    { e: "markPriceUpdate", s: "ETHUSDT", p: "nope", st: 1 },
  ]);
  assert.equal(quotes.BTC.mark, 50519.82);
  assert.equal(quotes.BTC.fundingRate, 0.0008);
  assert.equal(quotes.BTC.fundingHourly, 0.0001);
  assert.equal(quotes.kPEPE.mark, 0.0123);
  assert.equal(quotes.ETH, undefined);
  const wrapped = parseBinanceMarkPriceArr({
    stream: "!markPrice@arr@1s",
    data: [{ s: "SOLUSDT", p: "140.5", st: 1 }],
  });
  assert.equal(wrapped.SOL.mark, 140.5);
  const lasts = parseBinanceMiniTickerArr([{ e: "24hrMiniTicker", s: "BTCUSDT", c: "50521.10", st: 1 }]);
  assert.equal(lasts.BTC.last, 50521.1);
});

test("older timestamp or sequence cannot overwrite a newer quote", () => {
  assert.equal(acceptFresher({ at: 200, seq: 4 }, { at: 150, seq: 5 }), false);
  assert.equal(acceptFresher({ at: 200, seq: 4 }, { at: 250, seq: 3 }), false);
  assert.equal(acceptFresher({ at: 200, seq: 4 }, { at: 200, seq: 4 }), true);
  assert.equal(acceptFresher({ at: 200, seq: 4 }, { at: 250, seq: 5 }), true);
  const kept = applyQuotePatch({ mark: 100, mid: 101, last: null, fundingRate: 0.0001, fundingHourly: 0.0001 }, { mark: 102 });
  assert.equal(kept.mark, 102);
  assert.equal(kept.mid, 101);
  assert.equal(kept.fundingRate, 0.0001);
  const cleared = applyQuotePatch({ mark: 0.42, mid: 0.43, last: null }, { mark: 0.42, mid: null, last: null });
  assert.equal(cleared.mid, null);
});

test("browser market fetches disable cache and abort stalled requests", () => {
  const engine = fs.readFileSync(path.join(root, "public", "engine.js"), "utf8");
  const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  const stream = fs.readFileSync(path.join(root, "public", "stream.js"), "utf8");
  assert.match(engine, /cache:\s*"no-store"/);
  assert.match(engine, /AbortController/);
  assert.match(engine, /5000/);
  assert.match(engine, /activeAssetCtx/);
  assert.match(app, /\/api\/market\?source=\$\{state\.source\}`, \{ cache: "no-store"/);
  assert.match(app, /visibilityState/);
  assert.match(app, /"online"/);
  assert.match(app, /REST_FALLBACK_MS = 1500/);
  assert.match(app, /REST_RECONCILE_MS = 5000/);
  assert.match(stream, /wss:\/\/api\.hyperliquid\.xyz\/ws/);
  assert.match(stream, /!markPrice@arr@1s/);
  assert.match(stream, /15000/);
});

test("basis switching selects mark vs mid or last", () => {
  const hl = { mark: 100, mid: 101, last: null };
  assert.equal(normalizeBasis(undefined, "hyperliquid"), "mark");
  assert.equal(selectQuote(hl, "mark", "hyperliquid").price, 100);
  assert.equal(selectQuote(hl, "mid", "hyperliquid").price, 101);
  assert.equal(selectQuote(hl, "mid", "hyperliquid").basis, "mid");
  const bn = { mark: 100, mid: null, last: 99.5 };
  assert.equal(normalizeBasis("mid", "binance"), "last");
  assert.equal(selectQuote(bn, "mark", "binance").price, 100);
  assert.equal(selectQuote(bn, "last", "binance").price, 99.5);
  assert.equal(selectQuote({ mark: 100, mid: null, last: null }, "last", "binance").note, "last unavailable · using mark");
});

test("binance symbols map onto Hyperliquid-style coins", () => {
  assert.equal(coinFromBinance("BTCUSDT"), "BTC");
  assert.equal(coinFromBinance("1000PEPEUSDT"), "kPEPE");
  assert.equal(binanceSymbol("BTC"), "BTCUSDT");
  assert.equal(binanceSymbol("kPEPE"), "1000PEPEUSDT");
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
    assert.match(html, /id="ecg"/);
    assert.match(html, /ecgRead/);
    assert.match(html, /basisTabs/);
    assert.match(html, /data-basis="mark"/);
    assert.match(html, /stream\.js/);
    assert.match(html, /walletDrawer/);
    assert.match(html, /channelDrawer/);
    assert.match(html, /incidentLog/);
    assert.match(html, /safety\.js/);
    assert.match(html, /overnight\.js/);
    assert.match(html, /manifest.webmanifest/);
    assert.match(html, /watch247Drawer/);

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
    assert.equal(market.basis, "mark");
    assert.ok(market.prices.BTC > 0);
    assert.ok(market.quotes.BTC.mark > 0);
    assert.ok(market.quotes.BTC.mid == null || market.quotes.BTC.mid > 0);
    assert.equal(typeof market.quotes.BTC.fundingRate, "number");
    assert.equal(typeof market.quotes.BTC.fundingHourly, "number");
    assert.equal(typeof market.quotes.BTC.fundingAnnual, "number");
    assert.equal(market.prices.BTC, market.quotes.BTC.mark);
    assert.ok(market.symbols.includes("HYPE"));

    const binance = await fetch(`http://127.0.0.1:${port}/api/market?source=binance`).then((res) => res.json());
    assert.equal(binance.ok, true);
    assert.ok(binance.quotes.BTC.mark > 0);
    assert.ok(binance.quotes.BTC.last == null || binance.quotes.BTC.last > 0);
    assert.equal(binance.prices.BTC, binance.quotes.BTC.mark);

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

    const badWallet = await fetch(`http://127.0.0.1:${port}/api/hyperliquid/positions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: "not-an-address" }),
    });
    assert.equal(badWallet.status, 400);

    const positions = await fetch(`http://127.0.0.1:${port}/api/hyperliquid/positions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: "0x0000000000000000000000000000000000000000" }),
    }).then((res) => res.json());
    assert.equal(positions.ok, true);
    assert.equal(Array.isArray(positions.positions), true);

    const badNotify = await fetch(`http://127.0.0.1:${port}/api/notify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ channel: "telegram", config: { botToken: "nope", chatId: "1" }, payload: { title: "x" } }),
    });
    assert.equal(badNotify.status, 400);
  } finally {
    child.kill("SIGTERM");
  }
});

test("clearinghouseState parser normalizes long and short perps", () => {
  assert.equal(normalizeAddress("0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD"), "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
  assert.equal(normalizeAddress("0x123"), null);
  const positions = parseClearinghouseState({
    assetPositions: [
      { position: { coin: "BTC", szi: "0.5", entryPx: "100", liquidationPx: "80", leverage: { value: 8 }, unrealizedPnl: "1.2", marginUsed: "10" } },
      { position: { coin: "ETH", szi: "-2", entryPx: "2000", liquidationPx: "2400", leverage: { value: 5 }, unrealizedPnl: "-3", marginUsed: "20" } },
      { position: { coin: "SOL", szi: "0", entryPx: "100", liquidationPx: "80" } },
    ],
  });
  assert.equal(positions.length, 2);
  assert.equal(positions[0].side, "long");
  assert.equal(positions[0].size, 0.5);
  assert.equal(positions[1].side, "short");
  assert.equal(positions[1].liquidationPx, 2400);
  const longTrigger = defaultTrigger(positions[0], 2);
  assert.ok(longTrigger > 80 && longTrigger < 82);
  const shortTrigger = defaultTrigger(positions[1], 2);
  assert.ok(shortTrigger > 2350 && shortTrigger < 2353);
});

test("trailing ratchet never loosens and warning math stays consistent", () => {
  assert.equal(ratchetExtreme("BELOW", 100, 110), 110);
  assert.equal(ratchetExtreme("BELOW", 110, 105), 110);
  assert.equal(ratchetExtreme("ABOVE", 100, 90), 90);
  assert.equal(trailLine("BELOW", 110, 2, 0), 107.8);
  assert.equal(effectiveTrigger("BELOW", 100, true, 110, 2, 0), 107.8);
  assert.equal(effectiveTrigger("BELOW", 100, true, 101, 2, 0), 100);
  assert.equal(effectiveTrigger("ABOVE", 100, true, 90, 2, 0), 91.8);
  const warn = evalEngine({
    op: "eval",
    now_ms: 30,
    prices: [{ symbol: "BTC", price: 101 }],
    alerts: [{ id: "w1", symbol: "BTC", direction: "BELOW", trigger: 100, warn_on: true, warn_pct: 2 }],
  });
  assert.equal(warn.alerts[0].warning, true);
  assert.equal(warn.alerts[0].tier, "WARNING");
  assert.equal(warn.alerts[0].alarm, false);
  const trail = evalEngine({
    op: "eval",
    now_ms: 31,
    prices: [{ symbol: "BTC", price: 120 }],
    alerts: [{ id: "t1", symbol: "BTC", direction: "BELOW", trigger: 100, trailing: true, trail_pct: 2, peak_price: 100 }],
  });
  assert.equal(trail.alerts[0].peak_price, 120);
  assert.ok(trail.alerts[0].effective_trigger > 117.5 && trail.alerts[0].effective_trigger < 117.7);
});

test("funding and wick detectors flag spikes, flips, and 1m ranges", () => {
  const hl = fundingView(0.0001, "hyperliquid");
  assert.equal(hl.fundingHourly, 0.0001);
  assert.equal(hl.fundingAnnual, 0.0001 * 24 * 365);
  const bn = fundingView(0.0008, "binance");
  assert.equal(bn.funding8h, 0.0008);
  assert.equal(bn.fundingHourly, 0.0001);
  assert.equal(fundingAgainstSide(0.0002, "BELOW"), true);
  assert.equal(fundingAgainstSide(-0.0002, "ABOVE"), true);
  assert.equal(fundingAgainstSide(0.0002, "ABOVE"), false);
  const now = 1_000_000;
  const wick = wickMove([
    { at: now - 50_000, price: 100 },
    { at: now - 10_000, price: 103 },
    { at: now, price: 101 },
  ], now, 60_000);
  assert.ok(wick.rangePct > 2.9 && wick.rangePct < 3.1);
});

test("notification payloads format telegram, ntfy, pushover, and webhook", () => {
  const telegram = formatNotify("telegram", { botToken: "123456:ABC_def", chatId: "99" }, { title: "FLATLINE", body: "breach", kind: "alarm" });
  assert.equal(telegram.url, "https://api.telegram.org/bot123456:ABC_def/sendMessage");
  assert.match(telegram.body, /"chat_id":"99"/);
  const ntfy = formatNotify("ntfy", { topicUrl: "https://ntfy.sh/flatline-test" }, { title: "warn", body: "near", kind: "warning" });
  assert.equal(ntfy.headers.priority, "4");
  const ntfyHard = formatNotify("ntfy", { topicUrl: "https://ntfy.sh/flatline-test" }, { title: "lost", body: "feed", kind: "disconnect" });
  assert.equal(ntfyHard.headers.priority, "5");
  const pushover = formatNotify("pushover", { appToken: "app", userKey: "user" }, { title: "breach", body: "line", kind: "alarm" });
  assert.match(pushover.body, /priority=2/);
  assert.match(pushover.body, /retry=30/);
  assert.match(pushover.body, /expire=600/);
  const hook = formatNotify("webhook", { url: "https://example.com/hook" }, { title: "ping", body: "move", kind: "move", symbol: "BTC", price: 1 });
  assert.equal(hook.webhook, true);
  assert.match(hook.body, /"symbol":"BTC"/);
});
