import { app, BrowserWindow, dialog, ipcMain, powerMonitor, session } from "electron";
import { fileURLToPath } from "node:url";
import { desk } from "./desk.mjs";
import { actionFor, deskAction } from "./live-actions.mjs";

const page = new URL("./live.html", import.meta.url);
let panel;
let services;
let opening;

function close() {
  opening = undefined;
  panel?.destroy();
}

async function open(stopComputer) {
  if (panel) return panel.show();
  const current = services;
  const check = (opening = current.voiceOn());
  const allowed = await check;
  if (opening !== check || services !== current || panel) return;
  opening = undefined;
  if (!allowed) throw new Error("Live Control needs voice access in this workspace.");
  stopComputer();
  const { request, microphone, onReply } = current;
  const isolated = session.fromPartition("qm-live-control");
  const window = (panel = new BrowserWindow({
    title: "Live Control",
    width: 402,
    height: 420,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    alwaysOnTop: true,
    backgroundColor: "#f7f6f2",
    webPreferences: {
      session: isolated,
      preload: fileURLToPath(new URL("./live-preload.cjs", import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  }));
  const controller = new AbortController();
  const trusted = (sender) => panel === window && sender === window.webContents && sender.getURL() === page.href;
  isolated.setPermissionCheckHandler(
    (sender, permission, _origin, details) =>
      trusted(sender) && permission === "media" && details.mediaType === "audio",
  );
  isolated.setPermissionRequestHandler((sender, permission, callback, details) => {
    if (!trusted(sender) || permission !== "media" || details.mediaTypes?.join() !== "audio") return callback(false);
    void microphone().then(
      (allowed) => callback(allowed && trusted(sender)),
      (error) => {
        console.error("Live Control microphone access failed", error);
        callback(false);
      },
    );
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.once("did-finish-load", () => window.webContents.on("did-start-navigation", close));
  window.webContents.on("render-process-gone", close);
  window.webContents.on("unresponsive", close);
  window.once("hide", close);
  app.on("hide", close);
  powerMonitor.on("lock-screen", close);
  powerMonitor.on("suspend", close);
  window.once("closed", () => {
    panel = undefined;
    controller.abort();
    desk.stop();
    ipcMain.removeHandler("qm:live");
    app.off("hide", close);
    powerMonitor.off("lock-screen", close);
    powerMonitor.off("suspend", close);
    isolated.setPermissionRequestHandler(null);
    isolated.setPermissionCheckHandler(null);
  });
  const dispatch = controlSession(window, controller.signal, request, onReply);
  ipcMain.handle("qm:live", (event, op, data) => {
    if (!trusted(event.sender) || event.senderFrame !== window.webContents.mainFrame)
      throw new Error("Untrusted Live Control request");
    if (op === "failed" && typeof data === "string") {
      close();
      return dialog.showErrorBox("Live Control ended", data);
    }
    return dispatch(op, data);
  });
  try {
    await window.loadURL(page.href);
  } catch (error) {
    if (window === panel) close();
    throw error;
  }
}

function controlSession(window, signal, request, onReply) {
  let apps, selected, windows, target, observation;
  let generation = 0;
  let busy = false;
  const run = async (cmd) => {
    const expected = generation;
    busy = true;
    try {
      const result = await desk.request(cmd, window).then(onReply);
      if (signal.aborted || expected !== generation) throw new Error("Live action interrupted");
      if (result.type === "error") throw new Error(result.message);
      return result;
    } finally {
      if (generation === expected) busy = false;
    }
  };
  return async (op, data) => {
    if (op === "interrupt") {
      generation++;
      observation = undefined;
      if (busy) desk.stop();
      busy = false;
      return;
    }
    if (busy) throw new Error("Live action still running");
    if (!target && op === "apps") {
      apps = (await run({ type: "apps" })).apps.filter(
        (a) => a.pid !== process.pid && a.bundle_id && a.bundle_id !== "com.qm.desktop",
      );
      return apps.map(({ name, bundle_id }) => `${name} · ${bundle_id}`);
    }
    if (!target && op === "windows" && Number.isInteger(data) && apps?.[data]) {
      selected = apps[data];
      windows = (await run({ type: "windows", app: selected.bundle_id })).windows.filter((w) => !w.minimized && w.id);
      return windows.map((w) => w.title || `Window ${w.id}`);
    }
    if (
      !target &&
      op === "connect" &&
      Number.isInteger(data.index) &&
      windows?.[data.index] &&
      typeof data.sdp === "string" &&
      data.sdp.startsWith("v=0")
    ) {
      target = { app: selected.bundle_id, window: windows[data.index].id };
      const response = await request("/api/voice/control", "POST", signal, "application/json", { sdp: data.sdp });
      const answer = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(
          `Live Control (${response.status}): ${answer.message ?? answer.error ?? "Check sign-in and voice access."}`,
        );
      if (typeof answer.sdp !== "string" || !answer.sdp.startsWith("v=0"))
        throw new Error("Invalid Live Control answer");
      return answer.sdp;
    }
    if (!target || op !== "step") throw new Error("Select a window first");
    const expected = generation;
    const previous = observation;
    observation = undefined;
    if (data) {
      if (!previous || !window.isFocused()) throw new Error("Focus Live Control and try again");
      const action = deskAction(actionFor(data.name, data.args), previous);
      const reply = await run({ type: "act", ...target, actions: [action], observe: false });
      if (reply.failure || reply.completed !== 1)
        throw new Error(reply.message ?? reply.failure?.message ?? "Action failed");
    }
    if (expected !== generation || signal.aborted) throw new Error("Live action interrupted");
    const next = await run({ type: "observe", ...target, screenshot: true, tree: false });
    if (
      next.pid !== selected.pid ||
      next.bundle_id !== target.app ||
      next.window_id !== target.window ||
      !next.screenshot
    )
      throw new Error(next.screenshot_error ?? "Selected window changed. Start Live Control again.");
    observation = next;
    return next.screenshot.png_base64;
  };
}

export const liveWindow = {
  configure(request, microphone, onReply, voiceOn) {
    services = { request, microphone, onReply, voiceOn };
  },
  open,
  close,
  active: () => Boolean(panel),
};
