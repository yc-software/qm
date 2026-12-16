import { sideChatVariant } from "./side-chat-variant";

const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const SETTLE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

export function inRail(element: Element): boolean {
  const host = element.closest(".side-chat-markers");
  return host !== null && getComputedStyle(host).containerName === "side-notes";
}

export function popsOver(element: Element): boolean {
  const host = element.closest<HTMLElement>(".side-chat-markers");
  return host !== null && inRail(host) && (sideChatVariant() !== "notes" || host.getBoundingClientRect().width < 300);
}

export function appear(element: Element | null | undefined): void {
  if (typeof element?.animate !== "function" || still()) return;
  if (popsOver(element)) element.animate({ opacity: [0, 1], scale: [0.97, 1] }, { duration: 130, easing: SETTLE });
  else if (inRail(element))
    element.animate({ opacity: [0, 1], translate: ["6px 0", "0 0"] }, { duration: 150, easing: SETTLE });
  else element.animate({ opacity: [0, 1], translate: ["0 4px", "0 0"] }, { duration: 140, easing: "ease-out" });
}

export function leave(element: Element | null | undefined): Promise<unknown> | undefined {
  if (!element?.isConnected || typeof element.animate !== "function" || still()) return undefined;
  const frames = popsOver(element)
    ? { opacity: [1, 0], scale: [1, 0.98] }
    : inRail(element)
      ? { opacity: [1, 0], translate: ["0 0", "4px 0"] }
      : { opacity: [1, 0], translate: ["0 0", "0 4px"] };
  return element.animate(frames, { duration: 90, easing: "ease-in", fill: "forwards" }).finished.catch(() => {});
}
