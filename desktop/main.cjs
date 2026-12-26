const { app, BrowserWindow, Tray, Menu, nativeImage, powerSaveBlocker, Notification, ipcMain, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const isDev = !app.isPackaged;
const appRoot = isDev ? path.join(__dirname, "..") : path.join(process.resourcesPath, "app");
const iconPath = path.join(__dirname, "assets", "icon.png");
const trayPath = path.join(__dirname, "assets", "tray.png");

let mainWindow = null;
let tray = null;
let serverProc = null;
let serverPort = 0;
let armedCount = 0;
let preventSleep = true;
let launchAtLogin = false;
let blockerId = null;
let quitting = false;
let statusTimer = null;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on("error", reject);
  });
}

function waitForHealth(port, tries = 40) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const req = http.get({ host: "127.0.0.1", port, path: "/api/health", timeout: 500 }, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else if (left <= 0) reject(new Error("FLATLINE server did not become healthy"));
        else setTimeout(() => attempt(left - 1), 150);
      });
      req.on("error", () => {
        if (left <= 0) reject(new Error("FLATLINE server did not start"));
        else setTimeout(() => attempt(left - 1), 150);
      });
    };
    attempt(tries);
  });
}

async function startServer() {
  serverPort = await freePort();
  const entry = path.join(appRoot, "local-server.mjs");
  if (!fs.existsSync(entry)) throw new Error("embedded FLATLINE server is missing");
  serverProc = spawn(process.execPath, [entry], {
    cwd: appRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      PORT: String(serverPort),
      HOST: "127.0.0.1",
      FLATLINE_WATCHER_STATE: path.join(app.getPath("userData"), "watcher-state.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stdout.on("data", (chunk) => {
    if (String(chunk).includes("FLATLINE listening")) {
      /* ready banner */
    }
  });
  await waitForHealth(serverPort);
}

function updateBlocker() {
  const shouldBlock = preventSleep && armedCount > 0;
  if (shouldBlock && blockerId == null) {
    blockerId = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!shouldBlock && blockerId != null) {
    powerSaveBlocker.stop(blockerId);
    blockerId = null;
  }
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: "Open FLATLINE", click: () => showWindow() },
    { label: `Active Lines: ${armedCount}`, enabled: false },
    {
      label: "Prevent Sleep While Armed",
      type: "checkbox",
      checked: preventSleep,
      click: (item) => {
        preventSleep = item.checked;
        updateBlocker();
      },
    },
    {
      label: "Launch at Login",
      type: "checkbox",
      checked: launchAtLogin,
      click: (item) => {
        launchAtLogin = item.checked;
        app.setLoginItemSettings({ openAtLogin: launchAtLogin });
      },
    },
    { type: "separator" },
    {
      label: "Quit FLATLINE",
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function refreshTray() {
  if (!tray) return;
  tray.setToolTip(`FLATLINE · ${armedCount} active line${armedCount === 1 ? "" : "s"}`);
  tray.setContextMenu(trayMenu());
}

function showWindow() {
  if (!mainWindow) return;
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    backgroundColor: "#09090b",
    show: false,
    autoHideMenuBar: true,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.loadURL(`http://127.0.0.1:${serverPort}/`);
}

function createTray() {
  const image = nativeImage.createFromPath(fs.existsSync(trayPath) ? trayPath : iconPath);
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.on("click", () => showWindow());
  refreshTray();
}

async function pollStatus() {
  if (!serverPort) return;
  try {
    const data = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: serverPort, path: "/api/watcher/status", timeout: 1000 }, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      }).on("error", reject);
    });
    if (Number.isFinite(data.activeLines)) {
      armedCount = Math.max(armedCount, Number(data.activeLines) || 0);
      if (!data.activeLines && armedCount && data.activeLines === 0) {
        /* renderer remains source of truth for browser-armed lines */
      }
      refreshTray();
      updateBlocker();
    }
  } catch {
    /* server may still be starting */
  }
}

ipcMain.on("flatline:armed-count", (_event, count) => {
  armedCount = Math.max(0, Number(count) || 0);
  refreshTray();
  updateBlocker();
});

ipcMain.on("flatline:breach", () => {
  showWindow();
  if (Notification.isSupported()) {
    new Notification({ title: "FLATLINE", body: "A watched line breached.", silent: false }).show();
  }
});

ipcMain.on("flatline:open-external", (_event, url) => {
  if (/^https:\/\//.test(url)) shell.openExternal(url);
});

app.whenReady().then(async () => {
  launchAtLogin = app.getLoginItemSettings().openAtLogin;
  await startServer();
  createWindow();
  createTray();
  statusTimer = setInterval(pollStatus, 2000);
});

app.on("before-quit", () => {
  quitting = true;
  clearInterval(statusTimer);
  if (blockerId != null) powerSaveBlocker.stop(blockerId);
  if (serverProc) serverProc.kill();
});

app.on("window-all-closed", (event) => {
  event.preventDefault();
});
