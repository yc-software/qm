const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pillHost", {
  open: () => ipcRenderer.invoke("qm:pill-open"),
  stop: () => ipcRenderer.invoke("qm:pill-stop"),
  take: () => ipcRenderer.invoke("qm:pill-take"),
  dismiss: () => ipcRenderer.invoke("qm:pill-dismiss"),
  never: () => ipcRenderer.invoke("qm:pill-never"),
  gone: () => ipcRenderer.invoke("qm:pill-gone"),
  onState: (callback) => ipcRenderer.on("qm:pill-state", (_event, state) => callback(state)),
  onLevel: (callback) => ipcRenderer.on("qm:pill-level", (_event, speaker, level) => callback(speaker, level)),
});
