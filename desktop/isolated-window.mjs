import { BrowserWindow } from "electron";

export function isolatedWindow(isolated, preload, webPreferences = {}) {
  isolated.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith("file:") }));
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      session: isolated,
      preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      ...webPreferences,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  return window;
}
