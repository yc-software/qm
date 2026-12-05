import { app, autoUpdater } from "electron";
import { updateElectronApp, UpdateSourceType } from "update-electron-app";

const releases = "https://github.com/yc-software/qm/releases/download";

export function updateFeed(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return `${releases}/desktop-updates`;
  if (platform === "win32" && ["x64", "arm64"].includes(arch)) return `${releases}/desktop-updates-win32-${arch}`;
  return undefined;
}

export function startUpdates(prepareRestart, resume = () => {}) {
  const baseUrl = updateFeed();
  if (!app.isPackaged || !baseUrl) return undefined;
  let restarting = false;
  let downloaded = false;
  autoUpdater.on("error", () => {
    restarting = false;
    resume();
  });
  const install = async () => {
    if (!downloaded || restarting) return;
    restarting = true;
    try {
      if (!(await prepareRestart())) {
        restarting = false;
        resume();
        return;
      }
      autoUpdater.quitAndInstall();
    } catch (error) {
      restarting = false;
      resume();
      console.error("QM could not prepare to install its update", error);
    }
  };
  const retry = setInterval(() => void install(), 5000);
  retry.unref();
  app.on("will-quit", () => clearInterval(retry));
  const updater = updateElectronApp({
    updateSource: {
      type: UpdateSourceType.StaticStorage,
      baseUrl,
    },
    updateInterval: "5 minutes",
    onNotifyUser: () => {
      updater.stopUpdates();
      downloaded = true;
      void install();
    },
  });
  return () => (downloaded ? void install() : autoUpdater.checkForUpdates());
}
