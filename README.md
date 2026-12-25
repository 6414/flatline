# FLATLINE

High-alert sleep alarm for perpetual futures trades, built in [Blood](https://blood-lang.org/). Set a line, arm sleep mode, and if the live perp price crosses it the alarm latches and keeps sounding until you hold to silence.

## Features

- Blood core engine for BELOW and ABOVE triggers, latch-after-bounce, snooze, danger scoring, and a terminal CLI
- Live Hyperliquid and Binance Futures prices with no API keys
- Mark price is the default trigger basis, with a Mark / Mid (Hyperliquid) or Mark / Last (Binance) toggle
- ARM SLEEP MODE, which unlocks audio and requests a Screen Wake Lock
- Latched looping Web Audio sirens: Red Alert Klaxon, Air-Raid Siren, High-Pitch Pulse, and Emergency Buzzer
- 2-second hold-to-silence, so a short tap does not kill the alarm
- Price-change pings, browser notifications, a subtle chime, and optional ntfy, Discord, or JSON webhooks
- CLI mode for demo, eval, and watch

The nightstand page follows the Blood site. Live prices use tabular figures and a short tick flash. A sparkline draws recent prints, the armed trigger, and proximity to the line.

## Price basis

Alarms, the live tape, the sparkline, and % move pings default to **mark price**.

- Hyperliquid: one `POST https://api.hyperliquid.xyz/info` with `{"type":"metaAndAssetCtxs"}`. `meta.universe[i].name` lines up with `assetCtxs[i]`, which carries `markPx` and `midPx`.
- Binance Futures: mark from `GET https://fapi.binance.com/fapi/v1/premiumIndex` (`markPrice`). Last price comes from `GET https://fapi.binance.com/fapi/v1/ticker/price` when Last is selected.

The tape toggle persists in the browser and defaults to Mark. Switching basis clears sparkline history so the chart does not jump across feeds. If Hyperliquid returns `midPx: null` on a thin book, FLATLINE keeps the coin, falls back to mark, and shows `mid unavailable · using mark`.

## Blood

FLATLINE pins Blood 0.0.22. Prebuilt native and WebAssembly engines are included, so the server and CLI can run without rebuilding. Install Blood to rebuild the engine or run the full test suite.

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh
sh install.sh
export PATH="$HOME/.blood/bin:$PATH"
blood --version
```

## Quickstart

```sh
npm test
npm start
```

`npm test` runs the Node checks, then `blood test` and `blood check` in `engine/`.

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Arm sleep mode before you put the phone down. The tab has to stay open. Armed lines are saved in the browser.

Optional rebuild:

```sh
npm run build
```

### CLI

```sh
node cli.mjs demo
node cli.mjs watch BTC BELOW 48000
node cli.mjs watch BTC BELOW 48000 --source hyperliquid --basis mark
node cli.mjs watch BTC BELOW 48000 --source binance --basis last
# type ACK to silence

./engine/bin/flatline-engine demo
printf '104\n99\n103\nACK\n' | ./engine/bin/flatline-engine watch BTC BELOW 100
```

## Notes

This is a sleep aid for a tab you leave open, not a broker, not a guarantee, and not financial advice. Browser alarms can still be muted by the phone's silent switch. Blood is early pre-alpha.

## License

MIT. See [LICENSE](LICENSE).
