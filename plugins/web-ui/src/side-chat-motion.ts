const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function fade(element: Element | null | undefined, to: 0 | 1, duration: number): Promise<unknown> | undefined {
  if (!element?.isConnected || typeof element.animate !== "function" || still()) return undefined;
  return element
    .animate(
      { opacity: [1 - to, to] },
      { duration, easing: to ? "ease-out" : "ease-in", fill: to ? "none" : "forwards" },
    )
    .finished.catch(() => {});
}

export const appear = (element: Element | null | undefined) => fade(element, 1, 110);
export const leave = (element: Element | null | undefined) => fade(element, 0, 80);
