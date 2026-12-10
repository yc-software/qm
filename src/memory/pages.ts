import type { ScopeId } from "../types.ts";
import { hashId } from "../util/crypto.ts";
import { isObj } from "../util/objects.ts";
import { flatText } from "../util/text.ts";
import {
  MemoryFactsMissing,
  MemoryPageRefused,
  captureProvenance,
  normalizeClaim,
  parseFactId,
  readByAll,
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

export const PAGE_KINDS = ["profile", "topic", "area", "person"] as const;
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
  | { type: "page"; id: string; kind?: PageKind; title?: string; summary?: string; holding?: string }
  | { type: "page"; key: string; kind: PageKind; title: string; summary?: string; holding?: string }
  | { type: "removePage"; id: string }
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

export const UNFILED = "unfiled";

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
        ...(typeof raw.holding === "string" ? { holding: raw.holding } : {}),
      };
      if ((raw.kind !== undefined && !fields.kind) || (raw.title !== undefined && !title)) return undefined;
      if (isId(raw.id)) return { type: "page", id: raw.id, ...fields };
      if (raw.id !== undefined || !fields.kind || !title || !text(raw.key)) return undefined;
      return { type: "page", key: String(raw.key), ...fields, kind: fields.kind, title };
    }
    case "removePage":
      return isId(raw.id) ? { type: "removePage", id: raw.id } : undefined;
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

const holding = (facts: readonly MemoryFact[], page: string): string =>
  hashId(facts.flatMap((fact) => (fact.pageId === page ? [`${fact.id} ${fact.text}`] : [])).sort());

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
  const drafts = new Map<string, Pick<MemoryPage, "kind" | "title" | "summary"> & { holding?: string }>();
  const undo: PageChange[] = [];
  const standing = [...pages.values()];
  const over = new Map(standing.map((page) => [page.id, holding(facts, page.id)]));
  const settle = new Map<string, { summary: string; holding?: string }>();
  const seen = async (held: readonly MemoryFact[]): Promise<boolean[]> =>
    Promise.all(held.map((fact) => context?.sees?.(fact) ?? true));
  const visible = await seen(facts);
  const unseen = new Set(facts.flatMap((fact, index) => (visible[index] ? [] : [fact.id])));
  const listed = new Set(facts.flatMap((fact, index) => (visible[index] ? [fact.pageId] : [])));
  const held = new Set(facts.map((fact) => fact.pageId));
  const bare = standing.filter((page) => !held.has(page.id));
  const removed: string[] = [];
  const leave = (gone: readonly MemoryFact[]) =>
    removed.push(...gone.flatMap((fact) => (fact.pageId && !readByAll(scopeId, fact) ? [fact.pageId] : [])));
  const pageOf = async (ref: string | undefined): Promise<string | undefined> => {
    if (ref === undefined) return undefined;
    const draft = drafts.get(ref);
    if (!draft) {
      const made = keys.get(ref);
      if (!made && !(pages.has(ref) && (listed.has(ref) || !held.has(ref))))
        throw new MemoryPageRefused(`No memory page ${ref} here. Nothing was changed.`);
      return made ?? ref;
    }
    const { holding: _over, ...made } = draft;
    const id = await tx.insertPage(made, at);
    drafts.delete(ref);
    keys.set(ref, id);
    pages.set(id, { ...made, id, updatedAt: at });
    if (draft.summary) settle.set(id, draft);
    undo.push({ type: "removePage", id });
    return id;
  };
  const earlier = (id: string, summary: string) => {
    const written = summary && over.get(id);
    return { summary, ...(written ? { holding: written } : {}) };
  };
  const again = ({ id, kind, title, summary }: MemoryPage): PageChange => ({
    type: "page",
    key: id,
    kind,
    title,
    ...earlier(id, summary),
  });
  const backTo = (left: readonly MemoryFact[]) => {
    for (const [from, on] of Map.groupBy(left, (fact) => fact.pageId))
      undo.push({ type: "move", ids: on.map((fact) => fact.id), ...(from ? { page: from } : {}) });
  };
  const move = async (targets: readonly MemoryFact[], pageId: string | undefined) => {
    const moving = targets.filter((fact) => fact.pageId !== pageId);
    if (!moving.length) return;
    backTo(moving);
    leave(moving);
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
        const sent = { summary: summary ?? "", ...(change.holding ? { holding: change.holding } : {}) };
        if (title && normalizeClaim(title) === UNFILED)
          throw new MemoryPageRefused(`A memory page cannot be titled "${title}". Nothing was changed.`);
        if ("key" in change) {
          drafts.set(change.key, { kind: change.kind, title: change.title, ...sent });
          break;
        }
        const page = pages.get((await pageOf(change.id))!)!;
        if (summary !== undefined) settle.set(page.id, sent);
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
      case "removePage": {
        const page = pages.get((await pageOf(change.id))!)!;
        const gone = facts.filter((fact) => fact.pageId === page.id);
        await tx.remove(
          gone.map((fact) => fact.id),
          at,
        );
        pages.delete(page.id);
        await tx.dropEmptyPages([page.id], at);
        facts = facts.filter((fact) => fact.pageId !== page.id);
        if (gone.length) {
          backTo(gone);
          undo.push({ type: "restore", ids: gone.map((fact) => fact.id) });
        }
        undo.push(again(page));
        break;
      }
      case "add": {
        const cleaned = cleanCapturedFact(change.text);
        if (!cleaned) break;
        const pageId = await pageOf(change.page);
        const provenance = captureProvenance(scopeId, context, written++);
        const existing = new Map(
          facts.filter((fact) => !unseen.has(fact.id)).map((fact) => [normalizeClaim(fact.text), fact]),
        );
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
        await move(resolveIds(facts, change.ids), await pageOf(change.page));
        break;
      case "remove": {
        const gone = resolveIds(facts, change.ids);
        const ids = gone.map((fact) => fact.id);
        await tx.remove(ids, at);
        facts = facts.filter((fact) => !ids.includes(fact.id));
        backTo(gone);
        leave(gone);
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
  for (const id of await tx.dropEmptyPages(removed, at)) {
    const page = pages.get(id);
    pages.delete(id);
    if (page) undo.push(again(page));
  }
  for (const key of drafts.keys()) await pageOf(key);
  const filled = new Set(facts.map((fact) => fact.pageId));
  for (const [id, { summary, holding: written }] of settle) {
    const stands = filled.has(id) && (written === undefined || written === holding(facts, id));
    if (pages.has(id)) await tx.updatePage(id, { summary: stands ? summary : "" }, at);
  }
  const guarded = new Set(facts.flatMap((fact) => (readByAll(scopeId, fact) ? [] : [fact.pageId])));
  const refilled = bare.filter((page) => pages.has(page.id) && guarded.has(page.id));
  const now = new Map((await tx.pages()).map((page) => [page.id, page.summary]));
  const summaries = standing.flatMap(({ id, summary }): PageChange[] => {
    const cleared = summary !== "" && tx.vacated.has(id);
    const kept = pages.has(id) && !refilled.some((page) => page.id === id);
    return kept && (cleared || now.get(id) !== summary) ? [{ type: "page", id, ...earlier(id, summary) }] : [];
  });
  return [...undo.reverse(), ...refilled.map(again), ...summaries];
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
  deletedWhenEmptied?: true;
}

export interface PagedNotebook {
  pages: NotebookPage[];
  unfiled: NotebookFact[];
}

export async function pagedNotebook(memory: MemoryService, scopeId: ScopeId): Promise<PagedNotebook> {
  const [pages, facts] = await Promise.all([memory.pages?.(scopeId) ?? [], memory.facts?.(scopeId) ?? []]);
  const shown = ({ id, text, createdAt, updatedAt }: MemoryFact): NotebookFact => ({ id, text, createdAt, updatedAt });
  const listed = new Set(pages.map((page) => page.id));
  const byPage = Map.groupBy(facts, (fact) => (fact.pageId && listed.has(fact.pageId) ? fact.pageId : ""));
  return {
    pages: pages.map((page) => {
      const held = byPage.get(page.id) ?? [];
      const filed = held.map(shown);
      return {
        ...page,
        updatedAt: Math.max(page.updatedAt, ...filed.map((fact) => fact.updatedAt)),
        facts: filed,
        ...(page.veiled || !held.every((fact) => readByAll(scopeId, fact))
          ? { deletedWhenEmptied: true as const }
          : {}),
      };
    }),
    unfiled: (byPage.get("") ?? []).map(shown),
  };
}
