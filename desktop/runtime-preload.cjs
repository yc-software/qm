const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("deskHost", {
  platform: process.platform,
  request: (cmd) => ipcRenderer.invoke("qm:runtime-desk", cmd),
  shell: (request) => ipcRenderer.invoke("qm:runtime-shell", request),
});
