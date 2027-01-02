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
const { registerComputerPermissions, showComputerPermissions, focusComputerPermissions, misplaced, requestPermission } =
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
  const reopened = showComputerPermissions();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(windows.length, 2);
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

test("a missing permission raises only its native prompt, once, and opens no QM window", async (t) => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  const opened = windows.length;
  allowed = false;
  calls.length = 0;
  assert.equal(await requestPermission("screen_recording"), "prompted");
  assert.equal(await requestPermission("screen_recording"), "declined");
  assert.deepEqual(calls, [["permissions", "--prompt", "--only", "screen_recording"], ["permissions"]]);
  allowed = true;
  assert.equal(await requestPermission("screen_recording"), "granted");
  assert.equal(await requestPermission("accessibility"), "granted");
  assert.equal(await requestPermission("not_a_permission"), "unknown");
  assert.equal(windows.length, opened);
});
