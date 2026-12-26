import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateAlert } from "../server/eval.mjs";
import { createWatcher, maskChannels, newWatchKey, validWatchKey } from "../server/watcher.mjs";
import { readJson } from "../server/store.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempState() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flatline-watch-")), "watcher-state.json");
}

function snapshot(price, extra = {}) {
  return {
    source: "hyperliquid",
    quotes: { BTC: { mark: price, fundingHourly: extra.fundingHourly ?? 0.00001 } },
    prices: { BTC: price },
    fetched_at: extra.fetched_at ?? Date.now(),
  };
}

test("watch keys are random, valid, and isolated", () => {
  const a = newWatchKey();
  const b = newWatchKey();
  assert.equal(validWatchKey(a), true);
  assert.notEqual(a, b);
  assert.equal(validWatchKey("nope"), false);
});

test("JS watcher eval matches warning, breach, and trailing ratchet", () => {
  const warn = evaluateAlert(
    { id: "w1", symbol: "BTC", direction: "BELOW", trigger: 100, warn_on: true, warn_pct: 2 },
    [{ symbol: "BTC", price: 101 }],
    10,
  );
  assert.equal(warn.warning, true);
  assert.equal(warn.tier, "WARNING");
  assert.equal(warn.alarm, false);

  const hit = evaluateAlert(
    { id: "w1", symbol: "BTC", direction: "BELOW", trigger: 100, warn_on: true, warn_pct: 2 },
    [{ symbol: "BTC", price: 99 }],
    11,
  );
  assert.equal(hit.alarm, true);
  assert.equal(hit.tier, "BREACHED");

  const trail = evaluateAlert(
    { id: "t1", symbol: "BTC", direction: "BELOW", trigger: 100, trailing: true, trail_pct: 2, peak_price: 100 },
    [{ symbol: "BTC", price: 120 }],
    12,
  );
  assert.equal(trail.peak_price, 120);
  assert.ok(trail.effective_trigger > 117.5 && trail.effective_trigger < 117.7);
});

test("watcher persists state, masks tokens, and isolates watch keys", async () => {
  const statePath = tempState();
  const sent = [];
  let price = 104;
  const watcher = createWatcher({
    statePath,
    getSnapshot: () => snapshot(price),
    dispatch: async (channel, config) => {
      sent.push({ channel, config });
      return { ok: true };
    },
  });
  const keyA = newWatchKey();
  const keyB = newWatchKey();
  watcher.sync(keyA, {
    enabled: true,
    alerts: [{ id: "a1", symbol: "BTC", direction: "BELOW", trigger: 100, warn_on: true, warn_pct: 2, trailing: false, trail_pct: 2, peak_price: 104 }],
    channels: {
      telegram: { botToken: "123456:SECRETTOKEN", chatId: "42" },
      ntfy: { topicUrl: "https://ntfy.sh/flatline-a", token: "ntfy-secret" },
      pushover: { appToken: "app-secret", userKey: "user-secret" },
      webhook: "https://example.com/hook-a",
    },
  });
  watcher.sync(keyB, {
    enabled: true,
    alerts: [{ id: "b1", symbol: "ETH", direction: "ABOVE", trigger: 10 }],
    channels: { telegram: { botToken: "999999:OTHERTOKEN", chatId: "7" } },
  });

  const readA = watcher.read(keyA);
  assert.equal(readA.alerts[0].id, "a1");
  assert.equal(readA.channels.telegram.botToken, "********");
  assert.equal(readA.channels.telegram.botTokenSet, true);
  assert.equal(readA.channels.pushover.appToken, "********");
  assert.equal(JSON.stringify(readA).includes("SECRETTOKEN"), false);
  assert.equal(watcher.read(keyB).alerts[0].symbol, "ETH");
  assert.equal(watcher.read(keyB).channels.telegram.chatId, "7");
  assert.equal(watcher.read(keyA).alerts.some((row) => row.symbol === "ETH"), false);

  watcher.sync(keyA, {
    enabled: true,
    alerts: readA.alerts,
    channels: maskChannels(watcher.store().watches[keyA].channels),
  });
  assert.equal(watcher.store().watches[keyA].channels.telegram.botToken, "123456:SECRETTOKEN");

  price = 101;
  await watcher.tickOnce();
  assert.equal(watcher.read(keyA).views.a1.tier, "WARNING");
  assert.equal(sent.some((row) => row.channel === "telegram"), true);

  watcher.sync(keyA, {
    enabled: true,
    alerts: [{ ...watcher.read(keyA).alerts[0], trailing: true, trail_pct: 2, peak_price: 104 }],
    channels: maskChannels(watcher.store().watches[keyA].channels),
  });
  price = 120;
  await watcher.tickOnce();
  const trailed = watcher.read(keyA).alerts[0];
  assert.equal(trailed.peak_price, 120);
  const saved = readJson(statePath, {});
  assert.equal(saved.watches[keyA].alerts[0].peak_price, 120);
  assert.equal(saved.watches[keyB].channels.telegram.botToken, "999999:OTHERTOKEN");

  const before = sent.length;
  price = 99;
  await watcher.tickOnce();
  await watcher.tickOnce();
  const breaches = sent.slice(before).filter((row) => row.channel === "telegram");
  assert.equal(breaches.length, 1);

  watcher.disarm(keyA, { id: "a1" });
  assert.equal(watcher.read(keyA).alerts.length, 0);
  watcher.disarm(keyB, { all: true });
  assert.equal(watcher.read(keyB).alerts.length, 0);
  assert.equal(watcher.read(keyB).enabled, false);
});

test("desktop main process and preload stay syntactically valid", () => {
  for (const file of ["desktop/main.cjs", "desktop/preload.cjs"]) {
    const result = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const main = fs.readFileSync(path.join(root, "desktop", "main.cjs"), "utf8");
  assert.match(main, /prevent-app-suspension/);
  assert.match(main, /backgroundThrottling:\s*false/);
  assert.match(main, /autoplay-policy/);
  assert.match(main, /close-to-tray|mainWindow.hide/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "desktop", "package.json"), "utf8"));
  assert.equal(pkg.build.appId, "cc.flatline.alarm");
  assert.equal(pkg.author, "6414");
});

test("live server serves PWA assets and watcher endpoints", async () => {
  const port = 19000 + Math.floor(Math.random() * 1000);
  const statePath = tempState();
  const child = spawn(process.execPath, ["local-server.mjs"], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", FLATLINE_WATCHER_STATE: statePath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server start timeout")), 10000);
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

    const manifest = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`);
    assert.equal(manifest.status, 200);
    assert.match(manifest.headers.get("content-type") || "", /manifest|json/);
    const sw = await fetch(`http://127.0.0.1:${port}/sw.js`);
    assert.equal(sw.status, 200);
    const icon = await fetch(`http://127.0.0.1:${port}/icons/icon-192.png`);
    assert.equal(icon.status, 200);
    const home = await fetch(`http://127.0.0.1:${port}/`).then((res) => res.text());
    assert.match(home, /manifest.webmanifest/);
    assert.match(home, /watch247Drawer/);
    assert.match(home, /watchStatus/);

    const status = await fetch(`http://127.0.0.1:${port}/api/watcher/status`).then((res) => res.json());
    assert.equal(status.ok, true);
    assert.equal(typeof status.activeLines, "number");
    assert.equal(typeof status.uptimeMs, "number");

    const denied = await fetch(`http://127.0.0.1:${port}/api/watcher/state`);
    assert.equal(denied.status, 401);

    const key = newWatchKey();
    const other = newWatchKey();
    const saved = await fetch(`http://127.0.0.1:${port}/api/watcher/state`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-flatline-watch-key": key },
      body: JSON.stringify({
        enabled: true,
        alerts: [{ id: "live1", symbol: "BTC", direction: "BELOW", trigger: 1, warn_on: true, warn_pct: 2 }],
        channels: { telegram: { botToken: "123456:LIVETOKEN", chatId: "1" } },
      }),
    }).then((res) => res.json());
    assert.equal(saved.ok, true);
    assert.equal(saved.channels.telegram.botToken, "********");
    assert.equal(JSON.stringify(saved).includes("LIVETOKEN"), false);

    const isolated = await fetch(`http://127.0.0.1:${port}/api/watcher/state`, {
      headers: { "x-flatline-watch-key": other },
    }).then((res) => res.json());
    assert.equal((isolated.alerts || []).length, 0);

    const disarmed = await fetch(`http://127.0.0.1:${port}/api/watcher/disarm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-flatline-watch-key": key },
      body: JSON.stringify({ all: true }),
    }).then((res) => res.json());
    assert.equal(disarmed.alerts.length, 0);
  } finally {
    child.kill("SIGTERM");
  }
});
