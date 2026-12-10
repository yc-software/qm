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

async function allowed(command, cwd, deadline, attempt) {
  attempt.cwd = realpathSync(cwd);
  const folders = approvedFolders();
  attempt.root = folders.find((approved) => within(approved, attempt.cwd));
  if (attempt.root) return (attempt.approval = "saved");
  attempt.approval = await approve(attempt.cwd, command, deadline);
  if (attempt.approval === "denied")
    throw new Error(`The person did not allow QM to run commands in ${tilde(attempt.cwd)}`);
  attempt.root = attempt.cwd;
  if (attempt.approval === "always") saveFolders([...folders, attempt.cwd]);
}

function record(attempt, failure) {
  try {
    appendFileSync(auditLog(), `${JSON.stringify(attempt)}\n`, { mode: 0o600 });
  } catch (error) {
    const outcome = failure ? failure.message : `The command finished with exit ${attempt.exitCode}`;
    throw new AggregateError(
      failure ? [failure, error] : [error],
      `${outcome}, and QM could not write the local command audit log: ${error.message}`,
      { cause: error },
    );
  }
}

export async function runLocalCommand(command, cwd, deadline) {
  const attempt = { at: new Date().toISOString(), command, cwd };
  const entry = { command, cwd, stopped: false };
  let result;
  try {
    await allowed(command, cwd, deadline, attempt);
    entry.cwd = attempt.cwd;
    active.add(entry);
    draw();
    const ran = Date.now();
    result = await execShell(command, attempt.cwd, deadline);
    Object.assign(attempt, {
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      stoppedByPerson: entry.stopped,
      durationMs: Date.now() - ran,
    });
  } catch (error) {
    attempt.error = error.message;
    record(attempt, error);
    throw error;
  } finally {
    if (active.delete(entry)) draw();
  }
  record(attempt);
  return result;
}
