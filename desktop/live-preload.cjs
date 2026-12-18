const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("live", {
  apps: () => ipcRenderer.invoke("qm:live", "apps"),
  windows: (index) => ipcRenderer.invoke("qm:live", "windows", index),
  connect: (index, sdp) => ipcRenderer.invoke("qm:live", "connect", { index, sdp }),
  step: (action) => ipcRenderer.invoke("qm:live", "step", action),
  interrupt: () => ipcRenderer.invoke("qm:live", "interrupt"),
  failed: (message) => ipcRenderer.invoke("qm:live", "failed", message),
});
