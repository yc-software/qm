import type { ScopeId } from "../types.ts";
import { withBoundSourceEvidence } from "./disclosure.ts";
import { readMemoryNotebook, type MemoryService, type MemoryRecallContext } from "./memory-service.ts";
import { RECALL_MAX_CHARS } from "./notebook.ts";
import { factLine, fromOtherSession, normalizeClaim, type MemoryCandidate, type MemorySource } from "./facts.ts";
import { quotedData, untrustedText } from "../util/text.ts";
import { scopeLabel } from "../types.ts";

export interface RecalledFact {
  scope: ScopeId;
  id?: string;
  text: string;
  claim?: string;
  source?: MemorySource;
  container?: string;
  ts?: string;
  sources?: readonly ScopeId[];
}

export interface BrainCard {
  scope: ScopeId;
  provider: string;
  endpoint: string;
  ref: string;
  text: string;
  turnLocal?: true;
}

type ScopedRow = MemoryCandidate & {
  scope: ScopeId;
  container?: string;
  ts?: string;
  sources?: readonly ScopeId[];
};

const itemIdentity = ({
  scope,
  id,
  source,
  container,
  ts,
}: Pick<RecalledFact, "scope" | "id" | "source" | "container" | "ts">): string | undefined => {
  if (id !== undefined) return JSON.stringify(["fact", scope, source?.provider ?? null, id]);
  if (container !== undefined && ts !== undefined) return JSON.stringify(["message", scope, container, ts]);
  return undefined;
};

type Block = Pick<RecalledFact, "scope" | "source">;

const blockKey = ({ scope, source }: Block) => JSON.stringify([scope, source?.provider ?? null]);

const claimOf = (row: ScopedRow) => normalizeClaim(row.claim ?? row.text);

function copyRounds(rows: readonly ScopedRow[]): ScopedRow[][][] {
  const copies = Map.groupBy(rows, claimOf);
  const kept = new Set([...copies.values()].map((same) => same.find((row) => row.id !== undefined) ?? same[0]!));
  const keptRows = rows.filter((row) => kept.has(row));
  const lists = [...Map.groupBy(keptRows, blockKey).values()];
  const rounds = Math.max(0, ...lists.map((list) => list.length));
  const turns = Array.from({ length: rounds }, (_, i) => lists.flatMap((list) => list.slice(i, i + 1)));
  return turns.map((round) => round.map((row) => [row, ...copies.get(claimOf(row))!.filter((copy) => copy !== row)]));
}

export const recallLabel = (text: string) => untrustedText(text).replace(/\s+/g, " ");

export const RECALL_CHECKED =
  "Each fact below was checked against who is in this conversation before it was shown, so everyone here may be told it, whichever room or person it names.";

const heading = ({ scope, source }: Block, labels: ReadonlyMap<string, string>) =>
  `### ${recallLabel(labels.get(scope) ?? scopeLabel(scope))}${source ? ` · ${recallLabel(source.label)}` : ""}`;

const BLOCK_FRAME = quotedData("").length;

const quotedLength = (text: string) => quotedData(text).length - BLOCK_FRAME;

export async function recallAcrossScopes(
  memory: MemoryService,
  scopes: readonly ScopeId[],
  context: MemoryRecallContext,
  labels: ReadonlyMap<string, string> = new Map(),
  roomRows?: Promise<readonly RecalledFact[]>,
): Promise<RecalledFact[]> {
  const budget = Math.max(0, Math.min(RECALL_MAX_CHARS, Math.floor(context.maxChars ?? RECALL_MAX_CHARS)));
  if (!budget) {
    await roomRows;
    return [];
  }
  const unique = [...new Set(scopes)];
  const [batches, rooms] = await Promise.all([
    withBoundSourceEvidence(() =>
      Promise.all(
        unique.map(async (scope) =>
          (await memory.recall(scope, context))
            .filter((row) => fromOtherSession(row, context.sessionId))
            .map((row): ScopedRow => ({ ...row, scope })),
        ),
      ),
    ),
    roomRows ?? Promise.resolve<readonly RecalledFact[]>([]),
  ]);
  const picked: RecalledFact[] = [];
  const blocks = new Set<string>();
  const seen = new Set<string>();
  const placedClaims = new Set<string>();
  let size = 0;
  const place = (row: ScopedRow, allowClip: boolean): boolean => {
    const { scope, id, claim, text: full, source, container, ts, sources } = row;
    if (!full.trim()) return false;
    const identity = itemIdentity(row);
    if (identity !== undefined && seen.has(identity)) return false;
    const key = container === undefined ? claimOf(row) : undefined;
    if (key !== undefined && placedClaims.has(key)) return false;
    const overhead = blocks.has(blockKey(row))
      ? 1
      : (blocks.size ? 2 : 0) + heading(row, labels).length + 1 + BLOCK_FRAME;
    const room = Math.max(0, budget - size - overhead);
    const clipped = full.slice(0, room);
    const clip = allowClip && claim === undefined && container === undefined && ts === undefined;
    const text = clip ? clipped.slice(0, room - (quotedLength(clipped) - clipped.length)) : full;
    const cost = quotedLength(text) + overhead;
    if (!text.trim() || size + cost > budget) return false;
    size += cost;
    blocks.add(blockKey(row));
    if (identity !== undefined) seen.add(identity);
    if (key !== undefined) placedClaims.add(key);
    picked.push({
      scope,
      ...(id !== undefined ? { id } : {}),
      text,
      ...(source ? { source } : {}),
      ...(container !== undefined ? { container } : {}),
      ...(ts !== undefined ? { ts } : {}),
      ...(sources !== undefined ? { sources } : {}),
    });
    return true;
  };
  const roomItems = rooms.values();
  for (const round of copyRounds(batches.flat())) {
    for (const copies of round) copies.some((row) => place(row, true));
    for (const row of roomItems) if (place(row, false)) break;
  }
  for (const row of roomItems) place(row, false);
  return picked;
}

export function renderRecall(facts: readonly RecalledFact[], labels: ReadonlyMap<string, string>): string {
  const blocks = new Map<string, { block: Block; rows: string[] }>();
  for (const fact of facts) {
    const key = blockKey(fact);
    const block = blocks.get(key) ?? { block: fact, rows: [] };
    block.rows.push(fact.text);
    blocks.set(key, block);
  }
  return [...blocks.values()]
    .map(({ block, rows }) => `${heading(block, labels)}\n${quotedData(rows.join("\n"))}`)
    .join("\n\n");
}

export const renderCards = (cards: readonly BrainCard[]): string =>
  cards.length ? `### Brain cards\n${quotedData(cards.map(({ text }) => text).join("\n"))}` : "";

export const MAX_NOTEBOOK_SEARCH_HITS = 50;
export const notebookSearchLimit = (limit = 20) =>
  Number.isFinite(limit) ? Math.max(1, Math.min(MAX_NOTEBOOK_SEARCH_HITS, Math.floor(limit))) : 20;

export async function searchAcrossScopes(
  memory: MemoryService,
  scopes: readonly ScopeId[],
  query: string,
  limit = 20,
  context?: MemoryRecallContext,
  onHit?: (scope: ScopeId, sources: readonly ScopeId[]) => void,
): Promise<Array<{ scopeId: ScopeId; fact: string; turnLocal?: true }>> {
  const count = notebookSearchLimit(limit);
  const unique = [...new Set(scopes)];
  const settled = await withBoundSourceEvidence(() =>
    Promise.allSettled(unique.map((scope) => memory.query(scope, query, count, context))),
  );
  const rows: ScopedRow[] = settled.flatMap((result, j) => {
    if (result.status === "rejected") throw result.reason;
    return result.value.map((row): ScopedRow => ({ ...row, scope: unique[j]! }));
  });
  return copyRounds(rows)
    .flat()
    .slice(0, count)
    .map(([kept, ...others]) => {
      if (onHit && !kept!.source && (kept!.id !== undefined || kept!.sources !== undefined))
        onHit(kept!.scope, kept!.sources ?? []);
      const also = [
        ...new Set(others.flatMap(({ ref, id, scope }) => ref ?? (id === undefined ? [] : [`[${scope}] #${id}`]))),
      ].filter((address) => address !== kept!.ref);
      const address = kept!.ref === undefined ? "" : `${kept!.ref} `;
      return {
        scopeId: kept!.scope,
        fact: `${address}${kept!.text}${also.length ? ` (also ${also.join(", ")})` : ""}`,
        ...(kept!.source?.turnLocal ? { turnLocal: true as const } : {}),
      };
    });
}

export async function searchNotebooks(
  memory: MemoryService,
  readable: readonly ScopeId[],
  query: string,
  limit: number | undefined,
  scope: ScopeId | undefined,
  context: MemoryRecallContext,
  onHit?: (scope: ScopeId, sources: readonly ScopeId[]) => void,
) {
  if (!readable.length || (scope !== undefined && !readable.includes(scope))) return null;
  const hits = await searchAcrossScopes(memory, scope === undefined ? readable : [scope], query, limit, context, onHit);
  const line = (hit: (typeof hits)[number]) =>
    readable.length > 1 || scope !== undefined ? `[${hit.scopeId}] ${hit.fact}` : hit.fact;
  return {
    hits: hits.map(line),
    ...(hits.some((hit) => hit.turnLocal) ? { replayHits: hits.filter((hit) => !hit.turnLocal).map(line) } : {}),
  };
}

export async function readNotebook(
  memory: MemoryService,
  scope: ScopeId,
  onHit?: (scope: ScopeId, sources: readonly ScopeId[]) => void,
): Promise<string> {
  const result = await readMemoryNotebook(memory, scope);
  if ("content" in result) return result.content;
  for (const fact of result.facts) onHit?.(scope, fact.sources);
  return result.facts.map(factLine).join("\n");
}

export const canReadNotebook = (
  access: { read: readonly string[]; write?: string; orgWrite?: string },
  scope: string,
): boolean => access.read.includes(scope) || scope === access.write || scope === access.orgWrite;
