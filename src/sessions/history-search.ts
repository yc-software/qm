import { isOverheard, itemFields, type Item, proseText } from "./items.ts";
import { itemSearchAuthor, matchesSearchTerms, searchSnippet, searchTerms } from "./entry-search.ts";
import { tailSlice } from "../util/text.ts";
import { headSlice } from "../../plugins/chassis/src/text.ts";

const MAX_HIT_CHARS = 500;

function searchableText(item: Item): string {
  const text = proseText(item);
  return text?.trim() ? text : JSON.stringify(itemFields(item));
}

const MAX_OPEN_CHARS = 20_000;
const OPEN_TAIL_CHARS = 2_000;

function itemLabel(item: Item): string {
  const stamp = `(${new Date(item.createdAt).toISOString()})`;
  if (isOverheard(item)) {
    const author = itemSearchAuthor(item) ?? "someone";
    return `overheard#${item.seq} ${stamp} ${author} (untrusted, SAID — not established fact):`;
  }
  const author = itemSearchAuthor(item);
  return `${item.kind}#${item.seq} ${stamp}${author ? ` ${author}:` : ":"}`;
}

export function openSessionItem(items: Item[], seq: number): string | null {
  const item = items.find((e) => e.seq === seq);
  if (!item) return null;
  const text = searchableText(item).trim();
  const body =
    text.length <= MAX_OPEN_CHARS
      ? text
      : `${headSlice(text, MAX_OPEN_CHARS - OPEN_TAIL_CHARS)}\n… [${text.length} chars total; middle elided] …\n${tailSlice(text, OPEN_TAIL_CHARS)}`;
  return `${itemLabel(item)} ${body}`;
}

export function searchSessionItems(items: Item[], query: string, limit = 20): string[] {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const hits: string[] = [];
  for (let i = items.length - 1; i >= 0 && hits.length < limit; i--) {
    const item = items[i]!;
    const text = searchableText(item).trim();
    const author = itemSearchAuthor(item);
    if (!matchesSearchTerms(`${author ?? ""} ${text}`, terms)) continue;
    hits.push(`${itemLabel(item)} ${searchSnippet(text, terms, MAX_HIT_CHARS)}`);
  }
  return hits;
}
