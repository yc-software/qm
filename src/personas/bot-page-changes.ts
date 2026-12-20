import type { ModelUtilities } from "../agent/agent.ts";
import { dateStr } from "../memory/notebook.ts";
import type { PageStore, PageWriter, StandingEdit } from "../memory/page-store.ts";
import {
  PAGE_TYPES,
  PageChanged,
  PageInvalid,
  pageIndexLine,
  pageSlug,
  type MemoryPage,
  type PageDraft,
  type PageOp,
} from "../memory/pages.ts";
import { fencedCodeBlocks } from "../util/markdown.ts";
import { outermostJsonObject, untrustedText } from "../util/text.ts";

export interface PageModelDeps {
  agent: Pick<ModelUtilities, "oneShot">;
  pages: PageStore;
}

export type Counts = Record<string, number>;

export const bump = (counts: Counts, key: string, by = 1) => {
  counts[key] = (counts[key] ?? 0) + by;
};

function modelJson(out: string | undefined): Record<string, unknown> {
  const trimmed = out?.trim() ?? "";
  if (!trimmed) throw new Error("the model returned nothing");
  const body = fencedCodeBlocks(trimmed)[0]?.body ?? trimmed;
  const parsed: unknown = JSON.parse(outermostJsonObject(body) ?? body);
  const changes = parsed && typeof parsed === "object" ? (parsed as { changes?: unknown }).changes : undefined;
  if (!Array.isArray(changes))
    throw new Error(`expected {"changes": [...]} from the model, got ${trimmed.length} characters without it`);
  return parsed as Record<string, unknown>;
}

export const changesOf = (json: Record<string, unknown>): Record<string, unknown>[] =>
  (json.changes as unknown[]).filter((c): c is Record<string, unknown> => !!c && typeof c === "object");

export const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export function draftOf(change: Record<string, unknown>): Partial<PageDraft> {
  const type = PAGE_TYPES.find((t) => t === change.type);
  return {
    ...(str(change.name) ? { name: str(change.name)! } : {}),
    ...(str(change.description) ? { description: str(change.description)! } : {}),
    ...(type ? { type } : {}),
    ...(str(change.body) ? { body: str(change.body)! } : {}),
  };
}

const pageInFull = (page: MemoryPage) =>
  `<page slug="${page.slug}" version="${page.version}" type="${page.type}" updated="${dateStr(page.updatedAt)}">\n# ${page.name}\n${page.description}\n\n${page.body}\n</page>`;

const indexOf = (pages: readonly MemoryPage[]) =>
  pages.map((page) => `${pageIndexLine(page)} (slug ${page.slug}, version ${page.version})`).join("\n");

export function shownPages(pages: readonly MemoryPage[], first: ReadonlySet<string>, budget: number): MemoryPage[] {
  const ordered = [...pages].sort(
    (a, b) => Number(first.has(b.slug)) - Number(first.has(a.slug)) || b.updatedAt - a.updatedAt,
  );
  const shown: MemoryPage[] = [];
  let room = budget;
  for (const page of ordered) {
    const size = pageInFull(page).length;
    if (size > room) continue;
    room -= size;
    shown.push(page);
  }
  return shown;
}

export const STANDING_EDITS_RULE =
  "Standing edits are instructions from the Bot's editors about what its memory says. They outrank the conversation and the current pages: never write anything a standing edit rules out, and make every page you write agree with them.";

export function notebookInput(
  pages: readonly MemoryPage[],
  shown: readonly MemoryPage[],
  edits: readonly StandingEdit[],
): string[] {
  return [
    `Index:\n${untrustedText(indexOf(pages) || "(empty)")}`,
    shown.length ? `Pages in full:\n${untrustedText(shown.map(pageInFull).join("\n\n"))}` : "",
    edits.length
      ? `Standing edits, oldest first:\n${untrustedText(edits.map((e) => `- [${dateStr(e.createdAt)}] ${e.text}`).join("\n"))}`
      : "",
  ];
}

export interface AppliedChange {
  slug: string;
  name: string;
  op: PageOp;
  version: number;
}

export async function applyChanges(
  pages: PageStore,
  scope: MemoryPage["scope"],
  changes: readonly Record<string, unknown>[],
  known: { all: ReadonlyMap<string, MemoryPage>; shown: ReadonlySet<string> },
  by: PageWriter,
  counts: Counts,
): Promise<AppliedChange[]> {
  const applied: AppliedChange[] = [];
  for (const proposed of changes) {
    const named = proposed.op === "create" ? str(proposed.name) : undefined;
    const same = named ? known.all.get(pageSlug(named)) : undefined;
    const change: Record<string, unknown> = same ? { op: "append", slug: same.slug, text: proposed.body } : proposed;
    const slug = str(change.slug);
    const page = slug ? known.all.get(slug) : undefined;
    const draft = draftOf(change);
    try {
      if (change.op === "create" && draft.name) {
        const saved = await pages.create(scope, draft, by);
        applied.push({ slug: saved.slug, name: saved.name, op: "create", version: saved.version });
        bump(counts, "created");
      } else if (change.op === "update" && page && known.shown.has(page.slug)) {
        const saved = await pages.write(scope, page.slug, { ...page, ...draft }, { ...by, ifVersion: page.version });
        applied.push({ slug: saved.slug, name: saved.name, op: "edit", version: saved.version });
        bump(counts, "updated");
      } else if (change.op === "append" && page && str(change.text)) {
        if (page.body.includes(str(change.text)!)) bump(counts, "skipped");
        else {
          const body = `${page.body}\n\n${str(change.text)!}`;
          const saved = await pages.write(scope, page.slug, { ...page, body }, { ...by, ifVersion: page.version });
          applied.push({ slug: saved.slug, name: saved.name, op: "edit", version: saved.version });
          bump(counts, "appended");
        }
      } else if (change.op === "delete" && page) {
        const version = await pages.remove(scope, page.slug, { ...by, ifVersion: page.version });
        applied.push({ slug: page.slug, name: page.name, op: "delete", version });
        bump(counts, "deleted");
      } else bump(counts, "ignored");
    } catch (e) {
      if (e instanceof PageInvalid) bump(counts, "invalid");
      else if (e instanceof PageChanged) bump(counts, "stale");
      else throw e;
    }
  }
  return applied;
}

export async function editsMoved(
  pages: PageStore,
  scope: MemoryPage["scope"],
  read: readonly StandingEdit[],
): Promise<boolean> {
  const seen = new Set(read.map((edit) => edit.id));
  return (await pages.edits(scope)).some((edit) => !seen.has(edit.id));
}

export async function askModel(
  deps: PageModelDeps,
  system: string,
  input: readonly string[],
): Promise<Record<string, unknown>> {
  if (!deps.agent.oneShot) throw new Error("bot memory: no model is configured");
  return modelJson(await deps.agent.oneShot(system, input.filter(Boolean).join("\n\n"), "memory_capture"));
}
