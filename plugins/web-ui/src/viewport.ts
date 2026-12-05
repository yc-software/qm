const PHONE_MAX_WIDTH = 860;

export const isMac = ["Mac", "iPhone", "iPad", "iPod"].some((p) => navigator.platform.startsWith(p));
export const modKey = isMac ? "⌘" : "Ctrl+";

export function modHeld(event: KeyboardEvent): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}

let query: MediaQueryList | undefined;
const phoneQuery = () => (query ??= window.matchMedia(`(max-width: ${PHONE_MAX_WIDTH}px)`));

const isDesktopEmbed = (): boolean => document.documentElement.classList.contains("desktop-embed");

export function markDesktopEmbed(embedded: boolean): void {
  const desktop = embedded && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  document.documentElement.classList.toggle("desktop-embed", desktop);
}

export function isPhone(): boolean {
  return phoneQuery().matches && !isDesktopEmbed();
}

export function isCompactLayout(): boolean {
  return phoneQuery().matches || isDesktopEmbed();
}

export function isTouch(): boolean {
  return window.matchMedia("(hover: none)").matches;
}

export function onPhoneChange(fn: (phone: boolean) => void): () => void {
  const query = phoneQuery();
  const listener = (e: MediaQueryListEvent) => fn(e.matches && !isDesktopEmbed());
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export function trackVisualViewport(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const apply = () => {
    if (vv.scale !== 1) return;
    document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
    document.documentElement.style.setProperty("--vv-top", `${Math.round(vv.offsetTop)}px`);
  };
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  window.addEventListener("resize", apply);
  apply();
}
