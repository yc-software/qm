import { LRUCache } from "lru-cache";
import { swallow } from "../../chassis/src/errors";
import { fetchTranscript, TAIL_TURNS, type TranscriptPage } from "./core-bridge";

const cache = new LRUCache<string, TranscriptPage>({
  max: 40,
  maxSize: 16_000_000,
  sizeCalculation: (page) => JSON.stringify(page).length,
});
const pendingRefreshes = new Map<string, ReturnType<typeof setTimeout>>();

const CACHE_REFRESH_DEBOUNCE_MS = 1_000;

export function cachedTranscript(id: string): TranscriptPage | undefined {
  return cache.get(id);
}

export function storeTranscript(id: string, page: TranscriptPage): void {
  cache.set(id, page);
}

export function dropTranscript(id: string): void {
  cache.delete(id);
}

export function clearTranscriptCache(): void {
  for (const timer of pendingRefreshes.values()) clearTimeout(timer);
  pendingRefreshes.clear();
  cache.clear();
}

export function refreshCachedTranscript(id: string): void {
  if (!cache.has(id) || pendingRefreshes.has(id)) return;
  pendingRefreshes.set(
    id,
    setTimeout(() => {
      pendingRefreshes.delete(id);
      if (!cache.has(id)) return;
      fetchTranscript(id, { tailTurns: TAIL_TURNS }).then(
        (page) => {
          if (cache.has(id)) cache.set(id, page);
        },
        (error: unknown) => {
          cache.delete(id);
          swallow("web-ui: refresh cached transcript", error);
        },
      );
    }, CACHE_REFRESH_DEBOUNCE_MS),
  );
}

export function pageAnchor(page: TranscriptPage): number | null {
  return (page.earlierItems ?? 0) > 0 ? (page.items[0]?.seq ?? null) : null;
}

export function latestSeq(page: TranscriptPage): number | null {
  return page.items.reduce<number | null>((max, item) => Math.max(max ?? item.seq, item.seq), null);
}

function unreplaced(items: TranscriptPage["items"], by: TranscriptPage["items"]): TranscriptPage["items"] {
  const replaced = new Set(by.map((item) => item.replacesSeq));
  return items.filter((item) => !replaced.has(item.seq));
}

export function withNewerItems(loaded: TranscriptPage, newer: TranscriptPage): TranscriptPage {
  const latest = latestSeq(loaded) ?? -1;
  return {
    ...newer,
    items: [...unreplaced(loaded.items, newer.items), ...newer.items.filter((item) => item.seq > latest)],
    earlierItems: loaded.earlierItems,
  };
}

export function withEarlierItems(loaded: TranscriptPage, earlier: TranscriptPage, anchor: number): TranscriptPage {
  return {
    ...loaded,
    items: [
      ...unreplaced(
        earlier.items.filter((item) => item.seq < anchor),
        loaded.items,
      ),
      ...loaded.items,
    ],
    earlierItems: earlier.earlierItems,
  };
}

export function transcriptChanged(cached: TranscriptPage, fresh: TranscriptPage): boolean {
  const seen = new Set(cached.items.map((item) => item.seq));
  if (fresh.items.some((item) => !seen.has(item.seq))) return true;
  const extras = (page: TranscriptPage) => JSON.stringify([page.pins ?? [], page.goal ?? null, page.runtime ?? null]);
  return extras(cached) !== extras(fresh);
}
