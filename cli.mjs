#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const engine = path.join(root, "engine", "bin", "flatline-engine");

function usage() {
  console.log(`FLATLINE terminal watch

  node cli.mjs demo
  node cli.mjs watch BTC BELOW 48000 [--source hyperliquid|binance]
  node cli.mjs eval < payload.json

The Blood engine owns trigger logic, latching, and severity.
Prices come from the same free public feeds as the web app.
Type ACK and press enter to silence a latched alarm.
`);
}

function runEngine(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(engine, args, { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      process.stdout.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function fetchPrice(source, symbol) {
  if (source === "binance") {
    const urls = [
      "https://fapi.binance.com/fapi/v1/ticker/price",
      "https://www.binance.com/fapi/v1/ticker/price",
    ];
    const pair = symbol.startsWith("k") ? `1000${symbol.slice(1)}USDT` : `${symbol}USDT`;
    for (const url of urls) {
      const res = await fetch(url);
      if (!res.ok) continue;
      const rows = await res.json();
      if (!Array.isArray(rows)) continue;
      const hit = rows.find((row) => row.symbol === pair);
      if (hit) return Number(hit.price);
    }
    throw new Error("Binance price unavailable");
  }
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
  });
  if (!res.ok) throw new Error("Hyperliquid price unavailable");
  const mids = await res.json();
  const price = Number(mids[symbol]);
  if (!Number.isFinite(price)) throw new Error(`no Hyperliquid mid for ${symbol}`);
  return price;
}

async function evalOnce(alert, price) {
  const payload = {
    op: alert._op || "eval",
    now_ms: Date.now(),
    snooze_ms: 300000,
    ack_ids: alert._op ? [alert.id] : [],
    prices: [{ symbol: alert.symbol, price }],
    alerts: [alert],
  };
  const child = spawn(engine, ["eval"], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stdin.end(JSON.stringify(payload));
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0) throw new Error("engine failed");
  return JSON.parse(out);
}

async function watch(symbol, direction, trigger, source) {
  const alert = {
    id: "cli",
    symbol,
    direction,
    trigger: Number(trigger),
    latched: false,
    silenced: false,
    snooze_until_ms: 0,
    triggered_at_ms: 0,
  };
  console.log(`FLATLINE watch  ${symbol} ${direction} ${trigger}  source=${source}`);
  console.log("Leave this terminal open. Type ACK to silence a latched alarm.\n");

  let pendingAck = false;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    if (String(chunk).trim().toUpperCase() === "ACK") pendingAck = true;
  });

  for (;;) {
    try {
      const price = await fetchPrice(source, symbol);
      if (pendingAck) {
        alert._op = "ack";
        pendingAck = false;
      } else {
        delete alert._op;
      }
      const out = await evalOnce(alert, price);
      const row = out.alerts[0];
      alert.latched = row.latched;
      alert.silenced = row.silenced;
      alert.snooze_until_ms = row.snooze_until_ms;
      alert.triggered_at_ms = row.triggered_at_ms;
      const stamp = new Date().toISOString().slice(11, 19);
      const line = `${stamp}  ${symbol} ${price}  ${row.direction} ${row.trigger}  room ${row.distance_pct.toFixed(2)}%  ${row.severity}  ${row.state}`;
      if (row.alarm) {
        process.stdout.write(`\x1b[41m\x1b[97m ${line}  ALARM \x1b[0m\x07\n`);
      } else {
        console.log(line);
      }
    } catch (error) {
      console.error(`feed error: ${error.message}`);
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
}

const args = process.argv.slice(2);
if (args[0] === "demo") {
  const result = await runEngine(["demo"]);
  process.exit(result.code ?? 1);
} else if (args[0] === "eval") {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const result = await runEngine(["eval"], Buffer.concat(chunks).toString("utf8"));
  process.exit(result.code ?? 1);
} else if (args[0] === "watch" && args.length >= 4) {
  const sourceFlag = args.indexOf("--source");
  const source = sourceFlag >= 0 ? args[sourceFlag + 1] : "hyperliquid";
  await watch(args[1], args[2].toUpperCase(), args[3], source === "binance" ? "binance" : "hyperliquid");
} else {
  usage();
}
