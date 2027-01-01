import { html, type TemplateResult } from "lit";

export type Range = readonly [number, number];

export function searchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesTerms(text: string, terms: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

export const sameLengthLower = (text: string): string =>
  Array.from(text, (char) => {
    const lower = char.toLowerCase();
    return lower.length === char.length ? lower : char;
  }).join("");

export function mergeRanges(ranges: readonly Range[]): Range[] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

export function termRanges(text: string, terms: readonly string[]): Range[] {
  const lower = sameLengthLower(text);
  const ranges: Range[] = [];
  for (const term of terms)
    for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length))
      ranges.push([at, at + term.length]);
  return mergeRanges(ranges);
}

export function markRanges(text: string, ranges: readonly Range[]): TemplateResult {
  const parts: Array<TemplateResult | string> = [];
  let from = 0;
  for (const [start, end] of ranges) {
    parts.push(text.slice(from, start), html`<mark>${text.slice(start, end)}</mark>`);
    from = end;
  }
  parts.push(text.slice(from));
  return html`${parts}`;
}

export function markTerms(text: string, terms: readonly string[]): TemplateResult {
  return markRanges(text, termRanges(text, terms));
}
