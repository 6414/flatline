# FLATLINE

High-alert perpetual futures sleep alarm. Set a line, arm sleep mode, and if the live perp price crosses it the alarm latches and keeps blasting until you hold to silence.

The core alert engine is written in [Blood](https://blood-lang.org/): threshold crosses, latching after a bounce, snooze, danger scoring, and a terminal CLI. The web app is the nightstand surface. Native and Wasm builds of the same engine live in `engine/bin/`.

## Features

- **Live WebSocket feed.** Hyperliquid marks and mids stream from `wss://api.hyperliquid.xyz/ws` (`activeAssetCtx`). Binance Futures marks stream from `!markPrice@arr@1s`; last uses `!miniTicker@arr`. REST reconciles the stream. Default basis is **mark**; the tape can switch to **mid** on Hyperliquid or **last** on Binance. Missing mid/last falls back to mark. Fetches use `cache: "no-store"` and a 5s abort. An older print cannot overwrite a newer one. The live badge reads `live · ws` or `live · rest` and marks `stale` after 5 seconds. No API keys.
- **Blood core engine.** Each line stores a symbol, `BELOW` or `ABOVE`, a trigger, optional entry, label, and liquidation note. The engine reports live distance, danger score, and `ALARM_TRIGGERED` until you acknowledge it.
- **Chart and 60fps ECG.** A dedicated price chart draws recent prints, a right-hand scale, and any armed trigger. A separate ECG telemetry strip runs at 60fps and shows sinus rhythm, an elevated warning rate, or a flatline when the alarm latches.
- **Read-only Hyperliquid wallet sync.** Paste a public `0x` address. FLATLINE reads positions only. No private keys.
- **Two-stage alarms.** An optional warning buffer (default 2%) moves each line through `SAFE` → `WARNING` → `BREACHED`.
- **Trailing lines.** A BELOW trigger ratchets up with new highs. An ABOVE trigger ratchets down with new lows. The line never loosens.
- **Wake Lock and feed-lost alarm.** A screen wake lock is requested while any line is armed. If live prices stop, the feed-lost alarm fires.
- **Escalating siren and hold-to-disarm.** Volume ramps while the alarm is latched. Silence requires a 2-second hold so a sleepy tap cannot kill it.
- **Mobile and off-screen alerts.** Telegram, ntfy urgent, Pushover emergency (priority 2, DND override), and an `https` webhook (Discord, Slack, or JSON). Channel secrets stay in the browser and are posted only to the local notify proxy.
- **Funding and 1-minute wick pings.** Optional notices when hourly funding spikes or flips against the armed side, or when price wicks inside one minute.
- **Overnight incident log and watchlist presets.** Morning review with JSON/CSV export, plus saved watchlists.
- **24/7 server watcher and PWA.** A local or desktop server keeps evaluating armed lines after the phone locks or every tab closes. The browser stores a random watch key and syncs lines, trailing/warning settings, funding/wick rules, and alert channels to `PUT /api/watcher/state`. Copy / Restore Watch Key pairs the same watch on phone and desktop without accounts. FLATLINE can be installed as a home-screen PWA. The published static page stays browser-only unless a FLATLINE server is reachable.
- **Desktop tray app.** `desktop/` is an Electron menu-bar / system-tray app for macOS, Windows, and Linux. Closing the window hides it to the tray. While lines are armed, the app asks the OS not to suspend, so the display can turn off without dropping the watch. `.github/workflows/release-desktop.yml` builds `.dmg`, `.exe`, and `.AppImage` installers on `v*` tags. Downloads: [https://github.com/6414/flatline/releases](https://github.com/6414/flatline/releases).

Price-change pings sit beside the latched sleep siren: browser notifications, a test ping, ±1/2/5% or custom moves, warning-zone entry, and alarm fire. Overnight tools stay in folded drawers so the chart, ECG, and armed lines remain in front.

The nightstand page follows the Blood site: matte obsidian ground, Anton wordmark, OpenMono labels, hairline section rules, and crimson stamps.

## Run

Blood 0.0.22 is required to rebuild the engine. Prebuilt native and Wasm artifacts live in `engine/bin/`.

```sh
# optional rebuild
npm run build

npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Arm sleep mode before you put the phone down: that click unlocks audio. Armed lines, alert channels, presets, and the incident log are saved in the browser, so a refresh keeps them.

The local server exposes `POST /api/hyperliquid/positions`, `POST /api/notify`, and `/api/watcher/status`, `/api/watcher/state`, and `/api/watcher/disarm`. Watcher state is stored in `data/watcher-state.json` (gitignored). The published static page falls back to Hyperliquid for wallet reads and to the browser for ntfy.

Desktop builds live in `desktop/`. See `desktop/README.md` for `npm start` and the macOS, Windows, and Linux installer scripts.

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

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 6414.

## Notes

This is a sleep aid, not a broker, not a guarantee, and not financial advice. Browser alarms can still be muted by the phone's silent switch. Blood is early pre-alpha.
