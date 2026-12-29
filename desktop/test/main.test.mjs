import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

mock.module("../permissions.mjs", {
  namedExports: {
    registerComputerPermissions() {},
    async showComputerPermissions() {},
    focusComputerPermissions: () => false,
    requestPermission: async () => "unknown",
    permissionNames: {},
  },
});

let recording = false;
let provider = "local";
mock.module("../meetings.mjs", {
  namedExports: {
    configureMeetings() {},
    refreshMeetings: async () => {},
    meetingMenu: () => [],
    meetingState: () => ({ recording, provider }),
    setTranscriptionProvider: async (choice) => {
      provider = choice;
    },
    startMeeting() {},
    stopRecording() {},
    isRecording: () => recording,
    quitRecording: async () => {},
  },
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test(
  "desktop handoff redeems once, cancels stale completion, and opens the authenticated session",
  { timeout: 10_000 },
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "qm-desktop-test-"));
    await writeFile(path.join(directory, "instance.json"), JSON.stringify({ url: "https://old.example/auth/login" }));
    const app = Object.assign(new EventEmitter(), {
      setName() {},
      requestSingleInstanceLock: () => true,
      quit() {},
      whenReady: async () => {},
      getPath: () => directory,
      getAppPath: () => directory,
      setAsDefaultProtocolClient() {},
    });
    let prepareUpdate;
    let resumeUpdate;
    mock.module(new URL("../updates.mjs", import.meta.url).href, {
      namedExports: {
        startUpdates: (prepare, resume) => {
          prepareUpdate = prepare;
          resumeUpdate = resume;
        },
      },
    });
    const handlers = new Map();
    const windows = [];
    const initialLoad = Promise.withResolvers();
    const opened = [];
    const requests = [];
    const errors = [];
    let flushes = 0;
    let cleared = 0;
    const asked = [];
    const dialogAnswers = [];
    const session = {
      clearStorageData: async () => {
        cleared++;
      },
      setPermissionRequestHandler(handler) {
        this.requestPermission = handler;
      },
      setPermissionCheckHandler(handler) {
        this.checkPermission = handler;
      },
      flushStorageData() {},
      cookies: {
        flushStore: async () => {
          flushes++;
        },
      },
      fetch: (url, options) => new Promise((resolve) => requests.push({ url, options, resolve })),
    };
    let menu = [];
    let contextMenu;
    let copied;
    const updater = new EventEmitter();
    class BrowserWindow extends EventEmitter {
      static getFocusedWindow() {
        return windows.at(-1);
      }
      constructor(options) {
        super();
        this.options = options;
        this.webContents = Object.assign(new EventEmitter(), {
          session,
          getURL: () => this.url,
          send() {},
          setWindowOpenHandler: (handler) => {
            this.popup = handler;
          },
        });
        windows.push(this);
      }
      async loadURL(url) {
        this.url = url;
        initialLoad.resolve();
      }
      setEnabled(value) {
        this.enabled = value;
      }
      show() {
        this.visible = true;
      }
      hide() {
        this.visible = false;
      }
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
        autoUpdater: updater,
        BrowserWindow,
        clipboard: { writeText: (text) => (copied = text) },
        ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
        Menu: {
          buildFromTemplate: (template) =>
            Object.assign(template, {
              popup: (options) => (contextMenu = { template, window: options?.window, options }),
            }),
          getApplicationMenu: () => ({ getMenuItemById: (id) => menu[0].submenu.find((item) => item.id === id) }),
          setApplicationMenu: (template) => {
            menu = template;
          },
        },
        powerMonitor: new EventEmitter(),
        shell: {
          openExternal: async (url) => {
            opened.push(url);
          },
        },
        session: { fromPartition: () => session },
        safeStorage: {},
        systemPreferences: { getMediaAccessStatus: () => "denied", askForMediaAccess: async () => false },
        screen: {},
        dialog: {
          showErrorBox: (...args) => errors.push(args),
          showMessageBox: async (...args) =>
            dialogAnswers.length ? (asked.push(args[0].message), dialogAnswers.shift()) : errors.push(args),
        },
      },
    });
    const original = process.env.QM_DESKTOP_URL;
    delete process.env.QM_DESKTOP_URL;
    try {
      await import("../main.mjs");
      await initialLoad.promise;
      assert.equal(windows[0].url, "https://old.example/");
      for (const [permission, requestingUrl, allowed] of [
        ["clipboard-sanitized-write", "https://old.example/", true],
        ["clipboard-sanitized-write", "https://old.example/share/internal/test", true],
        ["clipboard-sanitized-write", "https://evil.example/", false],
        ["clipboard-sanitized-write", "about:blank", false],
        ["clipboard-sanitized-write", undefined, false],
        ["clipboard-read", "https://old.example/", false],
        ["media", "https://old.example/", false],
        ["notifications", "https://old.example/", true],
        ["notifications", "https://evil.example/", false],
      ]) {
        assert.equal(session.checkPermission(windows[0].webContents, permission, requestingUrl), allowed);
        let granted;
        session.requestPermission(windows[0].webContents, permission, (value) => (granted = value), {
          requestingUrl,
        });
        assert.equal(granted, allowed);
      }
      const microphone = (mediaTypes, permissions, requestingUrl = "https://old.example/") => {
        const granted = new Promise((resolve) =>
          session.requestPermission(windows[0].webContents, "media", resolve, { requestingUrl, mediaTypes }),
        );
        for (const { url, resolve } of requests.splice(0))
          resolve({ ok: url === "https://old.example/me", json: async () => ({ permissions }) });
        return granted;
      };
      for (const [mediaTypes, permissions, expected, requestingUrl] of [
        [["audio"], [], false],
        [["audio"], ["voice"], true],
        [["video"], ["voice"], false],
        [["audio", "video"], ["voice"], false],
        [["audio"], ["voice"], false, "https://evil.example/"],
        [["audio"], "voice", false],
      ])
        assert.equal(await microphone(mediaTypes, permissions, requestingUrl), expected);
      const platform = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: "darwin" });
      assert.equal(await microphone(["audio"], ["voice"]), false);
      Object.defineProperty(process, "platform", platform);
      for (const destination of ["about:blank", "https://old.example/file.pdf", "blob:https://old.example/id"]) {
        const popup = windows[0].popup({ url: destination });
        assert.equal(popup.action, "allow");
        assert.equal(popup.overrideBrowserWindowOptions.webPreferences.sandbox, true);
        assert.equal(popup.overrideBrowserWindowOptions.webPreferences.nodeIntegration, false);
        assert.equal(popup.overrideBrowserWindowOptions.webPreferences.preload.endsWith("workspace-preload.cjs"), true);
      }
      assert.equal(windows[0].url, "https://old.example/");
      assert.deepEqual(windows[0].popup({ url: "file:///tmp/private" }), { action: "deny" });
      assert.equal(opened.length, 0);
      const sent = [];
      windows[0].webContents.send = (...args) => sent.push(args);
      let reserved = false;
      const input = (key, control) =>
        windows[0].webContents.emit(
          "before-input-event",
          {
            preventDefault() {
              reserved = true;
            },
          },
          { type: "keyDown", key, control },
        );
      input("Tab", false);
      assert.equal(reserved, false);
      input("Tab", true);
      assert.equal(reserved, true);
      assert.deepEqual(sent, [["qm:cycle-tab", 1]]);
      windows[0].webContents.emit("context-menu", {}, { linkURL: "https://old.example/s/1", selectionText: "" });
      assert.equal(contextMenu.window, windows[0]);
      assert.deepEqual(
        contextMenu.template.map((item) => item.label),
        ["Copy Link"],
      );
      contextMenu.template[0].click();
      assert.equal(copied, "https://old.example/s/1");
      contextMenu = undefined;
      windows[0].webContents.emit("context-menu", {}, { linkURL: "", selectionText: "  " });
      assert.equal(contextMenu, undefined);
      windows[0].webContents.emit("context-menu", {}, { linkURL: "", selectionText: "hello" });
      assert.deepEqual(
        contextMenu.template.map((item) => item.role),
        ["copy"],
      );
      const newSession = menu.flatMap((item) => item.submenu ?? []).find((item) => item.label === "New Session");
      assert.equal(newSession.accelerator, "CmdOrCtrl+N");
      newSession.click();
      assert.deepEqual(sent.at(-1), ["qm:new-session"]);
      const frame = { url: "https://old.example/", origin: "https://old.example" };
      windows[0].webContents.mainFrame = frame;
      const browserEvent = { sender: windows[0].webContents, senderFrame: frame };
      const getProvider = handlers.get("qm:meeting-state");
      const setProvider = handlers.get("qm:meeting-set-transcription-provider");
      assert.throws(() => getProvider({ ...browserEvent, senderFrame: { ...frame } }), /Untrusted workspace request/);
      assert.throws(
        () => setProvider({ ...browserEvent, senderFrame: { ...frame } }, "openai"),
        /Untrusted workspace request/,
      );
      assert.equal(getProvider(browserEvent).provider, "local");
      await setProvider(browserEvent, "openai");
      assert.equal(getProvider(browserEvent).provider, "openai");
      await assert.rejects(handlers.get("qm:open-browser")(browserEvent, "https://evil.example/"));
      await assert.rejects(
        handlers.get("qm:open-browser")({ ...browserEvent, senderFrame: { url: frame.url } }, "/settings"),
      );
      await assert.rejects(handlers.get("qm:open-browser")(browserEvent, "https://user:pass@old.example/"));
      frame.origin = "null";
      assert.throws(
        () => handlers.get("qm:computer-call")(browserEvent, { code: "1+1" }, crypto.randomUUID(), Date.now() + 1000),
        /Untrusted workspace/,
      );
      frame.origin = "https://old.example";
      let prevented = false;
      windows[0].webContents.emit(
        "will-redirect",
        {
          preventDefault() {
            prevented = true;
          },
        },
        "https://old.example/auth/login",
      );
      assert.equal(prevented, true);
      assert.equal(opened.length, 1);
      assert.equal(windows[0].isDestroyed(), true);
      windows[0].webContents.emit("will-redirect", { preventDefault() {} }, "https://old.example/auth/login");
      assert.equal(opened.length, 1);
      const callback = (index) => {
        const browser = new URL(opened[index]);
        const request = browser.searchParams.has("returnTo")
          ? new URL(browser.searchParams.get("returnTo"), browser)
          : browser;
        return `qm-desktop://auth/callback?code=test-code&state=${request.searchParams.get("state")}`;
      };
      const event = { preventDefault() {} };
      app.emit("open-url", event, callback(0));
      app.emit("open-url", event, callback(0));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].options.credentials, "include");
      const setup = windows[1];
      assert.deepEqual(
        await handlers.get("qm:connect")(
          { sender: setup.webContents, senderFrame: { url: setup.url } },
          "https://new.example/",
        ),
        { ok: true },
      );
      assert.equal(requests[0].options.signal.aborted, true);
      requests[0].resolve({ ok: true });
      await tick();
      assert.equal(windows.length, 3);
      assert.equal(windows[2].url, "https://new.example/");
      assert.equal(windows[2].isDestroyed(), false);
      assert.equal(flushes, 0);
      assert.deepEqual(
        windows[2].popup({
          url: "https://new.example/auth/trusted/login?returnTo=%2Fdrop%2Ftest%2Fform%3Ft%3Dtest-token",
        }),
        { action: "deny" },
      );
      assert.equal(opened.length, 2);
      app.emit("open-url", event, callback(1));
      assert.equal(requests.length, 2);
      assert.equal(requests[1].url, "https://new.example/auth/desktop/redeem");
      requests[1].resolve({ ok: true });
      await tick();
      assert.equal(flushes, 1);
      assert.equal(windows.at(-1).url, "https://new.example/drop/test/form?t=test-token");
      assert.equal(new URL(opened[1]).pathname, "/auth/trusted/login");
      assert.equal(opened[1].includes("test-token"), false);
      assert.equal(windows[3].isDestroyed(), true);
      const active = windows.at(-1);
      let answers = [false];
      active.webContents.executeJavaScript = async (source) =>
        source.includes("qm:prepare-update") ? (answers.shift() ?? true) : true;
      recording = true;
      assert.equal(await prepareUpdate(), false, "a meeting recording defers restart");
      assert.equal(active.enabled, undefined, "a deferred recording leaves input alone");
      assert.deepEqual(answers, [false], "a recording defers before the page is asked");
      recording = false;
      assert.equal(await prepareUpdate(), false);
      resumeUpdate();
      assert.equal(active.enabled, undefined, "a busy page defers the update without its window being touched");
      answers = [true, false];
      assert.equal(await prepareUpdate(), false);
      assert.equal(active.enabled, false, "input is disabled before the page is asked a second time");
      resumeUpdate();
      assert.equal(active.enabled, true, "a deferred update restores input");
      assert.equal(await prepareUpdate(), true);
      assert.equal(active.enabled, false, "prepared windows remain quiescent until restart");
      assert.equal(JSON.parse(await readFile(path.join(directory, "instance.json"), "utf8")).url, active.url);
      resumeUpdate();
      const workspaceFrame = { url: active.url, origin: "https://new.example" };
      active.webContents.mainFrame = workspaceFrame;
      const accountMenu = async () => {
        contextMenu = undefined;
        const opening = handlers.get("qm:account-menu")(
          { sender: active.webContents, senderFrame: workspaceFrame },
          { x: 12.4, y: 300 },
        );
        for (const { url, resolve } of requests.splice(2))
          resolve(
            url === "https://new.example/me"
              ? {
                  ok: true,
                  status: 200,
                  json: async () => ({ companyName: "New Co", user: "U1", displayName: " Ada " }),
                }
              : { ok: false, status: 401 },
          );
        assert.equal(await opening, undefined, "the page learns nothing about other workspaces");
        return contextMenu;
      };
      const shown = await accountMenu();
      assert.deepEqual(shown.options, { window: active, x: 12, y: 300 });
      const item = (label) => shown.template.find((entry) => entry.label === label);
      assert.deepEqual(
        shown.template
          .filter((entry) => entry.type === "checkbox")
          .map(({ label, sublabel, checked }) => [label, sublabel, checked]),
        [
          ["old.example", "old.example · Signed out", false],
          ["New Co", "Ada · new.example", true],
        ],
      );
      const pageSent = [];
      active.webContents.send = (...args) => pageSent.push(args);
      item("Sign Out").click();
      assert.deepEqual(pageSent, [["qm:sign-out"]]);
      recording = true;
      dialogAnswers.push({ response: 0 });
      await item("old.example").click();
      await tick();
      assert.deepEqual(asked, ["Can't switch workspaces yet"]);
      recording = false;
      assert.equal(windows.at(-1), active, "a refused switch leaves the workspace open");
      dialogAnswers.push({ response: 1 }, { response: 0 });
      const remove = item("Remove Workspace").submenu[0];
      await remove.click();
      await tick();
      assert.equal(cleared, 0, "cancelling keeps the workspace");
      remove.click();
      await tick();
      assert.deepEqual(
        requests.splice(2).map(({ url, resolve }) => (resolve({ ok: true, status: 200 }), url)),
        ["https://old.example/signout"],
      );
      const savedWorkspaces = async () =>
        JSON.parse(await readFile(path.join(directory, "instance.json"), "utf8")).workspaces;
      for (let i = 0; i < 200 && (await savedWorkspaces()).length > 1; i++) await tick();
      assert.equal(cleared, 1);
      assert.deepEqual(await savedWorkspaces(), ["https://new.example/"]);
      const after = await accountMenu();
      assert.deepEqual(
        after.template.map((entry) => entry.label ?? entry.type),
        ["New Co", "separator", "Add Workspace…", "separator", "Sign Out"],
      );
      const closeOnMac = (window) => {
        let kept = false;
        Object.defineProperty(process, "platform", { value: "darwin" });
        window.emit("close", { preventDefault: () => (kept = true) });
        Object.defineProperty(process, "platform", platform);
        return kept;
      };
      active.isFullScreen = () => false;
      assert.equal(closeOnMac(active) && active.visible === false && !active.isDestroyed(), true);
      const child = new BrowserWindow({});
      child.url = "https://new.example/file.pdf";
      active.webContents.emit("did-create-window", child);
      let blockedChild = false;
      child.webContents.emit(
        "will-navigate",
        {
          preventDefault() {
            blockedChild = true;
          },
        },
        "file:///tmp/private",
      );
      assert.equal(blockedChild, true);
      assert.equal(active.isDestroyed(), false);
      active.webContents.emit("did-finish-load");
      let reloads = 0;
      const origLoad = active.loadURL.bind(active);
      active.loadURL = async (u) => {
        reloads++;
        return origLoad(u);
      };
      active.webContents.emit("did-fail-load", {}, -106, "ERR_INTERNET_DISCONNECTED", "https://new.example/s/1", true);
      active.webContents.emit("did-finish-load");
      active.emit("focus");
      assert.equal(reloads, 1);
      assert.equal(active.url, "https://new.example/s/1");
      active.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      active.emit("focus");
      assert.equal(reloads, 2);
      active.webContents.emit("will-redirect", { preventDefault() {} }, "https://new.example/auth/login");
      assert.equal(child.isDestroyed(), true);
      const cancelled = windows.at(-1);
      cancelled.close();
      app.emit("open-url", event, callback(2));
      await tick();
      assert.equal(requests.length, 2);
      assert.deepEqual(errors, []);
      const appItem = (label) => menu[0].submenu.find((entry) => entry.label === label);
      appItem("Change Instance…").click(appItem("Change Instance…"));
      const setupAgain = windows.at(-1);
      const fromSetupAgain = { sender: setupAgain.webContents, senderFrame: { url: setupAgain.url } };
      assert.equal(handlers.get("qm:current-instance")(fromSetupAgain).url, "https://new.example/");
      contextMenu = undefined;
      appItem("Switch Workspace…").click();
      for (const { resolve } of requests.splice(2)) resolve({ ok: false, status: 401 });
      while (!contextMenu) await tick();
      contextMenu.template.find((entry) => entry.label === "Add Workspace…").click();
      assert.equal(windows.at(-1), setupAgain);
      assert.equal(handlers.get("qm:current-instance")(fromSetupAgain).url, "", "adding asks for a new address");
      updater.emit("before-quit-for-update");
      assert.equal(closeOnMac(active), false);
    } finally {
      if (original === undefined) delete process.env.QM_DESKTOP_URL;
      else process.env.QM_DESKTOP_URL = original;
      mock.restoreAll();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
