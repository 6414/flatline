const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("flatlineDesktop", {
  isDesktop: true,
  version: "0.2.0",
  setArmedCount(count) {
    ipcRenderer.send("flatline:armed-count", Number(count) || 0);
  },
  triggerBreachFocus() {
    ipcRenderer.send("flatline:breach");
  },
  openExternal(url) {
    ipcRenderer.send("flatline:open-external", String(url || ""));
  },
});
