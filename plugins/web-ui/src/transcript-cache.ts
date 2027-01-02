import { LRUCache } from "lru-cache";
import { swallow } from "../../chassis/src/errors.ts";
import { api } from "./core-fetch.ts";
import { fetchTranscript, CURRENT_AND_PREVIOUS_TURNS, type TranscriptPage } from "./core-bridge.ts";
import { isUserMessage } from "./items.ts";

export type CachedTranscript = TranscriptPage & { hasEarlier?: boolean };

const cache = new LRUCache<string, CachedTranscript>({
  max: 40,
  maxSize: 16_000_000,
  sizeCalculation: (page) => JSON.stringify(page).length,
});
const pendingRefreshes = new Map<string, ReturnType<typeof setTimeout>>();

const CACHE_REFRESH_DEBOUNCE_MS = 1_000;
let warming = new Set<string>();

export async function warmTranscripts(ids: string[]): Promise<void> {
  const pending = warming;
  const missing = ids.filter((id) => !cache.has(id) && !pending.has(id));
  if (!missing.length) return;
  for (const id of missing) pending.add(id);
  try {
    const qs = new URLSearchParams(missing.map((id) => ["id", id]));
    const { previews } = await api<{
      previews: Array<{ id: string; preview: TranscriptPage["items"]; hasEarlier: boolean }>;
    }>(`/api/sessions/tails?${qs}`);
    if (pending !== warming) return;
    for (const { id, preview, hasEarlier } of previews)
      if (!cache.has(id)) cache.set(id, { items: preview, hasEarlier });
  } catch (error) {
    swallow("web-ui: preload recent transcripts", error);
  } finally {
    for (const id of missing) pending.delete(id);
  }
}

export function cachedTranscript(id: string): CachedTranscript | undefined {
  return cache.get(id);
}

export function storeTranscript(id: string, page: TranscriptPage, previous?: TranscriptPage): void {
  if (!previous || cache.peek(id) === previous) cache.set(id, page);
}

function latestTurns(page: TranscriptPage, turns: number): TranscriptPage {
  const start = page.items.findLastIndex((item) => isUserMessage(item) && --turns === 0);
  if (start <= 0) return page;
  return { ...page, items: page.items.slice(start), earlierItems: (page.earlierItems ?? 0) + start };
}

export function storeOpeningWindow(id: string, page: TranscriptPage): void {
  storeTranscript(id, latestTurns(page, CURRENT_AND_PREVIOUS_TURNS));
}

export function dropTranscript(id: string): void {
  cache.delete(id);
}

export function clearTranscriptCache(): void {
  for (const timer of pendingRefreshes.values()) clearTimeout(timer);
  pendingRefreshes.clear();
  warming = new Set();
  cache.clear();
}

function keepFilledWindow(cached: CachedTranscript, fresh: TranscriptPage): TranscriptPage {
  const anchor = pageAnchor(fresh);
  const overlap = (fresh.earlierItems ?? 0) - (cached.earlierItems ?? 0);
  if (cached.hasEarlier || anchor === null || overlap <= 0 || cached.items[overlap]?.seq !== anchor) return fresh;
  const turns = cached.items.filter(isUserMessage).length;
  if (turns <= CURRENT_AND_PREVIOUS_TURNS) return fresh;
  return latestTurns(withEarlierItems(fresh, cached, anchor), turns);
}

export async function reconcileCachedTranscript(id: string, cached: CachedTranscript): Promise<TranscriptPage | null> {
  let fresh: TranscriptPage;
  try {
    fresh = await fetchTranscript(id, { tailTurns: CURRENT_AND_PREVIOUS_TURNS });
  } catch (error) {
    if (cache.peek(id) === cached) dropTranscript(id);
    throw error;
  }
  if (!transcriptChanged(cached, fresh)) return null;
  const page = keepFilledWindow(cached, fresh);
  storeTranscript(id, page, cached);
  return page;
}

export function refreshCachedTranscript(id: string): void {
  if (!cache.has(id) || pendingRefreshes.has(id)) return;
  pendingRefreshes.set(
    id,
    setTimeout(() => {
      pendingRefreshes.delete(id);
      const cached = cache.peek(id);
      if (cached)
        void reconcileCachedTranscript(id, cached).catch((error: unknown) =>
          swallow("web-ui: refresh cached transcript", error),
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

export function withNewerItems(loaded: TranscriptPage, newer: TranscriptPage): TranscriptPage {
  const latest = latestSeq(loaded) ?? -1;
  const replaced = new Set(newer.items.map((item) => item.replacesSeq));
  return {
    ...newer,
    items: [
      ...loaded.items.filter((item) => !replaced.has(item.seq)),
      ...newer.items.filter((item) => item.seq > latest),
    ],
    earlierItems: loaded.earlierItems,
  };
}

export function withEarlierItems(loaded: TranscriptPage, earlier: TranscriptPage, anchor: number): TranscriptPage {
  return {
    ...loaded,
    items: [...earlier.items.filter((item) => item.seq < anchor), ...loaded.items],
    earlierItems: earlier.earlierItems,
  };
}

export function transcriptChanged(cached: CachedTranscript, fresh: TranscriptPage): boolean {
  if (cached.hasEarlier) return true;
  const seen = new Set(cached.items.map((item) => item.seq));
  if (fresh.items.some((item) => !seen.has(item.seq))) return true;
  const extras = (page: TranscriptPage) => JSON.stringify([page.pins ?? [], page.goal ?? null, page.runtime ?? null]);
  return extras(cached) !== extras(fresh);
}
