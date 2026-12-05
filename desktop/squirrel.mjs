import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const shortcuts = new Map([
  ["--squirrel-install", "--createShortcut"],
  ["--squirrel-updated", "--createShortcut"],
  ["--squirrel-uninstall", "--removeShortcut"],
  ["--squirrel-obsolete", undefined],
]);

function installRoot(execPath) {
  const root = path.resolve(path.dirname(execPath), "..");
  return process.platform === "win32" && existsSync(path.join(root, "Update.exe")) ? root : undefined;
}

export function protocolClient(execPath = process.execPath) {
  const root = installRoot(execPath);
  if (root) return ["qm-desktop", path.join(root, path.basename(execPath)), []];
  if (process.platform === "win32" && process.defaultApp)
    return ["qm-desktop", execPath, [path.resolve(process.argv[1])]];
  return ["qm-desktop"];
}

export function handleSquirrelEvent(app, argv = process.argv, execPath = process.execPath) {
  const root = installRoot(execPath);
  if (!root || !shortcuts.has(argv[1])) return false;
  const shortcut = shortcuts.get(argv[1]);
  if (argv[1] === "--squirrel-uninstall") app.removeAsDefaultProtocolClient(...protocolClient(execPath));
  if (!shortcut) {
    app.quit();
    return true;
  }
  spawn(path.join(root, "Update.exe"), [shortcut, path.basename(execPath)], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  })
    .on("error", (error) => {
      console.error("QM could not update its shortcuts", error);
      app.quit();
    })
    .on("close", () => app.quit());
  return true;
}
