const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("deskHost", {
  request: (cmd) => ipcRenderer.invoke("qm:runtime-desk", cmd),
  shell: (request) => ipcRenderer.invoke("qm:runtime-shell", request),
  exec: (request) => ipcRenderer.invoke("qm:runtime-exec", request),
  folders: () => ipcRenderer.invoke("qm:runtime-folders"),
});
