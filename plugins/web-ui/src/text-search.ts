import { html, type TemplateResult } from "lit";

export function searchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesTerms(text: string, terms: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

export function markTerms(text: string, terms: readonly string[]): TemplateResult {
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return html`${text}`;
  const hits = terms
    .map((term) => ({ at: lower.indexOf(term), term }))
    .filter((hit) => hit.at >= 0)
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
