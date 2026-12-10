import type { FeatureFlagStore } from "../feature-flags.ts";
import { personalScope, type ScopeId } from "../types.ts";
import { isObj } from "../util/objects.ts";
import { flatText } from "../util/text.ts";
import {
  MemoryFactsMissing,
  MemoryPageRefused,
  captureProvenance,
  normalizeClaim,
  parseFactId,
  type MemoryCaptureMetadata,
  type MemoryFact,
} from "./facts.ts";
import {
  captureFact,
  cleanCapturedFact,
  editedFact,
  resolveIds,
  type FactStore,
  type FactStoreTx,
  type MemoryService,
} from "./memory-service.ts";

const PAGE_KINDS = ["profile", "topic", "area", "person"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

export const isPageKind = (value: unknown): value is PageKind => PAGE_KINDS.includes(value as PageKind);

export interface MemoryPage {
  id: string;
  kind: PageKind;
  title: string;
  summary: string;
  updatedAt: number;
  veiled?: boolean;
}

export interface PageChangeContext extends MemoryCaptureMetadata {
  sees?(fact: MemoryFact): Promise<boolean>;
}

export type PageChange =
  | { type: "page"; id?: string; key?: string; kind?: PageKind; title?: string; summary?: string }
  | { type: "removePage"; id: string }
  | { type: "restorePage"; id: string }
  | { type: "add"; text: string; page?: string }
  | { type: "edit"; id: string; text: string }
  | { type: "move"; ids: string[]; page?: string }
  | { type: "remove"; ids: string[] }
  | { type: "restore"; ids: string[] };

export const changeTexts = (changes: readonly PageChange[]): string[] =>
  changes.flatMap((change) => (change.type === "add" || change.type === "edit" ? [change.text] : []));

export const isId = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && [...value].every((char) => char >= "0" && char <= "9");

const idList = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value) || !value.length) return undefined;
  const ids = value.map((id) => (typeof id === "string" ? parseFactId(id) : id));
  return ids.every(isId) ? ids : undefined;
};

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

function parseChange(raw: unknown): PageChange | undefined {
  if (!isObj(raw)) return undefined;
  const named = typeof raw.page === "string" && raw.page ? { page: raw.page } : undefined;
  const page = raw.page === undefined ? {} : named;
  const ids = idList(raw.ids);
  switch (raw.type) {
    case "page": {
      const title = raw.title === undefined ? undefined : text(raw.title) && flatText(String(raw.title));
      const fields = {
        ...(isPageKind(raw.kind) ? { kind: raw.kind } : {}),
        ...(title ? { title } : {}),
        ...(typeof raw.summary === "string" ? { summary: raw.summary.trim() } : {}),
      };
      if ((raw.kind !== undefined && !fields.kind) || (raw.title !== undefined && !title)) return undefined;
      if (isId(raw.id)) return { type: "page", id: raw.id, ...fields };
      if (raw.id !== undefined || !fields.kind || !fields.title) return undefined;
      return { type: "page", ...(typeof raw.key === "string" && raw.key ? { key: raw.key } : {}), ...fields };
    }
    case "removePage":
    case "restorePage":
      return isId(raw.id) ? { type: raw.type, id: raw.id } : undefined;
    case "add":
      return text(raw.text) && page ? { type: "add", text: String(raw.text), ...page } : undefined;
    case "edit": {
      const id = typeof raw.id === "string" ? parseFactId(raw.id) : undefined;
      return isId(id) && text(raw.text) ? { type: "edit", id, text: String(raw.text) } : undefined;
    }
    case "move":
      return ids && page ? { type: "move", ids, ...page } : undefined;
    case "remove":
    case "restore":
      return ids ? { type: raw.type, ids } : undefined;
    default:
      return undefined;
  }
}

export function parsePageChanges(value: unknown): PageChange[] | string {
  if (!Array.isArray(value) || !value.length) return "changes (non-empty array) required";
  const changes = value.map(parseChange);
  const bad = changes.findIndex((change) => !change);
  return bad < 0 ? (changes as PageChange[]) : `change ${bad} is not a valid page change`;
}

async function applyPageChanges(
  tx: FactStoreTx,
  scopeId: ScopeId,
  changes: readonly PageChange[],
  at: number,
  author: string | undefined,
  context: PageChangeContext | undefined,
): Promise<PageChange[]> {
  let facts = await tx.list();
  const pages = new Map((await tx.pages()).map((page) => [page.id, page]));
  const keys = new Map<string, string>();
  const undo: PageChange[] = [];
  const standing = [...pages.values()];
  const settle = new Map<string, string>();
  const seen = async (held: readonly MemoryFact[]): Promise<boolean[]> =>
    Promise.all(held.map((fact) => context?.sees?.(fact) ?? true));
  const held = (): Map<string, string> =>
    new Map(
      [...Map.groupBy(facts, (fact) => fact.pageId ?? "")].map(([id, on]) => [
        id,
        on
          .map((fact) => `${fact.id}:${fact.text}`)
          .toSorted()
          .join("\n"),
      ]),
    );
  const before = held();
  const visible = await seen(facts);
  const listed = new Set(facts.flatMap((fact, index) => (visible[index] ? [fact.pageId] : [])));
  const pageOf = (ref: string | undefined): string | undefined => {
    if (ref === undefined) return undefined;
    const id = keys.get(ref) ?? ref;
    const hidden = context?.sees && !listed.has(id) && facts.some((fact) => fact.pageId === id);
    if (!pages.has(id) || hidden) throw new MemoryPageRefused(`No memory page ${ref} here. Nothing was changed.`);
    return id;
  };
  const titled = (title: string, except?: string): MemoryPage | undefined =>
    [...pages.values()].find((page) => page.id !== except && normalizeClaim(page.title) === normalizeClaim(title));
  const move = async (targets: readonly MemoryFact[], pageId: string | undefined) => {
    const moving = targets.filter((fact) => fact.pageId !== pageId);
    if (!moving.length) return;
    for (const from of new Set(moving.map((fact) => fact.pageId)))
      undo.push({
        type: "move",
        ids: moving.filter((fact) => fact.pageId === from).map((fact) => fact.id),
        ...(from ? { page: from } : {}),
      });
    await tx.file(
      moving.map((fact) => fact.id),
      pageId,
      at,
    );
    const moved = new Set(moving);
    facts = facts.map((fact) => {
      if (!moved.has(fact)) return fact;
      const { pageId: _from, ...rest } = fact;
      return { ...rest, ...(pageId ? { pageId } : {}) };
    });
  };
  let written = 0;
  for (const change of changes) {
    switch (change.type) {
      case "page": {
        const { kind, title, summary } = change;
        const taken = title ? titled(title, change.id) : undefined;
        const emptied = taken && !facts.some((fact) => fact.pageId === taken.id) ? taken.id : undefined;
        const existing = change.id === undefined ? emptied : pageOf(change.id);
        if (taken && taken.id !== existing)
          throw new MemoryPageRefused(`A memory page titled "${title}" already exists. Nothing was changed.`);
        if (existing !== undefined) {
          const page = pages.get(existing)!;
          if (change.key) keys.set(change.key, page.id);
          if (summary !== undefined) settle.set(page.id, summary);
          const patch = {
            ...(kind && kind !== page.kind ? { kind } : {}),
            ...(title && title !== page.title ? { title } : {}),
          };
          if (!Object.keys(patch).length) break;
          await tx.updatePage(page.id, patch, at);
          pages.set(page.id, { ...page, ...patch, updatedAt: at });
          undo.push({
            type: "page",
            id: page.id,
            ...(patch.kind ? { kind: page.kind } : {}),
            ...(patch.title ? { title: page.title } : {}),
          });
          break;
        }
        if (!kind || !title) throw new MemoryPageRefused("A new memory page needs a kind and a title.");
        const page = { kind, title, summary: summary ?? "" };
        const id = await tx.insertPage(page, at);
        pages.set(id, { ...page, id, updatedAt: at });
        if (page.summary) settle.set(id, page.summary);
        if (change.key) keys.set(change.key, id);
        undo.push({ type: "removePage", id });
        break;
      }
      case "removePage": {
        const id = pageOf(change.id)!;
        const gone = facts.filter((fact) => fact.pageId === id);
        await tx.removePage(id, at);
        pages.delete(id);
        settle.delete(id);
        facts = facts.filter((fact) => fact.pageId !== id);
        if (gone.length) undo.push({ type: "restore", ids: gone.map((fact) => fact.id) });
        undo.push({ type: "restorePage", id });
        break;
      }
      case "restorePage": {
        const page = await tx.restorePage(change.id, at);
        if (!page) throw new MemoryPageRefused(`No removed memory page ${change.id} here. Nothing was changed.`);
        pages.set(page.id, page);
        undo.push({ type: "removePage", id: change.id });
        break;
      }
      case "add": {
        const pageId = pageOf(change.page);
        const provenance = captureProvenance(scopeId, context, written++);
        const cleaned = cleanCapturedFact(change.text);
        if (!cleaned) break;
        const existing = new Map(facts.map((fact) => [normalizeClaim(fact.text), fact]));
        const { fact, added } = await captureFact(
          tx,
          existing,
          {
            text: cleaned,
            ...provenance,
            ...(author ? { author } : {}),
            ...(pageId ? { pageId } : {}),
            createdAt: at,
            updatedAt: at,
          },
          at,
        );
        if (added) {
          facts.push(fact);
          undo.push({ type: "remove", ids: [fact.id] });
          break;
        }
        facts = facts.map((known) => (known.id === fact.id ? fact : known));
        if (pageId) await move([fact], pageId);
        break;
      }
      case "edit": {
        const [fact] = resolveIds(facts, [change.id]);
        const patch = editedFact(scopeId, fact!, change.text, context, written++);
        await tx.update(fact!.id, patch, at);
        facts = facts.map((other) => (other === fact ? { ...other, ...patch, updatedAt: at } : other));
        undo.push({ type: "edit", id: fact!.id, text: fact!.text });
        break;
      }
      case "move":
        await move(resolveIds(facts, change.ids), pageOf(change.page));
        break;
      case "remove": {
        const ids = resolveIds(facts, change.ids).map((fact) => fact.id);
        await tx.remove(ids, at);
        facts = facts.filter((fact) => !ids.includes(fact.id));
        undo.push({ type: "restore", ids });
        break;
      }
      case "restore": {
        const back = await tx.restore(change.ids, at);
        if ((await seen(back)).includes(false)) throw new MemoryFactsMissing(change.ids);
        for (const fact of back) listed.add(fact.pageId);
        facts.push(...back);
        undo.push({ type: "remove", ids: change.ids });
        break;
      }
    }
  }
  for (const [id, summary] of settle) if (pages.has(id)) await tx.updatePage(id, { summary }, at);
  const now = new Map((await tx.pages()).map((page) => [page.id, page.summary]));
  const after = held();
  const summaries = standing.flatMap(({ id, summary }): PageChange[] => {
    const cleared = summary !== "" && before.get(id) !== after.get(id);
    return cleared || (now.get(id) ?? "") !== summary ? [{ type: "page", id, summary }] : [];
  });
  return [...undo.reverse(), ...summaries];
}

export function notebookPages(store: FactStore): Required<Pick<MemoryService, "pages" | "changePages">> {
  return {
    pages: (scopeId) => store.pages(scopeId),
    changePages: (scopeId, changes, by, context) =>
      store.transact(scopeId, (tx) => applyPageChanges(tx, scopeId, changes, Date.now(), by?.actorId, context)),
  };
}

interface NotebookFact {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
}

interface NotebookPage extends MemoryPage {
  facts: NotebookFact[];
}

export interface PagedNotebook {
  pages: NotebookPage[];
  unfiled: NotebookFact[];
}

export const memoryPagesOn = (flags: Pick<FeatureFlagStore, "enabled">, principalId: string): Promise<boolean> =>
  flags.enabled("hybrid_memory", personalScope(principalId));

export async function pagedNotebook(memory: MemoryService, scopeId: ScopeId): Promise<PagedNotebook> {
  const [pages, facts] = await Promise.all([memory.pages?.(scopeId) ?? [], memory.facts?.(scopeId) ?? []]);
  const shown = ({ id, text, createdAt, updatedAt }: MemoryFact): NotebookFact => ({ id, text, createdAt, updatedAt });
  const listed = new Set(pages.map((page) => page.id));
  const byPage = Map.groupBy(facts, (fact) => (fact.pageId && listed.has(fact.pageId) ? fact.pageId : ""));
  return {
    pages: pages.map((page) => {
      const filed = (byPage.get(page.id) ?? []).map(shown);
      return { ...page, updatedAt: Math.max(page.updatedAt, ...filed.map((fact) => fact.updatedAt)), facts: filed };
    }),
    unfiled: (byPage.get("") ?? []).map(shown),
  };
}
