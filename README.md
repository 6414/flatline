# FLATLINE

High-alert sleep alarm for perpetual futures trades, built in [Blood](https://blood-lang.org/). Set a line, arm sleep mode, and if the live perp price crosses it the alarm latches and keeps sounding until you hold to silence.

## Features

- Blood core engine for BELOW and ABOVE triggers, latch-after-bounce, snooze, danger scoring, and a terminal CLI
- Live Hyperliquid and Binance Futures prices with no API keys
- ARM SLEEP MODE, which unlocks audio and requests a Screen Wake Lock
- Latched looping Web Audio sirens: Red Alert Klaxon, Air-Raid Siren, High-Pitch Pulse, and Emergency Buzzer
- 2-second hold-to-silence, so a short tap does not kill the alarm
- Price-change pings, browser notifications, a subtle chime, and optional ntfy, Discord, or JSON webhooks
- CLI mode for demo, eval, and watch

The nightstand page follows the Blood site. Live prices use tabular figures and a short tick flash. A sparkline draws recent prints, the armed trigger, and proximity to the line.

## Blood

FLATLINE pins Blood 0.0.22. Prebuilt native and WebAssembly engines are included, so the server and CLI can run without rebuilding. Install Blood to rebuild the engine or run the full test suite.

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/install.sh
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
# type ACK to silence

./engine/bin/flatline-engine demo
printf '104\n99\n103\nACK\n' | ./engine/bin/flatline-engine watch BTC BELOW 100
```

## Notes

This is a sleep aid for a tab you leave open, not a broker, not a guarantee, and not financial advice. Browser alarms can still be muted by the phone's silent switch. Blood is early pre-alpha.

## License

MIT. See [LICENSE](LICENSE).
