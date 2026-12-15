import {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  shell,
  session as electronSession,
  systemPreferences,
} from "electron";
import { readFile, writeFile, rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callComputer, registerComputerRuntime, stopComputer } from "./runtime.mjs";
import {
  registerComputerPermissions,
  showComputerPermissions,
  focusComputerPermissions,
  permissionRequest,
} from "./permissions.mjs";
import { createLogin, loginCallback } from "./login.mjs";
import { defaultWorkspace, takeInstallHandoff } from "./install.mjs";
import { startUpdates } from "./updates.mjs";
import {
  configureMeetings,
  isRecording,
  meetingMenu,
  meetingState,
  quitRecording,
  refreshMeetings,
  setTranscriptionProvider,
  startMeeting,
  stopRecording,
} from "./meetings.mjs";
import { tabStep } from "./shortcuts.mjs";
import { contextMenuTemplate } from "./context-menu.mjs";
import { instanceUrl, externalUrl, browserLoginUrl, loginDestination, internalUrl } from "./url.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const setupUrl = pathToFileURL(path.join(directory, "setup.html")).href;
let mainWindow;
let quitting = false;
const workspaceWindows = new Set();
let setupWindow;
let target;
let pendingLogin;
let loginStatus = "";

app.setName("QM");
app.on("open-url", (event, url) => {
  event.preventDefault();
  void finishBrowserSignIn(url);
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_event, argv) => {
    const callback = argv.find((arg) => arg.startsWith("qm-desktop:"));
    if (callback) void finishBrowserSignIn(callback);
    if (focusComputerPermissions()) return;
    const window = setupWindow ?? mainWindow;
    if (window?.isMinimized()) window.restore();
    window?.show();
  });
  app
    .whenReady()
    .then(start)
    .catch((error) => {
      dialog.showErrorBox("QM could not start", error.message);
      app.quit();
    });
}

function openExternal(url) {
  if (externalUrl(url)) {
    shell.openExternal(url).catch((error) => dialog.showErrorBox("Could not open link", error.message));
  }
}

function showSetup() {
  if (setupWindow) return setupWindow.show();
  setupWindow = new BrowserWindow({
    title: "Welcome to QM",
    width: 1040,
    height: 760,
    minWidth: 700,
    minHeight: 650,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#f7f6f2",
    webPreferences: {
      preload: path.join(directory, "preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  setupWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  setupWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  setupWindow.on("closed", () => {
    setupWindow = undefined;
    pendingLogin?.controller.abort();
    pendingLogin = undefined;
    loginStatus = "";
  });
  setupWindow.loadURL(setupUrl);
}

function handleComputerReply(reply, cmd) {
  const failure = [reply, reply.failure, reply.observation_failure].find(
    (candidate) => candidate?.code === "permission_missing",
  );
  if (failure) {
    const request = permissionRequest(failure, cmd);
    void showComputerPermissions(request).catch((error) => dialog.showErrorBox("Computer access", error.message));
    return {
      ...reply,
      message: `QM asked the person to allow ${request.permission === "screen_recording" ? "Screen Recording" : "Accessibility"} so it can ${request.task}. Actions may already have completed; inspect the completion count and observe before retrying.`,
    };
  }
  return reply;
}

async function offerMoveToApplications() {
  if (!app.isPackaged || process.platform !== "darwin" || app.isInApplicationsFolder()) return false;
  const { response } = await dialog.showMessageBox({
    type: "question",
    message: "Move QM to your Applications folder?",
    detail: "QM keeps computer access and updates only when it runs from Applications.",
    buttons: ["Move to Applications", "Not Now"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return false;
  try {
    return app.moveToApplicationsFolder();
  } catch (error) {
    dialog.showErrorBox("Could not move QM", error.message);
    return false;
  }
}

async function redeemInstall({ url, token }) {
  const origin = new URL(url).origin;
  try {
    const response = await instanceSession(url).fetch(new URL("/auth/desktop/redeem", origin).href, {
      method: "POST",
      redirect: "error",
      credentials: "include",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: new URLSearchParams({ install: token }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      console.error("QM install sign-in was refused", response.status);
      return false;
    }
    await instanceSession(url).cookies.flushStore();
    return true;
  } catch (error) {
    console.error("QM install sign-in failed", error);
    return false;
  }
}

function instanceSession(url) {
  return electronSession.fromPartition(`persist:qm-${new URL(url).origin}`);
}

async function beginBrowserSignIn(url, loginUrl) {
  if (pendingLogin?.instance === url) return;
  pendingLogin?.controller.abort();
  const attempt = { ...createLogin(url, Date.now(), loginUrl), controller: new AbortController() };
  pendingLogin = attempt;
  loginStatus = "Finish signing in in your browser. This window will open your workspace when you're done.";
  showSetup();
  mainWindow?.destroy();
  setupWindow.webContents.send("qm:login-status", loginStatus);
  try {
    await shell.openExternal(attempt.url);
  } catch {
    if (pendingLogin !== attempt) return;
    pendingLogin = undefined;
    loginStatus = "Could not open your browser. Try connecting again.";
    setupWindow?.webContents.send("qm:login-status", loginStatus);
  }
}

async function finishBrowserSignIn(url) {
  if (pendingLogin?.redeeming) return;
  const code = loginCallback(url, pendingLogin);
  if (!code) return;
  const attempt = pendingLogin;
  attempt.redeeming = true;
  try {
    const response = await instanceSession(attempt.instance).fetch(
      new URL("/auth/desktop/redeem", attempt.instance).href,
      {
        method: "POST",
        redirect: "error",
        credentials: "include",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(attempt.instance).origin },
        body: new URLSearchParams({ code, verifier: attempt.verifier, state: attempt.state }).toString(),
        signal: AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(15_000)]),
      },
    );
    if (pendingLogin !== attempt) return;
    if (!response.ok) throw new Error("Sign-in could not be completed. Please connect again to get a fresh link.");
    await instanceSession(attempt.instance).cookies.flushStore();
    if (pendingLogin !== attempt) return;
    pendingLogin = undefined;
    loginStatus = "";
    void showInstance(attempt.instance);
    setupWindow?.close();
  } catch {
    if (pendingLogin !== attempt) return;
    pendingLogin = undefined;
    loginStatus = "Sign-in could not be completed. Please connect again to get a fresh link.";
    showSetup();
    setupWindow.webContents.send("qm:login-status", loginStatus);
  }
}

const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "notifications"]);

function instanceRequest(pathname, method, signal, type, body) {
  const origin = new URL(target).origin;
  return instanceSession(target).fetch(new URL(pathname, origin).href, {
    method,
    signal,
    redirect: "error",
    credentials: "include",
    headers: { origin, "x-qm-client": "desktop", ...(type ? { "content-type": type } : {}) },
    body: type === "application/json" ? JSON.stringify(body) : body,
  });
}

function openNotes(pathname) {
  const url = new URL(pathname, target);
  if (url.origin !== new URL(target).origin) return;
  if (!mainWindow) return void showInstance(url.href);
  mainWindow.show();
  if (mainWindow.webContents.getURL() !== url.href) void mainWindow.loadURL(url.href);
}

async function showInstance(url) {
  void refreshMeetings();
  pendingLogin?.controller.abort();
  pendingLogin = undefined;
  if (browserLoginUrl(url, new URL(url).origin)) url = loginDestination(url, url);
  if (mainWindow) mainWindow.destroy();
  const window = new BrowserWindow({
    title: "QM",
    width: 1440,
    height: 960,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: "#f5f4f0",
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 20, y: 20 } } : {}),
    webPreferences: {
      session: instanceSession(url),
      preload: path.join(directory, "workspace-preload.cjs"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindow = window;
  const origin = new URL(url).origin;
  const session = window.webContents.session;
  const trusted = (requestingUrl) => requestingUrl !== "about:blank" && internalUrl(requestingUrl, origin);
  const allowed = (permission, requestingUrl) => ALLOWED_PERMISSIONS.has(permission) && trusted(requestingUrl);
  let voice = false;
  const voiceOn = async () => {
    try {
      const response = await session.fetch(new URL("/me", origin).href, {
        redirect: "error",
        credentials: "include",
        headers: { origin, "x-qm-client": "desktop" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) console.error("QM desktop microphone denied: /me returned", response.status);
      const permissions = response.ok ? (await response.json()).permissions : undefined;
      voice = Array.isArray(permissions) && permissions.includes("voice");
    } catch (error) {
      console.error("QM desktop microphone denied: /me failed", error);
      voice = false;
    }
    return voice;
  };
  const microphone = async () => {
    if (!(await voiceOn())) return false;
    if (process.platform !== "darwin" || systemPreferences.getMediaAccessStatus("microphone") === "granted")
      return true;
    return systemPreferences.askForMediaAccess("microphone");
  };
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const audioOnly = details.mediaTypes?.length > 0 && details.mediaTypes.every((type) => type === "audio");
    if (permission === "media" && audioOnly && trusted(details.requestingUrl))
      return void microphone().then(callback, (error) => {
        console.error("QM desktop microphone denied: permission request failed", error);
        callback(false);
      });
    callback(allowed(permission, details.requestingUrl));
  });
  session.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin, details) =>
      allowed(permission, requestingOrigin) ||
      (permission === "media" && details?.mediaType === "audio" && voice && trusted(requestingOrigin)),
  );
  let handedOff = false;
  const children = new Set();
  const configureNavigation = (page) => {
    workspaceWindows.add(page);
    let loaded = false;
    let loadFailed = false;
    let retryTimer;
    let retryUrl;
    let retryDelay = 1000;
    const active = () => !page.isDestroyed() && !window.isDestroyed() && mainWindow === window;
    const retryLoad = () => {
      if (!retryUrl || !active() || quitting) return;
      const next = retryUrl;
      retryUrl = undefined;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      void page.loadURL(next).catch((error) => console.error("QM desktop reload failed", next, error));
    };
    const scheduleRetry = (destination) => {
      if (!active() || quitting || retryTimer) return;
      retryUrl = destination && destination !== "about:blank" && internalUrl(destination, origin) ? destination : url;
      const delay = retryDelay;
      retryDelay = Math.min(retryDelay * 2, 15_000);
      retryTimer = setTimeout(retryLoad, delay);
      retryTimer.unref?.();
    };
    page.on("focus", retryLoad);
    powerMonitor.on("resume", retryLoad);
    page.on("closed", () => {
      workspaceWindows.delete(page);
      clearTimeout(retryTimer);
      retryTimer = undefined;
      retryUrl = undefined;
      powerMonitor.off("resume", retryLoad);
    });
    const signIn = (destination) => {
      handedOff = true;
      void beginBrowserSignIn(loginDestination(destination, url, page.webContents.getURL()), destination);
    };
    const navigate = (event, destination) => {
      if (!active()) return event.preventDefault();
      if (event.isMainFrame === false) return;
      if (browserLoginUrl(destination, origin)) {
        event.preventDefault();
        signIn(destination);
      } else if (!internalUrl(destination, origin)) {
        event.preventDefault();
        handedOff = true;
        openExternal(destination);
      }
    };
    page.webContents.on("render-process-gone", (_event, details) => {
      stopComputer();
      console.error("QM desktop renderer gone", details);
      if (details?.reason !== "clean-exit") scheduleRetry(page.webContents.getURL());
    });
    page.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) {
        loadFailed = false;
        retryUrl = undefined;
        clearTimeout(retryTimer);
        retryTimer = undefined;
        stopComputer();
      }
    });
    page.webContents.on("did-fail-load", (_event, errorCode, description, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || !loaded) return;
      console.error("QM desktop load failed", errorCode, description, validatedURL);
      loadFailed = true;
      scheduleRetry(validatedURL);
    });
    page.webContents.on("did-finish-load", () => {
      if (loadFailed) return;
      loaded = true;
      retryUrl = undefined;
      retryDelay = 1000;
    });
    page.webContents.on("will-navigate", navigate);
    page.webContents.on("will-redirect", navigate);
    page.webContents.on("will-attach-webview", (event) => event.preventDefault());
    page.webContents.on("context-menu", (_event, params) => {
      const template = contextMenuTemplate(params, (text) => clipboard.writeText(text));
      if (template.length) Menu.buildFromTemplate(template).popup({ window: page });
    });
    page.webContents.on("before-input-event", (event, input) => {
      const step = tabStep(input);
      if (!step) return;
      event.preventDefault();
      page.webContents.send("qm:cycle-tab", step);
    });
    page.webContents.setWindowOpenHandler(({ url: destination }) => {
      if (!active()) return { action: "deny" };
      if (browserLoginUrl(destination, origin)) signIn(destination);
      else if (internalUrl(destination, origin)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 1100,
            height: 800,
            minWidth: 600,
            minHeight: 400,
            ...(process.platform === "darwin"
              ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 20, y: 20 } }
              : {}),
            webPreferences: {
              session,
              preload: path.join(directory, "workspace-preload.cjs"),
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
            },
          },
        };
      } else openExternal(destination);
      return { action: "deny" };
    });
    page.webContents.on("did-create-window", (child) => {
      children.add(child);
      child.on("closed", () => children.delete(child));
      configureNavigation(child);
    });
  };
  configureNavigation(window);
  window.on("close", (event) => {
    if (quitting || process.platform !== "darwin") return;
    event.preventDefault();
    if (!window.isFullScreen()) return window.hide();
    window.once("leave-full-screen", () => window.hide());
    window.setFullScreen(false);
  });
  window.on("closed", () => {
    stopComputer();
    for (const child of children) if (!child.isDestroyed()) child.destroy();
    if (mainWindow === window) mainWindow = undefined;
  });
  try {
    await window.loadURL(url);
  } catch (error) {
    if (window.isDestroyed() || handedOff || error.code === "ERR_ABORTED") return;
    await dialog.showMessageBox(window, {
      type: "error",
      message: "Could not connect to QM",
      detail:
        "Check that your instance is running and the URL is correct. You can retry with View → Reload or change the URL with QM → Change Instance.",
    });
    showSetup();
  }
}

async function start() {
  if (await offerMoveToApplications()) return;
  registerComputerPermissions();
  app.setAsDefaultProtocolClient("qm-desktop");
  const configPath = path.join(app.getPath("userData"), "instance.json");
  try {
    target = instanceUrl(JSON.parse(await readFile(configPath, "utf8")).url);
  } catch (error) {
    if (error.code !== "ENOENT") dialog.showErrorBox("QM settings could not be read", error.message);
  }
  if (process.env.QM_DESKTOP_URL) target = instanceUrl(process.env.QM_DESKTOP_URL);
  const saveInstance = async (url) => {
    await writeFile(`${configPath}.tmp`, JSON.stringify({ url }), { mode: 0o600 });
    await rename(`${configPath}.tmp`, configPath);
  };
  const handoff = await takeInstallHandoff(app.getPath("userData")).catch((error) => {
    console.error("QM install handoff could not be read", error);
    return undefined;
  });
  const known = target;
  if (handoff) {
    target = handoff.url;
    await saveInstance(target);
  }
  const fallbackWorkspace = await defaultWorkspace(app.getAppPath());
  const pagesReady = async () => {
    for (const page of workspaceWindows) {
      if (page.isDestroyed()) continue;
      const ready = await page.webContents.executeJavaScript(`(() => {
        const event = new CustomEvent("qm:prepare-update", { cancelable: true, detail: { ready: false } });
        return window.dispatchEvent(event) && event.detail.ready;
      })()`);
      if (!ready) return false;
    }
    return true;
  };
  let locked = false;
  const lockWindows = (value) => {
    if (locked === value) return;
    locked = value;
    for (const page of workspaceWindows) if (!page.isDestroyed()) page.setEnabled(!value);
  };
  const checkForUpdates = startUpdates(
    async () => {
      if (isRecording()) return false;
      if (!(await pagesReady())) return false;
      lockWindows(true);
      if (!(await pagesReady())) return false;
      for (const page of workspaceWindows) {
        if (page.isDestroyed()) continue;
        await page.webContents.executeJavaScript('window.dispatchEvent(new Event("pagehide"))');
        page.webContents.session.flushStorageData();
        await page.webContents.session.cookies.flushStore();
      }
      if (target) {
        const current = mainWindow?.webContents.getURL();
        await saveInstance(loginDestination(target, target, current));
      }
      return true;
    },
    () => lockWindows(false),
  );
  const assertSetup = (event) => {
    if (event.sender !== setupWindow?.webContents || event.senderFrame?.url !== setupUrl) {
      throw new Error("Untrusted settings request");
    }
  };
  const assertWorkspace = (event) => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      ![...workspaceWindows].some((page) => !page.isDestroyed() && page.webContents === event.sender) ||
      event.senderFrame !== event.sender.mainFrame ||
      !target ||
      event.senderFrame.origin !== new URL(target).origin
    ) {
      throw new Error("Untrusted workspace request");
    }
  };
  ipcMain.handle("qm:open-browser", async (event, value) => {
    assertWorkspace(event);
    if (typeof value !== "string") throw new Error("Untrusted browser request");
    const destination = new URL(value, target);
    if (
      destination.origin !== new URL(target).origin ||
      !externalUrl(destination.href) ||
      !["http:", "https:"].includes(destination.protocol)
    )
      throw new Error("Untrusted browser destination");
    await shell.openExternal(destination.href);
  });
  const deskOwner = (event, clientId) => {
    if (typeof clientId !== "string" || clientId.length !== 36) throw new Error("Invalid desktop client");
    return `${event.sender.id}:${clientId}`;
  };
  registerComputerRuntime(handleComputerReply);
  ipcMain.handle("qm:computer-stop", (event, clientId) => {
    assertWorkspace(event);
    stopComputer(deskOwner(event, clientId));
  });
  ipcMain.handle("qm:computer-call", (event, args, clientId, deadline) => {
    assertWorkspace(event);
    if (!Number.isFinite(deadline)) throw new Error("Invalid computer deadline");
    return callComputer(args, deskOwner(event, clientId), deadline);
  });
  ipcMain.handle("qm:meeting-start", (event) => {
    assertWorkspace(event);
    return startMeeting();
  });
  ipcMain.handle("qm:meeting-stop", (event, discard) => {
    assertWorkspace(event);
    return stopRecording(discard === true);
  });
  ipcMain.handle("qm:meeting-state", (event) => {
    assertWorkspace(event);
    return meetingState();
  });
  ipcMain.handle("qm:meeting-set-transcription-provider", (event, provider) => {
    assertWorkspace(event);
    return setTranscriptionProvider(provider);
  });
  ipcMain.handle("qm:computer-name", async (event) => {
    assertWorkspace(event);
    const { stdout } = await promisify(execFile)("scutil", ["--get", "ComputerName"]);
    return stdout.trim() || hostname();
  });
  ipcMain.handle("qm:current-instance", (event) => {
    assertSetup(event);
    return { url: target ?? fallbackWorkspace ?? "", status: loginStatus };
  });
  ipcMain.handle("qm:email-sign-in", async (event, email, address) => {
    assertSetup(event);
    if (typeof email !== "string" || email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return { error: "Enter your email address.", field: "email" };
    let workspace;
    try {
      workspace = typeof address === "string" && address ? instanceUrl(address) : (target ?? fallbackWorkspace);
    } catch (error) {
      return { error: error.message, field: "url" };
    }
    if (!workspace) return { error: "Enter your workspace address.", field: "url" };
    const origin = new URL(workspace).origin;
    const attempt = { ...createLogin(workspace), controller: new AbortController() };
    let response;
    try {
      response = await instanceSession(workspace).fetch(new URL("/auth/desktop/email", origin).href, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded", origin },
        body: new URLSearchParams({ email, challenge: attempt.challenge, state: attempt.state }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return { error: `Could not reach ${new URL(workspace).host}. Check the address and try again.`, field: "url" };
    }
    await saveInstance(workspace);
    target = workspace;
    if (response.status !== 202) {
      void beginBrowserSignIn(workspace);
      return { ok: true, browser: true };
    }
    pendingLogin?.controller.abort();
    pendingLogin = attempt;
    loginStatus = `Check ${email} for a link to sign in, and open it on this Mac.`;
    setupWindow?.webContents.send("qm:login-status", loginStatus);
    return { ok: true };
  });
  ipcMain.handle("qm:connect", async (event, value) => {
    assertSetup(event);
    try {
      const url = instanceUrl(value);
      await saveInstance(url);
      target = url;
      void showInstance(url);
      setupWindow.close();
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: "QM",
        submenu: [
          { role: "about" },
          { label: "Check for Updates", enabled: Boolean(checkForUpdates), click: checkForUpdates },
          {
            label: "Computer Access…",
            visible: process.platform === "darwin",
            click: () => {
              void showComputerPermissions().catch((error) => dialog.showErrorBox("Computer access", error.message));
            },
          },
          { label: "Change Instance…", accelerator: "CmdOrCtrl+,", click: showSetup },
          {
            label: "Open in Browser",
            click: () => {
              if (target) openExternal(target);
            },
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "File",
        submenu: [
          {
            label: "New Session",
            accelerator: "CmdOrCtrl+N",
            click: () => {
              const window = BrowserWindow.getFocusedWindow() ?? mainWindow;
              if (window && !window.isDestroyed() && workspaceWindows.has(window)) {
                window.show();
                window.webContents.send("qm:new-session");
              }
            },
          },
          ...meetingMenu(),
        ],
      },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          {
            label: "Back",
            accelerator: "Alt+Left",
            click: () => {
              const contents = BrowserWindow.getFocusedWindow()?.webContents;
              if (contents?.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
            },
          },
          {
            label: "Forward",
            accelerator: "Alt+Right",
            click: () => {
              const contents = BrowserWindow.getFocusedWindow()?.webContents;
              if (contents?.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
            },
          },
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    ]),
  );
  configureMeetings({
    request: instanceRequest,
    openNotes,
    publish: (state) => {
      for (const page of workspaceWindows) if (!page.isDestroyed()) page.webContents.send("qm:meeting-state", state);
    },
  });
  app.on("activate", () => {
    if (focusComputerPermissions()) return;
    if (setupWindow) setupWindow.show();
    else if (pendingLogin) showSetup();
    else if (mainWindow) mainWindow.show();
    else if (target) void showInstance(target);
    else showSetup();
  });
  const redeemed = handoff?.token !== undefined && (await redeemInstall(handoff));
  const signedIn = !handoff || redeemed || handoff.url === known;
  if (quitting) return;
  if (target && signedIn) await showInstance(target);
  else showSetup();
}

app.on("before-quit", (event) => {
  quitting = true;
  stopComputer();
  if (!isRecording()) return;
  event.preventDefault();
  void quitRecording().finally(() => app.quit());
});
autoUpdater.on("before-quit-for-update", () => {
  quitting = true;
});
app.on("window-all-closed", () => {
  stopComputer();
  if (process.platform !== "darwin") app.quit();
});
