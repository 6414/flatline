# FLATLINE

High-alert perpetual futures sleep alarm. Set a line, arm sleep mode, and if the live perp price crosses it the alarm latches and keeps blasting until you hold to silence.

The core alert engine is written in [Blood](https://blood-lang.org/): threshold crosses, latching after a bounce, snooze, danger scoring, and a terminal CLI. The web app is the nightstand surface.

## What it watches

- Hyperliquid perps via `POST https://api.hyperliquid.xyz/info` (`metaAndAssetCtxs`), which returns mark and mid in one call
- Binance Futures mark via `GET https://fapi.binance.com/fapi/v1/premiumIndex`, and last via `GET https://fapi.binance.com/fapi/v1/ticker/price`, with a public Binance futures mirror if that host is geo-blocked
- Default price basis is **mark**. The tape can switch to **mid** on Hyperliquid or **last** on Binance. If mid or last is missing, FLATLINE falls back to mark and notes `mid unavailable · using mark` (or the last-price equivalent)
- No API keys

Each line stores a symbol, `BELOW` or `ABOVE`, a trigger, optional entry, label, and liquidation note. The Blood engine reports live distance, a danger meter (`SAFE` → `APPROACHING` → `CRITICAL` → `TRIGGERED`), and `ALARM_TRIGGERED` until you acknowledge it.

The nightstand page follows the Blood site: matte obsidian ground, Anton wordmark, OpenMono labels, hairline section rules, and crimson stamps. Live prices use tabular figures and a short emerald or crimson tick flash. A dedicated price chart draws recent prints, a right-hand scale, and any armed trigger. A separate ECG telemetry strip shows sinus rhythm, an elevated warning rate, or a flatline when the alarm latches.

Price-change pings sit beside the latched sleep siren. You can enable browser notifications, send a test ping, ping on a ±1/2/5% or custom move, ping when price enters a warning zone, and ping when the alarm fires. An optional `https` webhook (ntfy, Discord, or JSON) can send the same ping to a phone. A live ping log keeps the latest notices in the browser.

## Run

Blood 0.0.22 is required to rebuild the engine. Prebuilt native and Wasm artifacts live in `engine/bin/`.

```sh
# optional rebuild
npm run build

npm start
```

The published page is static. Live prices come straight from Hyperliquid or Binance, and the same Blood engine runs in the browser as WebAssembly.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Arm sleep mode before you put the phone down: that click unlocks audio and requests a screen wake lock. The tab has to stay open. Armed lines are saved in the browser, so a refresh keeps them.

### Terminal

```sh
node cli.mjs demo
node cli.mjs watch BTC BELOW 48000
node cli.mjs watch BTC BELOW 48000 --basis mark
node cli.mjs watch BTC BELOW 48000 --source binance --basis last
# type ACK to silence

# raw Blood CLI
./engine/bin/flatline-engine demo
printf '104\n99\n103\nACK\n' | ./engine/bin/flatline-engine watch BTC BELOW 100
```

## Tests

```sh
npm test
```

That runs the Node checks, then `blood test` and `blood check` in `engine/`.

## Notes

This is a sleep aid for a tab you leave open, not a broker, not a guarantee, and not financial advice. Browser alarms can still be muted by the phone's silent switch. Blood is early pre-alpha.
