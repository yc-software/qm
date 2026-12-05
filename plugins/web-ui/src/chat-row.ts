import { html, nothing, type TemplateResult } from "lit";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function whenLabel(ms: number, now = Date.now()): string {
  const age = Math.max(0, now - ms);
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h`;
  if (age < 7 * DAY) return `${Math.floor(age / DAY)}d`;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(
    [],
    sameYear ? { month: "short", day: "numeric" } : { month: "short", year: "numeric" },
  );
}

const LIVE_TICK_MS = 15_000;
let liveTicker: number | undefined;

export function syncLiveTimers(): void {
  const stamps = document.querySelectorAll<HTMLElement>("[data-live-since]");
  if (!stamps.length) {
    if (liveTicker !== undefined) window.clearInterval(liveTicker);
    liveTicker = undefined;
    return;
  }
  const now = Date.now();
  for (const stamp of stamps) stamp.textContent = whenLabel(Number(stamp.dataset.liveSince), now);
  liveTicker ??= window.setInterval(syncLiveTimers, LIVE_TICK_MS);
}

export function liveTimer(working: boolean, since: number): TemplateResult | typeof nothing {
  if (!working) return nothing;
  return html`<span class="row-when live" data-live-since=${since} aria-hidden="true"></span>`;
}

export function plainText(text: string): string {
  return text.replaceAll("```", " ").replaceAll("`", "").replaceAll("**", "");
}

export function marked(text: string, ranges: readonly (readonly [number, number])[]): TemplateResult {
  if (!ranges.length) return html`${text}`;
  const parts: (string | TemplateResult)[] = [];
  let at = 0;
  for (const [from, to] of ranges) {
    if (from > at) parts.push(text.slice(at, from));
    parts.push(html`<mark>${text.slice(from, to)}</mark>`);
    at = to;
  }
  if (at < text.length) parts.push(text.slice(at));
  return html`${parts}`;
}

const reducedMotion = (): boolean => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

export function glide(root: HTMLElement, selector: string, update: () => void): void {
  if (reducedMotion() || !root.isConnected || !("animate" in root)) return update();
  const before = new Map<string, number>();
  for (const el of root.querySelectorAll<HTMLElement>(selector)) {
    const key = el.dataset.glide;
    if (key) before.set(key, el.getBoundingClientRect().top);
  }
  update();
  if (!before.size) return;
  const bounds = root.getBoundingClientRect();
  for (const el of root.querySelectorAll<HTMLElement>(selector)) {
    const key = el.dataset.glide;
    if (!key) continue;
    const top = el.getBoundingClientRect().top;
    if (top > bounds.bottom + 80 || top < bounds.top - 80) continue;
    const from = before.get(key);
    if (from === undefined) {
      el.animate(
        [
          { opacity: 0, transform: "translateY(-4px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
      );
    } else if (Math.abs(from - top) > 0.5) {
      el.animate([{ transform: `translateY(${from - top}px)` }, { transform: "none" }], {
        duration: 260,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      });
    }
  }
}
