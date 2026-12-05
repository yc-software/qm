import { html, nothing, type TemplateResult } from "lit";
import { lexer, type Token, type Tokens } from "marked";
import { termRanges } from "./search-match";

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

function flatten(tokens: readonly Token[], gap = ""): string {
  return tokens
    .map((token): string => {
      if (token.type === "list") return flatten((token as Tokens.List).items, "\n");
      if (token.type === "table") {
        const { header, rows } = token as Tokens.Table;
        return [header, ...rows].map((row) => row.map((cell) => flatten(cell.tokens)).join(" ")).join("\n");
      }
      const { tokens: inner, text } = token as { tokens?: Token[]; text?: string };
      if (inner?.length) return flatten(inner, token.type === "blockquote" || token.type === "list_item" ? "\n" : "");
      if (token.type === "br") return "\n";
      if (token.type === "space" || token.type === "hr") return "";
      if (token.type === "code") return text ?? "";
      return (text ?? token.raw).replaceAll("\n", " ");
    })
    .filter(Boolean)
    .join(gap);
}

export function plainText(text: string): string {
  return flatten(lexer(text), "\n");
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

export function markedNear(text: string, query: string, lead: number, chars = text.length): TemplateResult {
  const first = termRanges(text, query)[0]?.[0] ?? 0;
  const from = first > lead * 2 ? first - lead : 0;
  const shown = `${from ? "…" : ""}${text.slice(from, from + chars)}`;
  return marked(shown, termRanges(shown, query));
}

const reducedMotion = (): boolean => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

const GLIDE_REACH_PX = 120;

export function glide(root: HTMLElement, update: () => void): void {
  if (reducedMotion() || !root.isConnected || !("animate" in root)) return update();
  const movers = (): HTMLElement[] => [...root.querySelectorAll<HTMLElement>("[data-glide]")];
  const before = new Map(movers().map((el) => [el.dataset.glide, el.getBoundingClientRect().top]));
  update();
  if (!before.size) return;
  const bounds = root.getBoundingClientRect();
  const easing = "cubic-bezier(0.2, 0.8, 0.2, 1)";
  for (const el of movers()) {
    const top = el.getBoundingClientRect().top;
    if (top > bounds.bottom || top < bounds.top - el.offsetHeight) continue;
    const from = before.get(el.dataset.glide);
    if (from === undefined) {
      el.animate([{ opacity: 0, transform: "translateY(-4px)" }, {}], { duration: 200, easing });
      continue;
    }
    const shift = Math.max(-GLIDE_REACH_PX, Math.min(GLIDE_REACH_PX, from - top));
    if (Math.abs(shift) > 0.5) el.animate([{ transform: `translateY(${shift}px)` }, {}], { duration: 260, easing });
  }
}
