import { app, BrowserWindow, ipcMain, shell, screen, nativeImage } from "electron";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { stopComputer } from "./runtime.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
const url = pathToFileURL(path.join(directory, "permissions.html")).href;
const execute = promisify(execFile);
const HEIGHT = 900;
const panes = {
  accessibility: "Privacy_Accessibility",
  screen_recording: "Privacy_ScreenCapture",
  input_monitoring: "Privacy_ListenEvent",
};
export const permissionNames = {
  accessibility: "Accessibility",
  screen_recording: "Screen & System Audio Recording",
  input_monitoring: "Input Monitoring",
};
const verbs = {
  click: "click",
  drag: "drag",
  scroll: "scroll",
  select_text: "select text",
  set_value: "type",
  type_text: "type",
  paste: "paste",
  press_key: "press keys",
};
let window;
let completion;
let finish;
let icon;
let request;

export function permissionRequest(failure, cmd) {
  const permission = Object.hasOwn(panes, failure?.permission ?? "") ? failure.permission : undefined;
  const target = typeof cmd?.app === "string" && cmd.app ? path.basename(cmd.app, ".app") : "";
  const named = target || "an app";
  const tasks = {
    observe: `see ${named}`,
    act: `${verbs[cmd?.actions?.[0]?.type] ?? "work"} in ${named}`,
    windows: `find ${named}'s windows`,
    menu_bar: `read ${named}'s menus`,
    press_menu: `use ${named}'s menus`,
    apps: "see which apps are open",
  };
  return { permission, task: tasks[cmd?.type] ?? `use ${named}` };
}

async function status(prompt = false, only = undefined) {
  const binary =
    process.env.QM_DESK_BIN ??
    (app.isPackaged ? path.join(process.resourcesPath, "desk") : path.join(directory, "desk/target/release/desk"));
  const asks = prompt ? ["--prompt", ...(Object.hasOwn(panes, only ?? "") ? ["--only", only] : [])] : [];
  const { stdout } = await execute(binary, ["permissions", ...asks], {
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  });
  const result = JSON.parse(stdout);
  if (result.type !== "permissions") throw new Error(result.message ?? "Could not check computer permissions");
  return {
    accessibility: result.accessibility === true,
    screen_recording: result.screen_recording === true,
    input_monitoring: result.input_monitoring === true,
  };
}

function granted(current) {
  return Object.keys(panes).every((permission) => current[permission]);
}

export function misplaced(bundle = appBundle()) {
  return (
    app.isPackaged &&
    (bundle.includes("/AppTranslocation/") || bundle.startsWith(path.join(app.getPath("downloads"), path.sep)))
  );
}

export function registerComputerPermissions() {
  const assertWindow = (event) => {
    if (
      event.sender !== window?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== url
    )
      throw new Error("Untrusted permission request");
  };
  ipcMain.handle("qm:permissions-status", async (event) => {
    assertWindow(event);
    return { ...(await status()), name: app.getName(), icon: icon?.toDataURL(), misplaced: misplaced(), request };
  });
  ipcMain.handle("qm:permissions-prompt", async (event) => {
    assertWindow(event);
    return status(true, request?.permission);
  });
  ipcMain.handle("qm:permissions-settings", async (event, permission) => {
    assertWindow(event);
    if (!Object.hasOwn(panes, permission)) throw new Error("Unknown permission");
    const area = screen.getDisplayMatching(window.getBounds()).workArea;
    window.setPosition(area.x + area.width - 580, area.y + Math.max(0, Math.floor((area.height - HEIGHT) / 2)));
    window.setAlwaysOnTop(true, "floating");
    await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${panes[permission]}`);
  });
  ipcMain.handle("qm:permissions-finder", (event) => {
    assertWindow(event);
    shell.showItemInFolder(appBundle());
  });
  ipcMain.handle("qm:permissions-move", (event) => {
    assertWindow(event);
    if (!misplaced()) return true;
    return app.moveToApplicationsFolder();
  });
  ipcMain.on("qm:permissions-drag", (event) => {
    assertWindow(event);
    if (icon && app.isPackaged) event.sender.startDrag({ file: appBundle(), icon });
  });
  ipcMain.handle("qm:permissions-close", async (event, proceed) => {
    assertWindow(event);
    if (proceed) {
      const current = await status();
      if (!granted(current)) return false;
    }
    if (proceed) stopComputer();
    window?.close();
    return true;
  });
}

function appBundle() {
  return path.resolve(process.execPath, "../../..");
}

export function focusComputerPermissions() {
  if (!window) return false;
  window.show();
  return true;
}

export async function showComputerPermissions(next) {
  if (process.platform !== "darwin") return;
  request = next;
  if (next?.permission) {
    const current = await status(true, next.permission).catch((error) => {
      console.error("Computer permission prompt failed:", error.message);
      return undefined;
    });
    if (current?.[next.permission]) return;
  }
  if (window) {
    window.show();
    return completion;
  }
  completion = new Promise((resolve) => {
    finish = resolve;
  });
  window = new BrowserWindow({
    title: `${app.getName()} · Computer access`,
    width: 560,
    height: HEIGHT,
    resizable: false,
    backgroundColor: "#f7f6f2",
    webPreferences: {
      preload: path.join(directory, "permissions-preload.cjs"),
      sandbox: true,
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.on("closed", () => {
    window = undefined;
    finish();
  });
  icon = nativeImage.createFromPath(path.join(directory, "assets/qm.png")).resize({ width: 64, height: 64 });
  if (window) await window.loadURL(url);
  return completion;
}
