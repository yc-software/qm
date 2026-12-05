import type { SerializedDockview } from "dockview-core";
import { swallow, swallowAs } from "../../chassis/src/errors.ts";
import { fetchUiState, putUiState, type UiStateRecord } from "./core-bridge";
import { MAX_PANES } from "./split-layout";

const STORE_KEY = "web-ui:split-canvas:v1";
const REMOTE_STATE_KEY = "split-canvas";

interface SavedCanvas {
  v: 2;
  active: boolean;
  layout: SerializedDockview | null;
  updatedAt: number;
}

let savedAt = 0;
let unsent: SavedCanvas | null = null;
let sendTimer: number | null = null;

export function saveCanvas(active: boolean, layout: SerializedDockview | null): void {
  savedAt = Date.now();
  unsent = { v: 2, active, layout, updatedAt: savedAt };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(unsent));
  } catch (e) {
    swallow("web-ui: persist split layout", e);
  }
  if (sendTimer !== null) window.clearTimeout(sendTimer);
  sendTimer = window.setTimeout(() => sendCanvas(), 400);
}

export function sendCanvas(init?: RequestInit): void {
  if (sendTimer !== null) window.clearTimeout(sendTimer);
  sendTimer = null;
  const saved = unsent;
  unsent = null;
  if (!saved) return;
  void putUiState(REMOTE_STATE_KEY, saved, saved.updatedAt, init).catch(
    swallowAs("web-ui: sync split layout", undefined),
  );
}

function restorableLayout(raw: unknown): SerializedDockview | null {
  if (!raw || typeof raw !== "object") return null;
  const saved = raw as Partial<SavedCanvas>;
  if (typeof saved.updatedAt === "number") savedAt = saved.updatedAt;
  if (saved.v !== 2 || saved.active !== true || !saved.layout || typeof saved.layout !== "object") return null;
  const panels = (saved.layout as { panels?: unknown }).panels;
  const count = panels && typeof panels === "object" ? Object.keys(panels).length : 0;
  return count >= 1 && count <= MAX_PANES ? saved.layout : null;
}

export function savedLayout(): SerializedDockview | null {
  try {
    return restorableLayout(JSON.parse(localStorage.getItem(STORE_KEY) ?? "null"));
  } catch {
    return null;
  }
}

export function fetchRemoteSplit(timeoutMs = 2000): Promise<UiStateRecord | null> {
  return Promise.race([
    fetchUiState(REMOTE_STATE_KEY).catch(swallowAs("web-ui: fetch synced split layout", null)),
    new Promise<null>((resolve) => window.setTimeout(() => resolve(null), timeoutMs)),
  ]);
}

export async function newerRemoteLayout(
  pending: Promise<UiStateRecord | null>,
): Promise<{ layout: SerializedDockview | null } | null> {
  const rec = await pending;
  if (!rec || typeof rec !== "object") return null;
  const at = typeof rec.updatedAt === "number" ? rec.updatedAt : 0;
  if (!rec.value || typeof rec.value !== "object" || at <= savedAt) return null;
  const layout = restorableLayout(rec.value);
  savedAt = at;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...rec.value, updatedAt: at }));
  } catch (e) {
    swallow("web-ui: cache synced split layout", e);
  }
  return { layout };
}
