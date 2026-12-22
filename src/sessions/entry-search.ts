import { headSlice, tailSlice } from "../util/text.ts";
import { isUserItem, type Item } from "./items.ts";

export const SEARCH_HIT_LIMIT = 40;

const MAX_TERMS = 8;

export function searchTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, MAX_TERMS);
}

const MIN_PREFIX_LEN = 3;

function queryTerms(query: string): { term: string; prefix: boolean }[] {
  return searchTerms(query).map((term) => ({ term, prefix: term.length >= MIN_PREFIX_LEN }));
}

function tsQuery(query: string, operator: string): string | null {
  const terms = queryTerms(query);
  if (!terms.length) return null;
  return terms.map(({ term, prefix }) => (prefix ? `${term}:*` : term)).join(` ${operator} `);
}

export function tsPrefixQuery(query: string): string | null {
  return tsQuery(query, "&");
}

export function tsPhraseQuery(query: string): string | null {
  return tsQuery(query, "<->");
}

export function itemSearchAuthor(item: Pick<Item, "kind" | "body">): string | undefined {
  if (!isUserItem(item)) return undefined;
  const name = item.body.name;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

export function matchesSearchTerms(text: string, terms: readonly string[]): boolean {
  if (!terms.length) return false;
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return terms.every((term) => words.some((w) => (term.length >= MIN_PREFIX_LEN ? w.startsWith(term) : w === term)));
}

function wordPrefixIndex(lower: string, term: string): number {
  for (let i = lower.indexOf(term); i >= 0; i = lower.indexOf(term, i + 1)) {
    if (i === 0 || !/[\p{L}\p{N}]/u.test(lower[i - 1]!)) return i;
  }
  return -1;
}

export function searchSnippet(text: string, terms: readonly string[], max = 240): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  const lower = oneLine.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = wordPrefixIndex(lower, t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) at = 0;
  const start = Math.max(0, Math.min(at - Math.floor(max / 3), oneLine.length - max));
  const clip = headSlice(tailSlice(oneLine, oneLine.length - start), max);
  return `${start > 0 ? "…" : ""}${clip}${start + max < oneLine.length ? "…" : ""}`;
}
