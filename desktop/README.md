# FLATLINE desktop

Native menu-bar / system-tray app for macOS, Windows, and Linux. The window can close to the tray while the embedded server keeps watching prices. When lines are armed, FLATLINE asks the OS not to suspend the app, so the display can turn off without dropping the watch.

## Run

```sh
cd desktop
npm install
npm start
```

## Build installers

```sh
npm run dist:mac
npm run dist:win
npm run dist:linux
```

Artifacts land in `desktop/dist/`:

- macOS `.dmg` for arm64 and x64
- Windows NSIS `.exe`
- Linux `.AppImage`

Tagged GitHub releases (`v*`) build the same installers in `.github/workflows/release-desktop.yml`. Download published builds from [https://github.com/6414/flatline/releases](https://github.com/6414/flatline/releases).
