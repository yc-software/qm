import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpRemoteTool } from "../mcp/mcp-client.ts";
import { ownPrivateConversation } from "../directory/person.ts";
import type { Tenant } from "../tenants/context.ts";
import type { ScopeId } from "../types.ts";
import type { MemoryDisclosure } from "./disclosure.ts";
import {
  MemoryFactsMissing,
  captureProvenance,
  factCandidate,
  fromOtherSession,
  factLine,
  mergeProvenance,
  normalizeClaim,
  parseFactId,
  readByAll,
  recentCandidates,
  renderFacts,
  type MemoryCandidate,
  type MemoryCaptureMetadata,
  type MemoryFact,
  type MemoryProvenance,
} from "./facts.ts";
import type { MemoryPage, PageChange, PageChangeContext } from "./pages.ts";

export const MEMORY_FILE = "memory/MEMORY.md";

export interface MemoryProviderOutcome {
  provider: string;
  scope: ScopeId;
  outcome: "ok" | "empty" | "committed" | "pending" | "unknown" | "denied" | "timed_out" | "failed" | "disabled";
  ref?: string;
  ms: number;
  code?: string;
  added?: number;
}

interface MemoryOutcomeSink {
  report?: (outcome: MemoryProviderOutcome) => void;
}

export interface MemoryRecallContext extends MemoryOutcomeSink {
  sourceId?: string;
  query?: string;
  input?: string;
  disclosedFacts?: Promise<ReadonlyMap<ScopeId, readonly MemoryFact[]>>;
  actorId?: string;
  audienceScopeId?: ScopeId;
  sessionId?: string;
  maxChars?: number;
  startedAt?: number;
}

interface MemoryCommitClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface MemoryCaptureContext extends MemoryCaptureMetadata, MemoryOutcomeSink {
  mode: "explicit" | "automatic";
  audienceScopeId?: ScopeId;
  input?: string;
  reply?: string;
  idempotencyKey?: string;
  beforeCommit?: (client: MemoryCommitClient) => Promise<boolean>;
}

export interface MemoryForgetContext extends MemoryOutcomeSink {
  audienceScopeId?: ScopeId;
  idempotencyKey?: string;
  startedAt?: number;
  approve?: (refs: string[]) => Promise<boolean>;
}

export interface MemoryEdit {
  id: string;
  text: string;
}

export interface RoomNotesInput {
  tenant: Tenant;
  scopes: readonly ScopeId[];
  allowed: readonly ScopeId[];
  query: string;
  priorIds: readonly string[];
  sessionId?: string;
  limit?: number;
  readScope?: ScopeId;
}

export interface RoomNoteRow {
  scope: ScopeId;
  fact: MemoryFact;
  matched: boolean;
}

export type NotebookRead = { facts: MemoryFact[] } | { content: string };

export interface MemoryAuthority {
  actorId: string;
  context: "conversation" | "self" | "admin" | "maintenance";
  personAuthority?: true;
}

export function changesNotebookOnly(by: MemoryAuthority | undefined): boolean {
  return by?.context !== "conversation" || !by.actorId.trim();
}

export function brainActsAsPerson(
  by: MemoryAuthority | undefined,
  scopeId: ScopeId,
  audienceScopeId: ScopeId | undefined,
): boolean {
  return (
    !changesNotebookOnly(by) &&
    by!.personAuthority === true &&
    ownPrivateConversation(by!.actorId, scopeId, audienceScopeId)
  );
}

export function turnAuthority(
  actorId: string,
  access: { notebookOnly?: true } | undefined,
  personAuthority?: boolean,
): MemoryAuthority {
  return {
    actorId,
    context: access?.notebookOnly ? "maintenance" : "conversation",
    ...(personAuthority ? { personAuthority: true } : {}),
  };
}

interface MemoryReader {
  actorId: string;
  audienceScopeId?: ScopeId;
}

export interface BoundBrain {
  id: string;
  scope: ScopeId;
  sourceId?: string;
  label: string;
  endpoint: string;
  timeoutMs: number;
  tools: McpRemoteTool[];
}

export interface MemoryService {
  attestActor?: boolean;
  brain?: Pick<BoundBrain, "endpoint" | "timeoutMs">;
  lookupTools?(scopeId: ScopeId, reader: MemoryReader, listing: { allowStale: boolean }): Promise<McpRemoteTool[]>;
  brains?(scopeIds: readonly ScopeId[], reader: MemoryReader): Promise<BoundBrain[]>;
  lookup?(
    scopeId: ScopeId,
    tool: string,
    args: Record<string, unknown>,
    by: MemoryAuthority | undefined,
    context?: {
      audienceScopeId?: ScopeId;
      startedAt?: number;
      signal?: AbortSignal;
      allowStale?: boolean;
      sourceId?: string;
      endpoint?: string;
    },
  ): Promise<CallToolResult>;
  withDisclosure?(access: MemoryDisclosure): MemoryService;
  recall(scopeId: ScopeId, context?: MemoryRecallContext): Promise<MemoryCandidate[]>;
  snapshot?(): Promise<MemoryService>;
  allowsAutomaticNotebookCapture?(scopes: readonly ScopeId[]): Promise<ReadonlySet<ScopeId>>;
  capture(
    scopeId: ScopeId,
    facts: string[],
    at: number,
    by?: MemoryAuthority,
    context?: MemoryCaptureContext,
  ): Promise<number>;
  query(scopeId: ScopeId, q: string, limit?: number, context?: MemoryRecallContext): Promise<MemoryCandidate[]>;
  read(scopeId: ScopeId): Promise<string>;
  readNotebook?(scopeId: ScopeId): Promise<NotebookRead>;
  facts?(scopeId: ScopeId): Promise<MemoryFact[]>;
  roomNotes?(input: RoomNotesInput, context?: MemoryRecallContext): Promise<RoomNoteRow[]>;
  edit?(scopeId: ScopeId, edits: MemoryEdit[], by?: MemoryAuthority, context?: MemoryCaptureMetadata): Promise<void>;
  delete?(scopeId: ScopeId, ids: string[], by?: MemoryAuthority, context?: MemoryForgetContext): Promise<void>;
  pages?(scopeId: ScopeId): Promise<MemoryPage[]>;
  changePages?(
    scopeId: ScopeId,
    changes: readonly PageChange[],
    by?: MemoryAuthority,
    context?: PageChangeContext,
  ): Promise<PageChange[]>;
  metadata?(): Promise<Map<ScopeId, { bytes: number; updatedAt?: number }>>;
}

export async function readMemoryNotebook(memory: MemoryService, scopeId: ScopeId): Promise<NotebookRead> {
  if (memory.readNotebook) return memory.readNotebook(scopeId);
  if (memory.facts) return { facts: await memory.facts(scopeId) };
  return { content: await memory.read(scopeId) };
}

export function queryFacts(
  facts: readonly MemoryFact[],
  q: string,
  limit: number,
  sessionId?: string,
): MemoryCandidate[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return facts
    .filter((fact) => fromOtherSession(fact, sessionId))
    .filter((fact) => terms.every((term) => fact.text.toLowerCase().includes(term)))
    .slice(0, limit)
    .map((fact) => ({ ...factCandidate(fact), text: factLine(fact) }));
}

export function cleanCapturedFact(f: string): string {
  return f
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/^\((\d{4}-\d\d-\d\d)\)\s*/, "on $1: ")
    .replace(/\s+\(said in ([^()]+)\)\s*$/i, " [claimed source: $1]");
}

function editedText(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/^\(\d{4}-\d\d-\d\d\)\s*/, "");
}

export function editedFact(
  scopeId: ScopeId,
  fact: MemoryFact,
  text: string,
  context: MemoryCaptureMetadata | undefined,
  index: number,
): Pick<MemoryFact, "text"> & Partial<MemoryProvenance> {
  const exposure = context ? captureProvenance(scopeId, context, index) : undefined;
  return { text: editedText(text), ...(exposure ? mergeProvenance([fact, exposure], fact.sensitivity) : {}) };
}

function sameProvenance(a: MemoryProvenance, b: MemoryProvenance): boolean {
  return (
    a.sensitivity === b.sensitivity &&
    a.sourceUnknown === b.sourceUnknown &&
    a.sources.length === b.sources.length &&
    a.sources.every((source) => b.sources.includes(source))
  );
}

export function resolveIds(facts: readonly MemoryFact[], ids: readonly string[]): MemoryFact[] {
  const byId = new Map(facts.map((fact) => [fact.id, fact]));
  const wanted = ids.map(parseFactId);
  const missing = [...new Set(wanted.filter((id) => !byId.has(id)))];
  if (missing.length) throw new MemoryFactsMissing(missing);
  return wanted.map((id) => byId.get(id)!);
}

export async function captureFact(
  tx: FactStoreTx,
  existing: Map<string, MemoryFact>,
  fact: Omit<MemoryFact, "id">,
  at: number,
): Promise<{ fact: MemoryFact; added: boolean }> {
  const key = normalizeClaim(fact.text);
  const duplicate = existing.get(key);
  if (duplicate) {
    const merged = mergeProvenance([duplicate, fact], duplicate.sensitivity);
    if (sameProvenance(merged, duplicate)) return { fact: duplicate, added: false };
    await tx.update(duplicate.id, merged, at);
    const updated = { ...duplicate, ...merged };
    existing.set(key, updated);
    return { fact: updated, added: false };
  }
  const added = { ...fact, id: await tx.insert(fact) };
  existing.set(key, added);
  return { fact: added, added: true };
}

export interface FactStoreTx {
  client?: MemoryCommitClient;
  list(): Promise<MemoryFact[]>;
  insert(fact: Omit<MemoryFact, "id">): Promise<string>;
  update(id: string, patch: Partial<Pick<MemoryFact, "text" | keyof MemoryProvenance>>, at: number): Promise<void>;
  remove(ids: readonly string[], at: number): Promise<void>;
  restore(ids: readonly string[], at: number): Promise<MemoryFact[]>;
  file(ids: readonly string[], pageId: string | undefined, at: number): Promise<void>;
  pages(): Promise<MemoryPage[]>;
  insertPage(page: Pick<MemoryPage, "kind" | "title" | "summary">, at: number): Promise<string>;
  updatePage(id: string, patch: Partial<Pick<MemoryPage, "kind" | "title" | "summary">>, at: number): Promise<void>;
  dropEmptyPages(ids: readonly string[], at: number): Promise<string[]>;
  vacated: ReadonlySet<string>;
}

export interface FactStore {
  list(scopeId: ScopeId): Promise<MemoryFact[]>;
  pages(scopeId: ScopeId): Promise<MemoryPage[]>;
  transact<T>(scopeId: ScopeId, fn: (tx: FactStoreTx) => Promise<T>): Promise<T>;
  metadata?(): Promise<Map<ScopeId, { bytes: number; updatedAt?: number }>>;
}

export function createNotebookMemory(store: FactStore): MemoryService {
  return {
    async recall(scopeId) {
      return recentCandidates(await store.list(scopeId));
    },

    async capture(scopeId, facts, at, by, context) {
      const entries = facts.flatMap((raw, index) => {
        const text = cleanCapturedFact(raw);
        return text ? [{ text, provenance: captureProvenance(scopeId, context, index) }] : [];
      });
      if (!entries.length && !context?.beforeCommit) return 0;
      return store.transact(scopeId, async (tx) => {
        if (context?.beforeCommit) {
          if (!tx.client) throw new Error("beforeCommit requires transactional FactStore client");
          if (!(await context.beforeCommit(tx.client))) return 0;
        }
        if (!entries.length) return 0;
        const existing = new Map((await tx.list()).map((fact) => [normalizeClaim(fact.text), fact]));
        let added = 0;
        for (const { text, provenance } of entries) {
          const captured = await captureFact(
            tx,
            existing,
            {
              text,
              ...provenance,
              ...(by?.actorId ? { author: by.actorId } : {}),
              ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
              createdAt: at,
              updatedAt: at,
            },
            at,
          );
          if (captured.added) added++;
        }
        return added;
      });
    },

    async query(scopeId, q, limit = 20, context) {
      return queryFacts(await store.list(scopeId), q, limit, context?.sessionId);
    },

    async read(scopeId) {
      return renderFacts(await store.list(scopeId));
    },

    facts: (scopeId) => store.list(scopeId),

    async edit(scopeId, edits, _by, context) {
      const at = Date.now();
      await store.transact(scopeId, async (tx) => {
        const targets = resolveIds(
          await tx.list(),
          edits.map((edit) => edit.id),
        );
        for (const [index, fact] of targets.entries())
          await tx.update(fact.id, editedFact(scopeId, fact, edits[index]!.text, context, index), at);
      });
    },

    async delete(scopeId, ids) {
      await store.transact(scopeId, async (tx) => {
        const targets = resolveIds(await tx.list(), ids);
        const at = Date.now();
        await tx.remove(
          targets.map((fact) => fact.id),
          at,
        );
        await tx.dropEmptyPages(
          targets.flatMap((fact) => (fact.pageId && !readByAll(scopeId, fact) ? [fact.pageId] : [])),
          at,
        );
      });
    },

    ...(store.metadata ? { metadata: () => store.metadata!() } : {}),
  };
}
