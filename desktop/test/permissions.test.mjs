import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mock, test } from "node:test";

const handlers = new Map();
const windows = [];
const calls = [];
const opened = [];
let stopped = 0;
mock.module("../runtime.mjs", {
  namedExports: {
    stopComputer: () => {
      stopped++;
    },
  },
});
let allowed = false;
let listening = false;
let failure = false;
let moved = 0;
class Window extends EventEmitter {
  constructor() {
    super();
    this.webContents = new EventEmitter();
    this.webContents.mainFrame = {};
    this.webContents.setWindowOpenHandler = () => {};
    windows.push(this);
  }
  async loadURL(url) {
    this.webContents.mainFrame.url = url;
  }
  show() {}
  getBounds() {
    return {};
  }
  setPosition() {}
  setAlwaysOnTop() {}
  close() {
    this.emit("closed");
  }
}
mock.module("electron", {
  namedExports: {
    app: {
      isPackaged: false,
      getPath: () => "/Users/a/Downloads",
      moveToApplicationsFolder: () => {
        moved++;
        return true;
      },
      getName: () => "QM-cu",
      getFileIcon: async () => ({ toDataURL: () => "data:image/png;base64,AA==" }),
    },
    BrowserWindow: Window,
    nativeImage: { createFromPath: () => ({ resize: () => ({ toDataURL: () => "data:image/png;base64,AA==" }) }) },
    screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn) },
    shell: {
      openExternal: async (url) => {
        opened.push(url);
      },
      showItemInFolder: () => {},
    },
  },
});
mock.module("node:child_process", {
  namedExports: {
    execFile: (_file, args, _options, callback) => {
      calls.push(args);
      if (failure) callback(new Error("Native helper unavailable"));
      else
        callback(null, {
          stdout: JSON.stringify({
            type: "permissions",
            accessibility: allowed,
            screen_recording: allowed,
            input_monitoring: listening,
          }),
        });
    },
  },
});
const { registerComputerPermissions, showComputerPermissions, focusComputerPermissions, misplaced, permissionRequest } =
  await import("../permissions.mjs");
const { app } = await import("electron");
registerComputerPermissions();

test("permission setup validates sender, checks grants before continuing, and can reopen", async (t) => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  const pending = showComputerPermissions();
  await new Promise((resolve) => setImmediate(resolve));
  const window = windows.at(-1);
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const call = (name, ...args) => handlers.get(`qm:permissions-${name}`)(event, ...args);
  await assert.rejects(handlers.get("qm:permissions-status")({ sender: {} }), /Untrusted/);
  await assert.rejects(
    handlers.get("qm:permissions-settings")({ ...event, senderFrame: { url: event.senderFrame.url } }, "accessibility"),
    /Untrusted/,
  );
  await assert.rejects(call("settings", "__proto__"), /Unknown/);
  await call("settings", "accessibility");
  assert.match(opened[0], /Privacy_Accessibility$/);
  assert.equal((await call("status")).name, "QM-cu");
  assert.equal(await call("close", true), false);
  failure = true;
  await assert.rejects(call("status"), /Native helper unavailable/);
  failure = false;
  allowed = true;
  assert.equal(await call("close", true), false, "Input Monitoring is still missing");
  listening = true;
  assert.equal(await call("close", true), true);
  await pending;
  assert.equal(stopped, 1);
  assert.equal(focusComputerPermissions(), false);
  const request = { permission: "screen_recording", task: "see Calculator" };
  calls.length = 0;
  await showComputerPermissions(request);
  assert.deepEqual(calls, [["permissions", "--prompt", "--only", "screen_recording"]]);
  assert.equal(windows.length, 1, "an already granted permission opens nothing");
  allowed = false;
  const reopened = showComputerPermissions(request);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(windows.length, 2);
  const again = { sender: windows.at(-1).webContents, senderFrame: windows.at(-1).webContents.mainFrame };
  assert.deepEqual((await handlers.get("qm:permissions-status")(again)).request, request);
  windows.at(-1).close();
  await reopened;
});

test("a packaged app outside Applications is flagged and can be moved there", async (t) => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  const execPath = process.execPath;
  process.env.QM_DESK_BIN = "desk";
  process.execPath = "/Users/a/Downloads/QM.app/Contents/MacOS/QM";
  t.after(() => {
    process.execPath = execPath;
    Object.defineProperty(process, "platform", { value: platform });
    delete process.env.QM_DESK_BIN;
  });
  app.isPackaged = true;
  try {
    assert.equal(misplaced("/private/var/folders/x/AppTranslocation/1/d/QM.app"), true);
    assert.equal(misplaced("/Applications/QM.app"), false);
    assert.equal(misplaced("/Users/a/src/qm/desktop/dist/QM.app"), false);
    const pending = showComputerPermissions();
    await new Promise((resolve) => setImmediate(resolve));
    const window = windows.at(-1);
    const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
    assert.equal((await handlers.get("qm:permissions-status")(event)).misplaced, true);
    assert.equal(await handlers.get("qm:permissions-move")(event), true);
    assert.equal(moved, 1);
    window.close();
    await pending;
  } finally {
    app.isPackaged = false;
  }
});

test("a missing permission names the permission and what QM was doing", () => {
  const accessibility = { code: "permission_missing", permission: "accessibility", message: "not granted" };
  const screen = { code: "permission_missing", permission: "screen_recording", message: "not granted" };
  assert.deepEqual(permissionRequest(accessibility, { type: "act", app: "Calculator", actions: [{ type: "click" }] }), {
    permission: "accessibility",
    task: "click in Calculator",
  });
  assert.deepEqual(permissionRequest(screen, { type: "observe", app: "/Applications/Notes.app" }), {
    permission: "screen_recording",
    task: "see Notes",
  });
  assert.equal(permissionRequest(accessibility, { type: "apps" }).task, "see which apps are open");
  const unnamed = { code: "permission_missing", message: "Screen Recording not granted" };
  assert.equal(permissionRequest(unnamed, { type: "observe", app: "Notes" }).permission, undefined);
});
