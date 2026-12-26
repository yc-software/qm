import { swallow } from "../../chassis/src/errors";
import { reducedMotion, VIEWER_EASE } from "./viewer-shell";

const FRAME_KEY = "web-ui:app-chat-frame:";
const EDGE = 8;
const SNAP = 28;
const DOCK_SNAP = 56;
const MIN_WIDTH = 300;
const MIN_HEIGHT = 320;
export const HANDLES = ["n", "s", "e", "w", "nw", "ne", "sw", "se"];
const EASE_OUT = "cubic-bezier(0.2, 0.9, 0.3, 1)";
const CLOSE_MS = 380;

export type Rect = { x: number; y: number; w: number; h: number };
export type Frame = Rect & { docked: boolean };
export type Snap = { docked: boolean; rect: Rect };

export const DOCKED: Frame = { docked: true, x: 0, y: 0, w: 400, h: 600 };

export function storedFrame(appId: string): Frame {
  try {
    const saved = JSON.parse(localStorage.getItem(FRAME_KEY + appId) ?? "null") as Partial<Frame> | null;
    if (saved && [saved.x, saved.y, saved.w, saved.h].every(Number.isFinite)) return { ...DOCKED, ...saved };
  } catch (cause) {
    swallow("read app chat frame", cause);
  }
  return DOCKED;
}

export function storeFrame(appId: string, frame: Frame): void {
  try {
    localStorage.setItem(FRAME_KEY + appId, JSON.stringify(frame));
  } catch (cause) {
    swallow("save app chat frame", cause);
  }
}

export function dockIn(area: Rect, size: { w: number; h: number }): Rect {
  const w = Math.min(size.w, area.w);
  const h = Math.min(size.h, area.h);
  return { x: area.x + area.w - w, y: area.y + area.h - h, w, h };
}

export function clamp(rect: Rect): Rect {
  const w = Math.max(Math.min(rect.w, window.innerWidth - 2 * EDGE), Math.min(MIN_WIDTH, window.innerWidth - 2 * EDGE));
  const h = Math.max(
    Math.min(rect.h, window.innerHeight - 2 * EDGE),
    Math.min(MIN_HEIGHT, window.innerHeight - 2 * EDGE),
  );
  return {
    w,
    h,
    x: Math.min(Math.max(rect.x, EDGE), window.innerWidth - w - EDGE),
    y: Math.min(Math.max(rect.y, EDGE), window.innerHeight - h - EDGE),
  };
}

export const box = (rect: Rect) => ({
  left: `${rect.x}px`,
  top: `${rect.y}px`,
  width: `${rect.w}px`,
  height: `${rect.h}px`,
});

export function pillCorner(rect: Rect) {
  const right = rect.x + rect.w / 2 > window.innerWidth / 2;
  const bottom = rect.y + rect.h / 2 > window.innerHeight / 2;
  return {
    [right ? "right" : "left"]: `${right ? window.innerWidth - rect.x - rect.w : rect.x}px`,
    [bottom ? "bottom" : "top"]: `${bottom ? window.innerHeight - rect.y - rect.h : rect.y}px`,
  };
}

function snapAxis(at: number, size: number, room: number): number {
  if (at - EDGE < SNAP) return EDGE;
  if (room - at - size - EDGE < SNAP) return room - size - EDGE;
  return at;
}

export function snapFor(rect: Rect, dock: Rect): Snap | null {
  if (Math.hypot(rect.x + rect.w - dock.x - dock.w, rect.y + rect.h - dock.y - dock.h) < DOCK_SNAP)
    return { docked: true, rect: dock };
  const x = snapAxis(rect.x, rect.w, window.innerWidth);
  const y = snapAxis(rect.y, rect.h, window.innerHeight);
  return x === rect.x && y === rect.y ? null : { docked: false, rect: { ...rect, x, y } };
}

export function resized(start: Rect, edge: string, dx: number, dy: number): Rect {
  let { x, y, w, h } = start;
  if (edge.includes("e")) w = Math.min(Math.max(start.w + dx, MIN_WIDTH), window.innerWidth - EDGE - start.x);
  if (edge.includes("s")) h = Math.min(Math.max(start.h + dy, MIN_HEIGHT), window.innerHeight - EDGE - start.y);
  if (edge.includes("w")) {
    w = Math.min(Math.max(start.w - dx, MIN_WIDTH), start.x + start.w - EDGE);
    x = start.x + start.w - w;
  }
  if (edge.includes("n")) {
    h = Math.min(Math.max(start.h - dy, MIN_HEIGHT), start.y + start.h - EDGE);
    y = start.y + start.h - h;
  }
  return { x, y, w, h };
}

const animates = (element: Element | null): element is HTMLElement =>
  element instanceof HTMLElement && typeof element.animate === "function";

export function follow(event: PointerEvent, move: (moved: PointerEvent) => void, end: () => void): void {
  if (event.button !== 0) return;
  event.preventDefault();
  const target = event.currentTarget as HTMLElement;
  target.setPointerCapture(event.pointerId);
  document.body.classList.add("app-chat-moving");
  const stop = (): void => {
    target.removeEventListener("pointermove", move);
    target.removeEventListener("pointerup", stop);
    target.removeEventListener("lostpointercapture", stop);
    document.body.classList.remove("app-chat-moving");
    end();
  };
  target.addEventListener("pointermove", move);
  target.addEventListener("pointerup", stop);
  target.addEventListener("lostpointercapture", stop);
}

export function glide(panel: Element | null, from: Rect, to: Rect): void {
  if (reducedMotion() || !animates(panel)) return;
  const resized = Math.abs(from.w - to.w) > 0.5 || Math.abs(from.h - to.h) > 0.5;
  if (Math.hypot(from.x - to.x, from.y - to.y) < 0.5 && !resized) return;
  const size = (rect: Rect) => (resized ? { width: `${rect.w}px`, height: `${rect.h}px` } : {});
  panel.animate(
    [
      { transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)`, ...size(from) },
      { transform: "none", ...size(to) },
    ],
    { duration: 240, easing: EASE_OUT },
  );
}

export function grow(panel: Element | null, source: DOMRect | undefined): void {
  if (!animates(panel)) return;
  if (reducedMotion()) return void panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
  if (!source?.width) return;
  const to = panel.getBoundingClientRect();
  const scale = Math.min(1, Math.max(source.width / to.width, source.height / to.height, 0.12));
  const dx = source.left + source.width / 2 - (to.left + to.width / 2);
  const dy = source.top + source.height / 2 - (to.top + to.height / 2);
  panel.animate(
    [
      { opacity: 0, transform: `translate(${dx}px, ${dy}px) scale(${scale})`, offset: 0 },
      { opacity: 1, offset: 0.55 },
      { opacity: 1, transform: "none", offset: 1 },
    ],
    { duration: 230, easing: EASE_OUT },
  );
}

export function shrink(panel: Element | null, pill: Element | null, morph: Element | null): Promise<unknown> {
  if (!animates(panel) || !animates(pill) || !animates(morph)) return Promise.resolve();
  const a = panel.getBoundingClientRect();
  const b = pill.getBoundingClientRect();
  const timing = { duration: CLOSE_MS, easing: VIEWER_EASE, fill: "both" as const };
  const shape = (r: DOMRect, radius: number) => ({
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
    borderRadius: `${radius}px`,
  });
  const clip = (r: DOMRect, radius: number) =>
    `inset(${r.top - a.top}px ${a.right - r.right}px ${a.bottom - r.bottom}px ${r.left - a.left}px round ${radius}px)`;
  const landing = morph.animate([shape(a, 12), shape(b, b.height / 2)], timing);
  panel.animate([{ clipPath: clip(a, 12) }, { clipPath: clip(b, b.height / 2) }], timing);
  panel.animate([{ opacity: 1 }, { opacity: 0 }], { duration: CLOSE_MS * 0.35, easing: "ease-out", fill: "both" });
  pill.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: CLOSE_MS * 0.55,
    delay: CLOSE_MS * 0.3,
    easing: "ease-out",
    fill: "backwards",
  });
  return landing.finished;
}
