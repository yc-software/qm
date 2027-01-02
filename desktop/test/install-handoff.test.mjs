import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

const tick = () => new Promise((resolve) => setImmediate(resolve));

let launches = 0;

function launch(directory) {
  mock.module("../permissions.mjs", {
    namedExports: {
      registerComputerPermissions() {},
      async showComputerPermissions() {},
      focusComputerPermissions: () => false,
      requestPermission: async () => "unknown",
      permissionNames: {},
    },
  });
  mock.module("../meetings.mjs", {
    namedExports: {
      configureMeetings() {},
      refreshMeetings: async () => {},
      meetingMenu: () => [],
      meetingState: () => ({ recording: false, provider: "local" }),
      setTranscriptionProvider: async () => {},
      startMeeting() {},
      stopRecording() {},
      isRecording: () => false,
      quitRecording: async () => {},
    },
  });
  mock.module("../updates.mjs", { namedExports: { startUpdates: () => undefined } });
  const app = Object.assign(new EventEmitter(), {
    setName() {},
    requestSingleInstanceLock: () => true,
    quit() {},
    whenReady: async () => {},
    getPath: () => directory,
    getAppPath: () => directory,
    setAsDefaultProtocolClient() {},
  });
  const handlers = new Map();
  const windows = [];
  const opened = [];
  const requests = [];
  const shown = Promise.withResolvers();
  const session = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
    flushStorageData() {},
    cookies: { flushStore: async () => {} },
    fetch: async (url, options) => {
      requests.push({ url, body: String(options.body) });
      return { ok: !String(options.body).startsWith("install="), status: 400 };
    },
  };
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        session,
        getURL: () => this.url,
        send() {},
        setWindowOpenHandler() {},
      });
      windows.push(this);
    }
    async loadURL(url) {
      this.url = url;
      shown.resolve();
    }
    show() {}
    isDestroyed() {
      return !!this.destroyed;
    }
    close() {
      this.destroy();
    }
    destroy() {
      this.destroyed = true;
      this.emit("closed");
    }
  }
  mock.module("electron", {
    namedExports: {
      app,
      autoUpdater: new EventEmitter(),
      BrowserWindow,
      clipboard: {},
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
      Menu: { buildFromTemplate: (template) => template, setApplicationMenu() {} },
      powerMonitor: new EventEmitter(),
      shell: { openExternal: async (url) => opened.push(url) },
      session: { fromPartition: () => session },
      safeStorage: {},
      systemPreferences: { getMediaAccessStatus: () => "denied", askForMediaAccess: async () => false },
      screen: {},
      dialog: { showErrorBox() {}, showMessageBox: async () => ({ response: 1 }) },
    },
  });
  return { app, handlers, windows, opened, requests, shown };
}

async function withLaunch(directory, run) {
  const original = process.env.QM_DESKTOP_URL;
  delete process.env.QM_DESKTOP_URL;
  try {
    const launched = launch(directory);
    await import(`../main.mjs?launch=${++launches}`);
    await launched.shown.promise;
    await run(launched);
  } finally {
    if (original === undefined) delete process.env.QM_DESKTOP_URL;
    else process.env.QM_DESKTOP_URL = original;
    mock.restoreAll();
    await rm(directory, { recursive: true, force: true });
  }
}

test("an expired install token for a named company asks to continue and signs in to that company", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "qm-install-handoff-"));
  await writeFile(path.join(directory, "instance.json"), JSON.stringify({ url: "https://qm.example/" }));
  await writeFile(
    path.join(directory, "install.json"),
    JSON.stringify({ url: "https://qm.example/", token: "expired.token", company: "42" }),
  );
  await withLaunch(directory, async ({ app, handlers, windows, opened, requests }) => {
    assert.deepEqual(requests.splice(0), [
      { url: "https://qm.example/auth/desktop/redeem", body: "install=expired.token" },
    ]);
    const setup = windows[0];
    assert.equal(windows.length, 1, "the earlier session for this address is not opened");
    assert.equal(path.basename(new URL(setup.url).pathname), "setup.html");
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, "instance.json"), "utf8")), {
      url: "https://qm.example/",
      workspaces: [],
      pendingCompany: "42",
    });
    const fromSetup = { sender: setup.webContents, senderFrame: { url: setup.url } };
    assert.equal(handlers.get("qm:current-instance")(fromSetup).url, "https://qm.example/");
    assert.deepEqual(await handlers.get("qm:continue")(fromSetup), { ok: true });
    await tick();
    const browser = new URL(opened[0]);
    assert.equal(browser.origin + browser.pathname, "https://qm.example/auth/desktop");
    assert.equal(browser.searchParams.get("company"), "42");
    app.emit(
      "open-url",
      { preventDefault() {} },
      `qm-desktop://auth/callback?code=c&state=${browser.searchParams.get("state")}&iss=${browser.origin}`,
    );
    while (windows.at(-1).url !== "https://qm.example/") await tick();
    assert.equal(requests.at(-1).url, "https://qm.example/auth/desktop/redeem");
    assert.equal(windows.at(-1).url, "https://qm.example/");
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, "instance.json"), "utf8")), {
      url: "https://qm.example/",
      workspaces: ["https://qm.example"],
    });
  });
});

test("a company still waiting for sign-in shows setup on relaunch and on activation, not the earlier session", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "qm-install-handoff-"));
  await writeFile(
    path.join(directory, "instance.json"),
    JSON.stringify({ url: "https://qm.example/", pendingCompany: "42" }),
  );
  await withLaunch(directory, async ({ app, windows }) => {
    assert.equal(windows.length, 1);
    assert.equal(path.basename(new URL(windows[0].url).pathname), "setup.html");
    windows[0].close();
    app.emit("activate");
    await tick();
    assert.equal(windows.length, 2);
    assert.equal(path.basename(new URL(windows[1].url).pathname), "setup.html");
  });
});
