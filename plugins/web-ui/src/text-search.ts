import { html, type TemplateResult } from "lit";

export function searchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesTerms(text: string, terms: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

const sameLengthLower = (text: string): string =>
  Array.from(text, (char) => {
    const lower = char.toLowerCase();
    return lower.length === char.length ? lower : char;
  }).join("");

export function markTerms(text: string, terms: readonly string[]): TemplateResult {
  const lower = sameLengthLower(text);
  const hits = terms
    .flatMap((term) => {
      const found: Array<{ at: number; term: string }> = [];
      for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) found.push({ at, term });
      return found;
    })
    .sort((a, b) => a.at - b.at);
  const parts: Array<TemplateResult | string> = [];
  let from = 0;
  for (const hit of hits) {
    if (hit.at < from) continue;
    parts.push(text.slice(from, hit.at), html`<mark>${text.slice(hit.at, hit.at + hit.term.length)}</mark>`);
    from = hit.at + hit.term.length;
  }
  parts.push(text.slice(from));
  return html`${parts}`;
}
