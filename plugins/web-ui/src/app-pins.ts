import { html, nothing, render, type TemplateResult } from "lit";
import { AppWindow, CalendarDays, ListTodo, Pin, PinOff } from "lucide";
import { type ProjectIcon } from "./core-bridge";
import { api, ApiError } from "./core-fetch";
import { icon } from "./icons";
import { onCustomEmojiLoaded, projectIconTpl } from "./project-icon";
import { tip, hideTooltip } from "./tooltip";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import { trapDialogFocus, focusDialogCancel } from "./dialog-focus";
import type { AppView } from "./app-view";

const APP_DRAG_TYPE = "application/x-qm-app-id";
const PIN_DRAG_TYPE = "application/x-qm-pin-id";

export interface AppPinRow {
  id: string;
  appId?: string;
  seed?: string;
  title: string;
  position: number;
  state: "ok" | "archived" | "no_access" | "seed_pending";
  embeddable: boolean;
  manage: boolean;
  app?: AppView & { webUrl?: string; permission?: "read" | "write" };
}

interface PinList {
  limit: number;
  pins: AppPinRow[];
}

export const pinsState = {
  loaded: false,
  limit: 4,
  pins: [] as AppPinRow[],
  dropActive: false,
  reorderTarget: null as { id: string; after: boolean } | null,
  error: "",
};

const listeners = new Set<() => void>();
export function onPinsChange(fn: () => void): void {
  listeners.add(fn);
}
function emit(): void {
  for (const fn of listeners) fn();
}

function apply(list: PinList): AppPinRow[] {
  pinsState.loaded = true;
  pinsState.limit = list.limit;
  pinsState.pins = list.pins;
  pinsState.error = "";
  emit();
  return list.pins;
}

export async function refreshPins(): Promise<void> {
  try {
    apply(await api<PinList>("/api/app-pins"));
  } catch (cause) {
    reportHandledError("app_pins_refresh", cause);
  }
}

export function isPinned(appId: string): boolean {
  return pinsState.pins.some((pin) => pin.appId === appId);
}

export function findPin(id: string): AppPinRow | undefined {
  return pinsState.pins.find((pin) => pin.id === id || pin.appId === id);
}

export async function unpinApp(id: string): Promise<void> {
  apply(await api<PinList>(`/api/app-pins/${encodeURIComponent(id)}`, { method: "DELETE" }));
}

async function pinApp(appId: string, title: string): Promise<boolean> {
  try {
    apply(await api<PinList>(`/api/app-pins/${encodeURIComponent(appId)}`, { method: "PUT" }));
    return true;
  } catch (cause) {
    const body = cause instanceof ApiError ? (cause.body as Partial<PinList> & { error?: string }) : null;
    if (body?.error !== "pin_limit" || !body.pins) throw cause;
    apply({ limit: body.limit ?? pinsState.limit, pins: body.pins });
    openReplaceDialog(appId, title);
    return false;
  }
}

let replaceHost: HTMLElement | null = null;
let replaceTarget: { appId: string; title: string } | null = null;
let replaceBusy = false;
let replaceError = "";

function openReplaceDialog(appId: string, title: string): void {
  replaceTarget = { appId, title };
  replaceError = "";
  drawReplaceDialog();
  if (replaceHost) focusDialogCancel(replaceHost);
}

function closeReplaceDialog(): void {
  replaceTarget = null;
  drawReplaceDialog();
}

async function replacePin(pin: AppPinRow): Promise<void> {
  if (!replaceTarget || replaceBusy) return;
  replaceBusy = true;
  drawReplaceDialog();
  try {
    await unpinApp(pin.id);
    await pinApp(replaceTarget.appId, replaceTarget.title);
    replaceTarget = null;
  } catch (cause) {
    replaceError = errMessage(cause, "Couldn't replace that pin.");
  } finally {
    replaceBusy = false;
    drawReplaceDialog();
  }
}

function drawReplaceDialog(): void {
  if (!replaceHost) {
    replaceHost = document.createElement("div");
    replaceHost.className = "app-pin-dialog-host";
    document.body.appendChild(replaceHost);
  }
  const target = replaceTarget;
  render(
    target
      ? html`<div
          class="project-dialog-backdrop"
          @click=${(event: MouseEvent) => event.target === event.currentTarget && closeReplaceDialog()}
        >
          <div
            class="project-dialog app-pin-replace-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="app-pin-replace-title"
            @keydown=${(event: KeyboardEvent) => trapDialogFocus(event, closeReplaceDialog)}
          >
            <div class="project-dialog-head">
              <h2 id="app-pin-replace-title">Replace a pin with <bdi>${target.title}</bdi>?</h2>
            </div>
            <p>You can pin ${pinsState.limit} apps. Choose one to replace.</p>
            <ul class="app-pin-replace-list">
              ${pinsState.pins.map(
                (pin) =>
                  html`<li>
                    <span class="app-pin-replace-title" dir="auto">${pinGlyph(pin)}${pin.title}</span>
                    <button class="btn" type="button" ?disabled=${replaceBusy} @click=${() => void replacePin(pin)}>
                      Replace
                    </button>
                  </li>`,
              )}
            </ul>
            ${replaceError ? html`<div class="status" role="alert">${replaceError}</div>` : nothing}
            <div class="project-dialog-actions actions">
              <button class="btn" type="button" data-dialog-cancel @click=${closeReplaceDialog}>Cancel</button>
            </div>
          </div>
        </div>`
      : nothing,
    replaceHost,
  );
}

const SEED_GLYPHS = new Map([
  ["calendar", CalendarDays],
  ["todos", ListTodo],
]);

export function appGlyph(chosen: ProjectIcon | undefined, seed: string | null | undefined): TemplateResult {
  return projectIconTpl(chosen, 17) ?? icon(SEED_GLYPHS.get(seed ?? "") ?? AppWindow, 17);
}

function pinGlyph(pin: AppPinRow, monogram = false): TemplateResult {
  if (monogram && !pin.app?.icon && !SEED_GLYPHS.has(pin.seed ?? ""))
    return html`<b class="pin-monogram" aria-hidden="true">${[...pin.title.trim()][0]?.toUpperCase()}</b>`;
  return appGlyph(pin.app?.icon, pin.seed);
}

onCustomEmojiLoaded(emit);

function unavailableReason(pin: AppPinRow): string {
  if (pin.state === "no_access") return "You no longer have access to this app. Ask its owner to share it again.";
  if (pin.state === "archived")
    return pin.manage ? "Archived — restore it from Apps to use it again." : "Its owner archived this app.";
  return "";
}

let draggingPin: string | null = null;

function setReorderTarget(target: { id: string; after: boolean } | null): void {
  const now = pinsState.reorderTarget;
  if (now?.id === target?.id && now?.after === target?.after) return;
  pinsState.reorderTarget = target;
  emit();
}

function movedOrder(id: string, target: string, after: boolean): string[] {
  const ids = pinsState.pins.map((pin) => pin.id).filter((pinId) => pinId !== id);
  const at = ids.indexOf(target);
  if (at < 0) return pinsState.pins.map((pin) => pin.id);
  ids.splice(after ? at + 1 : at, 0, id);
  return ids;
}

async function reorderPins(order: string[]): Promise<void> {
  const before = pinsState.pins;
  if (order.join("\n") === before.map((pin) => pin.id).join("\n")) return;
  const byId = new Map(before.map((pin) => [pin.id, pin]));
  pinsState.pins = order.flatMap((id) => byId.get(id) ?? []);
  emit();
  try {
    apply(await api<PinList>("/api/app-pins", { method: "PUT", body: JSON.stringify({ order }) }));
  } catch (cause) {
    pinsState.pins = before;
    pinsState.error = errMessage(cause, "Couldn't reorder your pins.");
    emit();
  }
}

function pinReorderHandlers(pin: AppPinRow) {
  return {
    dragstart: (event: DragEvent) => {
      if (!event.dataTransfer) return;
      hideTooltip();
      draggingPin = pin.id;
      event.dataTransfer.setData(PIN_DRAG_TYPE, pin.id);
      event.dataTransfer.effectAllowed = "move";
    },
    dragover: (event: DragEvent) => {
      if (!draggingPin || !event.dataTransfer?.types.includes(PIN_DRAG_TYPE)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      setReorderTarget(
        pin.id === draggingPin ? null : { id: pin.id, after: event.clientY > rect.top + rect.height / 2 },
      );
    },
    drop: (event: DragEvent) => {
      if (!draggingPin || !event.dataTransfer?.types.includes(PIN_DRAG_TYPE)) return;
      event.preventDefault();
      const target = pinsState.reorderTarget;
      const moving = draggingPin;
      draggingPin = null;
      setReorderTarget(null);
      if (target) void reorderPins(movedOrder(moving, target.id, target.after));
    },
    dragend: () => {
      draggingPin = null;
      setReorderTarget(null);
    },
    keydown: (event: KeyboardEvent) => {
      if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
      const ids = pinsState.pins.map((p) => p.id);
      const at = ids.indexOf(pin.id);
      const to = event.key === "ArrowUp" ? at - 1 : at + 1;
      event.preventDefault();
      if (at < 0 || to < 0 || to >= ids.length) return;
      void reorderPins(movedOrder(pin.id, ids[to]!, to > at)).then(() =>
        document.querySelector<HTMLElement>(`.pinned-app-row[data-pin="${CSS.escape(pin.id)}"]`)?.focus(),
      );
    },
  };
}

export function pinnedRows(opts: { activeId: string | null; collapsed: boolean; botRail?: boolean }): TemplateResult {
  const target = pinsState.reorderTarget;
  return html`${pinsState.pins.map((pin) => {
    const reason = unavailableReason(pin);
    const reorder = pinReorderHandlers(pin);
    const drop = target?.id === pin.id ? `pin-drop-${target.after ? "after" : "before"}` : "";
    return html`<a
      class="navrow pinned-app-row ${opts.activeId === pin.id ? "active" : ""} ${reason ? "pinned-unavailable" : ""} ${drop}"
      href=${deepLinkPath(UI_BASE, "app", null, null, pin.id)}
      data-pin=${pin.id}
      aria-label=${pin.title}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
      draggable="true"
      @dragstart=${reorder.dragstart}
      @dragover=${reorder.dragover}
      @drop=${reorder.drop}
      @dragend=${reorder.dragend}
      @keydown=${reorder.keydown}
      ${tip(reason || (opts.collapsed ? pin.title : ""))}
    >
      ${pinGlyph(pin, opts.botRail)}<span class="pinned-app-name" dir="auto">${pin.title}</span>
      ${pinButton(pin.id, pin.title)}
    </a>`;
  })}${pinsState.error ? html`<div class="status pinned-app-error" role="alert">${pinsState.error}</div>` : nothing}`;
}

async function togglePin(id: string, title: string): Promise<void> {
  hideTooltip();
  const pin = findPin(id);
  try {
    if (pin) await unpinApp(pin.id);
    else await pinApp(id, title);
  } catch (cause) {
    pinsState.error = errMessage(cause, pin ? "Couldn't unpin that app." : "Couldn't pin that app.");
    emit();
  }
}

export function pinToggleButton(opts: {
  pinned: boolean;
  busy?: boolean;
  ariaLabel: string;
  tooltip: string;
  onClick: () => void;
}): TemplateResult {
  return html`<button
    class="pin-btn ${opts.pinned ? "pinned" : ""}"
    type="button"
    draggable="false"
    aria-label=${opts.ariaLabel}
    aria-pressed=${opts.pinned ? "true" : "false"}
    ?disabled=${Boolean(opts.busy)}
    ${tip(opts.tooltip)}
    @click=${(event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      hideTooltip();
      opts.onClick();
    }}
  >
    ${
      opts.pinned
        ? html`<span class="pin-on">${icon(Pin, 14)}</span><span class="pin-off">${icon(PinOff, 14)}</span>`
        : icon(Pin, 14)
    }
  </button>`;
}

export function pinButton(id: string, title: string): TemplateResult {
  const pinned = Boolean(findPin(id));
  return pinToggleButton({
    pinned,
    ariaLabel: pinned ? `Unpin ${title}` : `Pin ${title} to sidebar`,
    tooltip: pinned ? "Unpin" : "Pin to sidebar",
    onClick: () => void togglePin(id, title),
  });
}

function draggingApp(event: DragEvent): boolean {
  return Boolean(event.dataTransfer?.types.includes(APP_DRAG_TYPE));
}

export function pinDropHandlers() {
  const setActive = (on: boolean) => {
    if (pinsState.dropActive === on) return;
    pinsState.dropActive = on;
    emit();
  };
  return {
    dragover: (event: DragEvent) => {
      if (!draggingApp(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = "link";
      setActive(true);
    },
    dragleave: (event: DragEvent) => {
      const nav = event.currentTarget as HTMLElement;
      if (!nav.contains(event.relatedTarget as Node | null)) setActive(false);
    },
    drop: (event: DragEvent) => {
      if (!draggingApp(event)) return;
      event.preventDefault();
      setActive(false);
      const [appId, title] = (event.dataTransfer!.getData(APP_DRAG_TYPE) || "").split("\n");
      if (appId && !isPinned(appId)) void togglePin(appId, title || appId);
    },
  };
}

export function startAppDrag(event: DragEvent, app: { id: string; title: string }): void {
  if (!event.dataTransfer) return;
  event.dataTransfer.setData(APP_DRAG_TYPE, `${app.id}\n${app.title}`);
  event.dataTransfer.setData("text/plain", app.title);
  event.dataTransfer.effectAllowed = "link";
}
