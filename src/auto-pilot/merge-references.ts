import { isDeepStrictEqual } from "node:util";
import numbers from "number-to-words";
import { isPullKey } from "./pull-watch.ts";

export type Span = { start: number; end: number };
export type Presentation = (string | undefined)[][];
export type ReadPresentation = (description?: string) => Presentation | undefined;

export const words = new Intl.Segmenter("en", { granularity: "word" });
export const digits = (s: string) => !!s && [...s].every((c) => "0123456789".includes(c));
const segments = (s: string) =>
  Array.from(words.segment(s.replaceAll(",", " ").replaceAll("\u202f", " ").replaceAll("\u00a0", " ")));
export const labels = (s: string) =>
  segments(s.toLowerCase())
    .filter((p) => p.isWordLike)
    .map((p) => p.segment);
export const reportLabel = (s: string) => labels(s).join(" ");
export const contains = (outer: Span, inner: Span) => outer.start <= inner.start && inner.end <= outer.end;

export function pullLink(href: string) {
  const url = URL.parse(href);
  if (url?.origin !== "https://github.com") return;
  const [, owner, repo, resource, number, extra] = url.pathname.toLowerCase().split("/");
  if (resource !== "pull" || !number || extra !== undefined) return;
  const ref = `${owner}/${repo}#${number}`;
  if (isPullKey(`github.com/${ref}`)) return { ref, url };
}

export function reportIndex(reports: ReadonlyMap<number, Iterable<string>>, latest: number) {
  const offered = new Set<string>(),
    alternatives = new Set<string>();
  const aliases = new Map<string, Set<string>>();
  for (const [opening, refs] of reports)
    for (const ref of refs) {
      if (opening >= latest) offered.add(ref);
      if (alternatives.has(ref)) continue;
      alternatives.add(ref);
      const [repo, n] = ref.split("#");
      for (const label of [ref, `#${n}`, `https://github.com/${repo}/pull/${n}`]) {
        const refs = aliases.get(label) ?? new Set<string>();
        aliases.set(label, refs.add(ref));
      }
    }
  return { reports, offered, alternatives, aliases };
}

const units = new Set(["second", "minute", "hour", "day", "week", "month", "year"].flatMap((u) => [u, u + "s"]));
export function numericChoice(reply: string) {
  const text = reply.toLowerCase();
  const tokens = segments(text);
  const mentions = [];
  const pins = new Set<string>();
  const amounts: Span[] = [];
  let start = 0,
    consumed = 0;
  for (const [i, { segment: s, index, isWordLike }] of tokens.entries()) {
    if (index < consumed) continue;
    if (!isWordLike) {
      if (!"-._:/#".includes(s)) start = index + s.length;
      continue;
    }
    const end = index + s.length;
    if (s.length >= 7 && s.length <= 40 && !digits(s) && [...s].every((c) => "0123456789abcdef".includes(c))) {
      pins.add(s);
      continue;
    }
    const next = tokens[i + 1];
    const unit = tokens[i + 2];
    if (
      start === index &&
      (digits(s) || s === "a" || s === "an") &&
      !next?.segment.trim() &&
      unit &&
      units.has(unit.segment)
    ) {
      amounts.push({ start, end: unit.index + unit.segment.length });
      continue;
    }
    const qualified = text[index - 1] === "#" || text.endsWith("/pull/", index);
    const pr = s.startsWith("pr") && digits(s.slice(2));
    if (!qualified && !(start === index && (pr || digits(s.charAt(0))))) continue;
    if (next?.segment === "/" || next?.segment === "#" || (next?.segment === "-" && tokens[i + 2]?.isWordLike))
      continue;
    const n = pr ? s.slice(2) : s;
    const prefix = text.slice(start, index);
    const shorthand = pr || !prefix || prefix === "#" || prefix === "pr#";
    const bare = !qualified && !pr && tokens[i - 2]?.segment !== "pr";
    const suffix = n.slice(0, -2);
    if (bare && digits(suffix) && Number.isSafeInteger(Number(suffix)) && numbers.toOrdinal(suffix) === n) continue;
    const clock = next?.segment === ":" && digits(tokens[i + 2]?.segment.charAt(0) ?? "");
    const compound =
      !digits(n) || clock || (!next?.segment.trim() && ["am", "pm", "a.m", "p.m"].includes(unit?.segment ?? ""));
    const token = text.slice(start, end);
    const alias = shorthand && !compound ? `#${n}` : undefined;
    mentions.push({ token, start, end, alias, compound, bare });
    consumed = end;
  }
  return { text, mentions, pins, amounts, parts: tokens.filter((p) => p.isWordLike) };
}

const ordinal = (index: number) => [reportLabel(numbers.toWordsOrdinal(index)), numbers.toOrdinal(index)];
export function matchesDisplay(subject: string, selected: ReadonlySet<string>, presentation: ReadPresentation) {
  const shown = presentation();
  if (!shown) return false;
  const parts = subject.split(" ");
  if (parts[0] === "the") parts.shift();
  const report = parts.at(-1) === "report";
  let order = shown[0];
  if (report) {
    parts.pop();
    const split = parts.findLastIndex((s) => s === "from" || s === "in");
    if (split < 0) return false;
    const reference = parts.splice(split).slice(1);
    if (reference[0] === "the") reference.shift();
    const name = reference.join(" ");
    if (name === "latest" || name === "last") order = shown.at(-1);
    else if (name !== "earliest") order = shown.find((_, i) => ordinal(i + 1).includes(name));
  } else if (shown.length !== 1) return false;
  if (!order?.length) return false;
  if (["one", "pr", "prs"].includes(parts.at(-1) ?? "")) parts.pop();
  const name = parts.join(" ");
  if (!name) return false;
  if (selected.size > 1) {
    const count = selected.size;
    return (
      name === `first ${reportLabel(numbers.toWords(count))}` &&
      isDeepStrictEqual(new Set(order.slice(0, count)), selected)
    );
  }
  const ref = selected.values().next().value;
  if (!ref) return false;
  const index = order.indexOf(ref);
  if (index < 0) return false;
  if (name === "last") return index === order.length - 1;
  if (ordinal(index + 1).includes(name)) return true;
  if (report || parts.length === 0) return false;
  const exact = presentation(name)?.[0]?.filter(Boolean);
  return exact?.length === 1 && exact[0] === ref;
}
