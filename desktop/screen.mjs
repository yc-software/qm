import { app, Menu, Notification } from "electron";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { startScreenRecorder } from "./desk.mjs";
import { openScreenStore } from "./screen-store.mjs";

const SYNC_INTERVAL_MS = 15_000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const SYNC_BATCH_SIZE = 50;

let request;
let featureEnabled = false;
let recording = false;
let syncText = false;
let pausedUntil = 0;
let locked = false;
let store;
let stopProcess;
let syncTimer;
let pruneTimer;
let pauseTimer;
let syncing = false;
let checks = 0;
const notices = new Set();

const dataDir = () => path.join(app.getPath("userData"), "screen");
const settingsPath = () => path.join(app.getPath("userData"), "screen.json");

function notify(title, body) {
  const notification = new Notification({ title, body });
  notices.add(notification);
  notification.on("close", () => notices.delete(notification));
  notification.show();
}

function isPaused(now = Date.now()) {
  return locked || pausedUntil > now;
}

function render() {
  for (const item of screenMenu()) {
    const live = Menu.getApplicationMenu?.()?.getMenuItemById(item.id);
    if (live) {
      Object.assign(live, {
        visible: item.visible,
        enabled: item.enabled,
        ...(item.label && { label: item.label }),
        ...("checked" in item && { checked: item.checked }),
      });
    }
  }
}

async function saveSettings(change) {
  ({ recording, syncText } = { recording, syncText, ...change });
  try {
    await mkdir(path.dirname(settingsPath()), { recursive: true });
    await writeFile(`${settingsPath()}.tmp`, JSON.stringify({ recording, syncText }));
    await rename(`${settingsPath()}.tmp`, settingsPath());
  } catch (error) {
    notify("Screen setting not saved", error.message);
  }
  syncProcessState();
  render();
}

function ensureStore() {
  if (!store) store = openScreenStore(dataDir());
  return store;
}

function handleFrame(frame) {
  if (!recording || isPaused()) return;
  try {
    ensureStore().insert({
      capturedAt: frame.ts_ms,
      appName: frame.app,
      bundleId: frame.bundle_id ?? null,
      windowTitle: frame.window ?? null,
      browserUrl: frame.url ?? null,
      textContent: [frame.a11y_text, frame.ocr_text].filter(Boolean).join("\n"),
      source: frame.ocr_text ? "ocr" : "a11y",
      jpegPath: frame.jpeg_path ?? null,
      contentHash: frame.content_hash,
    });
  } catch (error) {
    console.error("Screen frame store failed", error);
  }
}

async function flushSync() {
  if (!featureEnabled || !syncText || !request || syncing) return;
  syncing = true;
  try {
    const localStore = ensureStore();
    const batch = localStore.unsynced(SYNC_BATCH_SIZE);
    if (!batch.length) return;
    const response = await request("POST", "/api/screen/events", {
      events: batch.map((f) => ({
        id: f.id,
        capturedAt: f.capturedAt,
        appName: f.appName,
        bundleId: f.bundleId,
        windowTitle: f.windowTitle,
        browserUrl: f.browserUrl,
        textContent: f.textContent,
        source: f.source,
        contentHash: f.contentHash,
      })),
    });
    if (response.ok) {
      localStore.markSynced(
        batch.map((f) => f.id),
        Date.now(),
      );
    }
  } catch (error) {
    console.error("Screen sync failed", error);
  } finally {
    syncing = false;
  }
}

function syncProcessState() {
  const shouldRun = process.platform === "darwin" && featureEnabled && recording && !isPaused();
  if (shouldRun && !stopProcess) {
    const snapshotsDir = path.join(dataDir(), "snapshots");
    stopProcess = startScreenRecorder({ snapshotsDir }, handleFrame, () => {
      stopProcess = undefined;
    });
  } else if (!shouldRun && stopProcess) {
    stopProcess();
    stopProcess = undefined;
  }
  if (featureEnabled && syncText && !syncTimer) {
    syncTimer = setInterval(() => void flushSync(), SYNC_INTERVAL_MS);
    void flushSync();
  } else if ((!featureEnabled || !syncText) && syncTimer) {
    clearInterval(syncTimer);
    syncTimer = undefined;
  }
  if (featureEnabled && recording && !pruneTimer) {
    pruneTimer = setInterval(() => {
      try {
        ensureStore().prune();
      } catch (error) {
        console.error("Screen prune failed", error);
      }
    }, PRUNE_INTERVAL_MS);
  } else if ((!featureEnabled || !recording) && pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = undefined;
  }
}

async function clearHistory(sinceMs) {
  try {
    ensureStore().deleteSince(sinceMs);
    if (syncText && request) {
      const qs = sinceMs !== undefined ? `?since=${Math.floor(sinceMs)}` : "";
      await request("DELETE", `/api/screen/events${qs}`);
    }
    notify(
      "Screen history deleted",
      sinceMs ? "Removed the last hour of screen history." : "Removed all screen history.",
    );
  } catch (error) {
    notify("Could not delete screen history", error.message);
  }
}

export function screenMenu() {
  const visible = process.platform === "darwin" && featureEnabled;
  const active = recording && !isPaused();
  return [
    { id: "screen-sep", type: "separator", visible },
    {
      id: "screen-toggle",
      label: active ? "Pause Screen Recording" : "Start Screen Recording",
      visible,
      enabled: visible,
      click: () => {
        pausedUntil = 0;
        clearTimeout(pauseTimer);
        pauseTimer = undefined;
        void saveSettings({ recording: !active });
      },
    },
    {
      id: "screen-pause-hour",
      label: "Pause Screen Recording for 1 Hour",
      visible,
      enabled: visible && active,
      click: () => {
        pausedUntil = Date.now() + ONE_HOUR_MS;
        clearTimeout(pauseTimer);
        pauseTimer = setTimeout(() => {
          pausedUntil = 0;
          syncProcessState();
          render();
        }, ONE_HOUR_MS);
        syncProcessState();
        render();
      },
    },
    {
      id: "screen-sync",
      label: "Sync Screen Text to QM",
      type: "checkbox",
      checked: syncText,
      visible,
      enabled: visible,
      click: (item) => void saveSettings({ syncText: item.checked }),
    },
    {
      id: "screen-delete-hour",
      label: "Delete Last Hour of Screen History",
      visible,
      enabled: visible,
      click: () => void clearHistory(Date.now() - ONE_HOUR_MS),
    },
    {
      id: "screen-delete-all",
      label: "Delete All Screen History",
      visible,
      enabled: visible,
      click: () => void clearHistory(undefined),
    },
  ];
}

export function setupScreen(options) {
  ({ request } = options);
  void readFile(settingsPath(), "utf8")
    .then((raw) => {
      const saved = JSON.parse(raw);
      recording = saved.recording === true;
      syncText = saved.syncText === true;
      syncProcessState();
      render();
    })
    .catch(() => {});
}

export async function checkScreenAccess() {
  if (!request) return false;
  const check = ++checks;
  try {
    const response = await request("GET", "/api/screen");
    if (check !== checks) return featureEnabled;
    featureEnabled = response.ok && response.body?.enabled === true;
  } catch {
    if (check !== checks) return featureEnabled;
    featureEnabled = false;
  }
  syncProcessState();
  render();
  return featureEnabled;
}

export function pauseScreenOnLock() {
  locked = true;
  syncProcessState();
  render();
}

export function resumeScreenOnUnlock() {
  locked = false;
  syncProcessState();
  render();
}

export function stopScreen() {
  clearTimeout(pauseTimer);
  pauseTimer = undefined;
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = undefined;
  }
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = undefined;
  }
  if (stopProcess) {
    stopProcess();
    stopProcess = undefined;
  }
  if (store) {
    store.close();
    store = undefined;
  }
}
