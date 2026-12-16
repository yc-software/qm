import { sideChatVariant } from "./side-chat-variant";

const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const SETTLE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

export function inRail(element: Element): boolean {
  const host = element.closest(".side-chat-markers");
  return host !== null && getComputedStyle(host).containerName === "side-notes";
}

function frames(element: Element, entering: boolean): Keyframe[] {
  const shown = { opacity: 1, scale: "1", translate: "0 0" };
  if (!inRail(element)) return [{ opacity: 0, scale: "1", translate: "0 4px" }, shown];
  const away =
    sideChatVariant() === "lookup"
      ? { opacity: 0, scale: entering ? "0.96" : "0.98", translate: "0 -2px" }
      : { opacity: 0, scale: "1", translate: entering ? "8px 0" : "4px 0" };
  return entering ? [away, { ...shown, offset: 0.55, scale: "0.995" }, shown] : [shown, away];
}

export function appear(element: Element | null | undefined): void {
  if (typeof element?.animate !== "function" || still()) return;
  element.animate(frames(element, true), { duration: 150, easing: SETTLE });
}

export function leave(element: Element | null | undefined): Promise<unknown> | undefined {
  if (!element?.isConnected || typeof element.animate !== "function" || still()) return undefined;
  return element
    .animate(frames(element, false), { duration: 90, easing: "ease-in", fill: "forwards" })
    .finished.catch(() => {});
}
