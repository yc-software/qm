import { Menu, Tray, app, dialog, nativeImage } from "electron";
import { appendFileSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execShell, stopLocalShell } from "./shell.mjs";

const icon = path.join(import.meta.dirname, "assets", "trayTemplate.png");
const active = new Set();
let tray;
let foldersChanged = () => {};

const store = () => path.join(app.getPath("userData"), "local-command-folders.json");
const auditLog = () => path.join(app.getPath("userData"), "local-commands.jsonl");

function within(root, folder) {
  const relative = path.relative(root, folder);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function tilde(folder) {
  const home = os.homedir();
  return within(home, folder) ? path.join("~", path.relative(home, folder)) : folder;
}

export function approvedFolders() {
  try {
    return JSON.parse(readFileSync(store(), "utf8")).folders;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function saveFolders(folders) {
  writeFileSync(`${store()}.tmp`, JSON.stringify({ folders }), { mode: 0o600 });
  renameSync(`${store()}.tmp`, store());
  foldersChanged();
}

export function onFoldersChanged(listener) {
  foldersChanged = listener;
}

export function foldersMenu() {
  const folders = approvedFolders();
  return {
    label: "Local Command Folders",
    submenu: folders.length
      ? folders.map((folder) => ({
          label: tilde(folder),
          submenu: [{ label: "Revoke", click: () => saveFolders(approvedFolders().filter((f) => f !== folder)) }],
        }))
      : [{ label: "No Folders Allowed", enabled: false }],
  };
}

function stopLocalCommands() {
  for (const entry of active) entry.stopped = true;
  stopLocalShell();
}

function draw() {
  if (!active.size) {
    tray?.destroy();
    tray = undefined;
    return;
  }
  if (!tray) {
    const image = nativeImage.createFromPath(icon);
    image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setTitle("Running");
    tray.setToolTip("QM is running a local command");
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...[...active].map((entry) => ({
        label: entry.command.split("\n")[0],
        sublabel: tilde(entry.cwd),
        enabled: false,
      })),
      { type: "separator" },
      { label: "Stop Local Command", click: stopLocalCommands },
    ]),
  );
}

async function approve(folder, command, deadline) {
  if (within(folder, os.homedir()))
    throw new Error(`QM asks to run local commands only in a project folder, not ${tilde(folder)}; pass one as cwd`);
  app.focus({ steal: true });
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: `Let QM run commands in ${tilde(folder)}?`,
    detail: `QM wants to run:\n\n${command}\n\nCommands run with your full user access, including the network and files outside this folder. Stop a running command from the menu bar; revoke folders in QM → Local Command Folders.`,
    buttons: ["Always Allow This Folder", "Allow Once", "Deny"],
    defaultId: 2,
    cancelId: 2,
    signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
  });
  return ["always", "once", "denied"][response];
}

export async function runLocalCommand(command, cwd, deadline) {
  const folder = realpathSync(cwd);
  const folders = approvedFolders();
  const started = Date.now();
  let root = folders.find((approved) => within(approved, folder));
  let approval = "saved";
  if (!root) {
    approval = await approve(folder, command, deadline);
    if (approval === "always") saveFolders([...folders, folder]);
    root = folder;
  }
  const entry = { command, cwd: folder, stopped: false };
  const record = (fields) =>
    appendFileSync(
      auditLog(),
      `${JSON.stringify({ at: new Date(started).toISOString(), command, cwd: folder, root, approval, ...fields })}\n`,
      { mode: 0o600 },
    );
  if (approval === "denied") {
    record({});
    throw new Error(`The person did not allow QM to run commands in ${tilde(folder)}`);
  }
  active.add(entry);
  draw();
  const ran = Date.now();
  try {
    const result = await execShell(command, folder, deadline);
    record({
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      stoppedByPerson: entry.stopped,
      durationMs: Date.now() - ran,
    });
    return result;
  } catch (error) {
    record({ error: error.message, durationMs: Date.now() - ran });
    throw error;
  } finally {
    active.delete(entry);
    draw();
  }
}
