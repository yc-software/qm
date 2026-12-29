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
import { execFile } from "node:child_process";
import { hostname } from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { callComputer, registerComputerRuntime, stopComputer } from "./runtime.mjs";
import { liveWindow } from "./live-window.mjs";
import { installationProver } from "./installation.mjs";
import {
  registerComputerPermissions,
  showComputerPermissions,
  focusComputerPermissions,
  requestPermission,
  permissionNames,
} from "./permissions.mjs";
import { createLogin, loginCallback } from "./login.mjs";
import {
  readInstance,
  redeem,
  redeemInstall,
  rememberWorkspace,
  saveInstance,
  takeInstallHandoff,
  workspaceOrigin,
} from "./install.mjs";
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
let savedUrl;
let workspaces = [];
const workspaceDetails = new Map();
let pendingCompany;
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

function showSetup(adding = false) {
  if (setupWindow) {
    if (setupWindow.adding !== adding) {
      setupWindow.adding = adding;
      void setupWindow.loadURL(setupUrl);
    }
    return setupWindow.show();
  }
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
  setupWindow.adding = adding;
  setupWindow.on("closed", () => {
    setupWindow = undefined;
    pendingLogin?.controller.abort();
    pendingLogin = undefined;
    loginStatus = "";
  });
  setupWindow.loadURL(setupUrl);
}

async function handleComputerReply(reply) {
  const failure = [reply, reply.failure, reply.observation_failure].find(
    (candidate) => candidate?.code === "permission_missing",
  );
  if (!failure) return reply;
  const name = permissionNames[failure.permission];
  const outcome = await requestPermission(failure.permission).catch((error) => {
    console.error("Computer permission prompt failed:", error.message);
    return "unknown";
  });
  const after = "Actions may already have completed; inspect the completion count and observe before retrying.";
  const manual = `the person can turn it on from the QM menu > Computer Access…`;
  const message = {
    granted: `${name} is now allowed. Retry the request.`,
    prompted: `macOS asked the person to allow ${name} for QM. Wait for them to allow it, then retry; if macOS asks them to reopen QM, they need to do that first.`,
    declined: `${name} is still off for QM and macOS won't ask again; ${manual}.`,
    unknown: `QM is missing a computer permission; ${manual}.`,
  }[name ? outcome : "unknown"];
  return { ...reply, message: `${message} ${after}` };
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

function instanceConfig() {
  return path.join(app.getPath("userData"), "instance.json");
}

function persistInstance(url) {
  savedUrl = url;
  workspaces = rememberWorkspace(workspaces, url);
  return saveInstance(instanceConfig(), url, pendingCompany, workspaces);
}

async function pagesReady() {
  for (const page of workspaceWindows) {
    if (page.isDestroyed()) continue;
    const ready = await page.webContents.executeJavaScript(`(() => {
      const event = new CustomEvent("qm:prepare-update", { cancelable: true, detail: { ready: false } });
      return window.dispatchEvent(event) && event.detail.ready;
    })()`);
    if (!ready) return false;
  }
  return true;
}

async function savePages() {
  for (const page of workspaceWindows) {
    if (page.isDestroyed()) continue;
    await page.webContents.executeJavaScript('window.dispatchEvent(new Event("pagehide"))');
    page.webContents.session.flushStorageData();
    await page.webContents.session.cookies.flushStore();
  }
}

async function switchWorkspace(url) {
  if (isRecording()) throw new Error("Stop the meeting recording before switching workspaces.");
  if (liveWindow.active()) throw new Error("End Live Control before switching workspaces.");
  if (!(await pagesReady())) throw new Error("QM is still saving your work. Try again in a moment.");
  await savePages();
  pendingCompany = undefined;
  await persistInstance(url);
  target = url;
  for (const page of workspaceWindows) if (page !== mainWindow && !page.isDestroyed()) page.destroy();
  void showInstance(url);
}

function currentOrigin() {
  return target ? workspaceOrigin(target) : undefined;
}

function listedWorkspaces() {
  return target ? rememberWorkspace(workspaces, target) : workspaces;
}

async function describeWorkspace(origin) {
  const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  try {
    const response = await instanceSession(origin).fetch(new URL("/me", origin).href, {
      redirect: "error",
      credentials: "include",
      headers: { origin, "x-qm-client": "desktop" },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 401 || response.status === 403) return { status: "signed-out" };
    if (!response.ok) return { status: "unreachable" };
    const me = await response.json();
    return { status: "signed-in", name: text(me.companyName), user: text(me.displayName) ?? text(me.user) };
  } catch {
    return { status: "unreachable" };
  }
}

function refreshWorkspaceDetails() {
  return Promise.all(
    listedWorkspaces().map(async (origin) => workspaceDetails.set(origin, await describeWorkspace(origin))),
  );
}

function workspaceLabels(origin) {
  const host = new URL(origin).host;
  const details = workspaceDetails.get(origin);
  const note = { "signed-out": "Signed out", unreachable: "Can't reach" }[details?.status];
  return {
    label: details?.name ?? host,
    sublabel: [details?.user, host, note].filter(Boolean).join(" · "),
  };
}

async function chooseWorkspace(origin) {
  if (origin === currentOrigin()) return;
  try {
    await switchWorkspace(origin);
  } catch (error) {
    await dialog.showMessageBox({ type: "info", message: "Can't switch workspaces yet", detail: error.message });
  }
}

async function removeWorkspace(origin) {
  const { label } = workspaceLabels(origin);
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: `Remove ${label} from this Mac?`,
    detail: "QM signs you out of it here. You can add it again any time.",
    buttons: ["Remove", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0 || !workspaces.includes(origin) || origin === currentOrigin()) return;
  if (pendingLogin && workspaceOrigin(pendingLogin.instance) === origin) {
    pendingLogin.controller.abort();
    pendingLogin = undefined;
  }
  const session = instanceSession(origin);
  await session
    .fetch(new URL("/signout", origin).href, {
      method: "POST",
      redirect: "error",
      credentials: "include",
      headers: { origin, "x-qm-client": "desktop" },
      signal: AbortSignal.timeout(5_000),
    })
    .catch(() => undefined);
  await session.clearStorageData();
  workspaceDetails.delete(origin);
  workspaces = workspaces.filter((entry) => entry !== origin);
  await saveInstance(instanceConfig(), savedUrl, pendingCompany, workspaces);
}

async function workspaceMenu(signOut) {
  const refreshed = refreshWorkspaceDetails();
  if (listedWorkspaces().some((origin) => !workspaceDetails.has(origin)))
    await Promise.race([refreshed, new Promise((resolve) => setTimeout(resolve, 700))]);
  const current = currentOrigin();
  const saved = savedUrl && workspaceOrigin(savedUrl);
  const removable = workspaces.filter((origin) => origin !== current && origin !== saved);
  return Menu.buildFromTemplate([
    ...listedWorkspaces().map((origin) => ({
      ...workspaceLabels(origin),
      type: "checkbox",
      checked: origin === current,
      click: () => void chooseWorkspace(origin),
    })),
    { type: "separator" },
    { label: "Add Workspace…", click: () => showSetup(true) },
    ...(removable.length
      ? [
          {
            label: "Remove Workspace",
            submenu: removable.map((origin) => ({
              label: workspaceLabels(origin).label,
              click: () => void removeWorkspace(origin),
            })),
          },
        ]
      : []),
    ...(signOut ? [{ type: "separator" }, { label: "Sign Out", click: signOut }] : []),
  ]);
}

async function companySignedIn(url) {
  if (!pendingCompany) return;
  pendingCompany = undefined;
  await persistInstance(url);
}

function instanceSession(url) {
  return electronSession.fromPartition(`persist:qm-${new URL(url).origin}`);
}

async function beginBrowserSignIn(url, loginUrl) {
  if (pendingLogin?.instance === url) return;
  pendingLogin?.controller.abort();
  const named = pendingCompany && target && new URL(target).origin === new URL(url).origin ? pendingCompany : undefined;
  const attempt = { ...createLogin(url, Date.now(), loginUrl, named), controller: new AbortController() };
  pendingLogin = attempt;
  loginStatus = "Finish signing in in your browser. This window will open your workspace when you're done.";
  showSetup();
  mainWindow?.destroy();
  setupWindow.webContents.send("qm:login-status", loginStatus);
  try {
    await shell.openExternal(attempt.url);
  } catch (error) {
    if (pendingLogin !== attempt) return;
    console.error("QM desktop could not open the browser for sign-in", error);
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
    const response = await redeem(
      instanceSession(attempt.instance),
      attempt.instance,
      { code, verifier: attempt.verifier, state: attempt.state },
      attempt.controller.signal,
    );
    if (pendingLogin !== attempt) return;
    if (!response.ok) throw new Error("Sign-in could not be completed. Please connect again to get a fresh link.");
    await instanceSession(attempt.instance).cookies.flushStore();
    if (pendingLogin !== attempt) return;
    pendingLogin = undefined;
    await companySignedIn(target ?? attempt.instance);
    loginStatus = "";
    void showInstance(attempt.instance);
    setupWindow?.close();
  } catch (error) {
    if (pendingLogin !== attempt) return;
    console.error("QM desktop sign-in failed", error);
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
  const liveItem = process.platform === "darwin" ? Menu.getApplicationMenu().getMenuItemById("live-control") : null;
  let permissionCheck;
  const disableLive = () => {
    permissionCheck = undefined;
    if (liveItem && mainWindow === window) liveItem.enabled = false;
  };
  disableLive();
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
  liveWindow.configure(instanceRequest, microphone, handleComputerReply, voiceOn);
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
      if (page === window) disableLive();
      liveWindow.close();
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
        if (page === window) disableLive();
        liveWindow.close();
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
      if (page === window && liveItem) {
        const check = (permissionCheck = voiceOn());
        void check.then((enabled) => {
          if (window === mainWindow && permissionCheck === check) liveItem.enabled = enabled;
        });
      }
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
    disableLive();
    liveWindow.close();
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
  try {
    ({ url: target, pendingCompany, workspaces } = await readInstance(instanceConfig()));
    savedUrl = target;
  } catch (error) {
    if (error.code !== "ENOENT") dialog.showErrorBox("QM settings could not be read", error.message);
  }
  if (process.env.QM_DESKTOP_URL) {
    target = instanceUrl(process.env.QM_DESKTOP_URL);
    pendingCompany = undefined;
  }
  const handoff = await takeInstallHandoff(app.getPath("userData")).catch((error) => {
    console.error("QM install handoff could not be read", error);
    return undefined;
  });
  const known = target;
  if (handoff) {
    target = handoff.url;
    pendingCompany = handoff.company;
    await persistInstance(target);
  }
  const redeemed = handoff?.token !== undefined && (await redeemInstall(instanceSession(handoff.url), handoff));
  if (redeemed) await companySignedIn(handoff.url);
  const signedIn = redeemed || (!pendingCompany && (!handoff || handoff.url === known));
  let locked = false;
  const lockWindows = (value) => {
    if (locked === value) return;
    locked = value;
    for (const page of workspaceWindows) if (!page.isDestroyed()) page.setEnabled(!value);
  };
  const checkForUpdates = startUpdates(
    async () => {
      if (isRecording() || liveWindow.active()) return false;
      if (!(await pagesReady())) return false;
      lockWindows(true);
      if (!(await pagesReady())) return false;
      await savePages();
      if (target) {
        const current = mainWindow?.webContents.getURL();
        await persistInstance(loginDestination(target, target, current));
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
    if (liveWindow.active()) throw new Error("End Live Control before starting a desktop turn.");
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
  const proveInstallation = installationProver(path.join(app.getPath("userData"), "installation-key"));
  ipcMain.handle("qm:computer-prove", (event, route) => {
    assertWorkspace(event);
    const url = typeof route === "string" && route.startsWith("/") ? new URL(route, target) : undefined;
    if (url?.origin !== new URL(target).origin) throw new Error("Invalid installation proof request");
    return proveInstallation(url.href);
  });
  ipcMain.handle("qm:current-instance", (event) => {
    assertSetup(event);
    return { url: setupWindow.adding ? "" : (target ?? ""), status: loginStatus };
  });
  ipcMain.handle("qm:account-menu", async (event, point) => {
    assertWorkspace(event);
    const page = mainWindow;
    const at = (value) => (Number.isFinite(value) ? Math.round(value) : undefined);
    const menu = await workspaceMenu(() => {
      if (!page.isDestroyed()) page.webContents.send("qm:sign-out");
    });
    if (page.isDestroyed()) return;
    menu.popup({ window: page, x: at(point?.x), y: at(point?.y) });
  });
  ipcMain.handle("qm:continue", (event) => {
    assertSetup(event);
    if (!target) return { error: "Enter your workspace address." };
    void beginBrowserSignIn(target);
    return { ok: true };
  });
  ipcMain.handle("qm:connect", async (event, value) => {
    assertSetup(event);
    try {
      await switchWorkspace(instanceUrl(value));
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
          {
            id: "live-control",
            label: "Live Control…",
            enabled: false,
            visible: process.platform === "darwin",
            click: () => {
              if (!mainWindow) return showSetup();
              void liveWindow.open(stopComputer).catch((error) => dialog.showErrorBox("Live Control", error.message));
            },
          },
          {
            label: "Switch Workspace…",
            accelerator: "CmdOrCtrl+Shift+O",
            click: () => void workspaceMenu().then((menu) => menu.popup()),
          },
          { label: "Change Instance…", accelerator: "CmdOrCtrl+,", click: () => showSetup() },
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
    else if (target && !pendingCompany) void showInstance(target);
    else showSetup();
  });
  if (quitting) return;
  if (target && signedIn) await showInstance(target);
  else showSetup();
}

app.on("before-quit", (event) => {
  quitting = true;
  liveWindow.close();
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
