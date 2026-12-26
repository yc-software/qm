import type { ModelUtilities } from "../agent/agent.ts";
import { dateStr } from "../memory/facts.ts";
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
import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { renderExchanges, type Exchange } from "./bot-exchanges.ts";
import { isObj } from "../util/objects.ts";
import { untrustedText } from "../util/text.ts";

export interface PageModelDeps {
  agent: Pick<ModelUtilities, "structured" | "contextTokenBudget">;
  pages: PageStore;
}

export type Counts = Record<string, number>;

export const bump = (counts: Counts, key: string, by = 1) => {
  counts[key] = (counts[key] ?? 0) + by;
};

const TEXT = { type: "string" };

export const changesSchema = (ops: readonly string[], envelope: Record<string, unknown> = {}) => ({
  type: "object",
  properties: {
    ...envelope,
    changes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: ops },
          slug: TEXT,
          name: TEXT,
          description: TEXT,
          type: { type: "string", enum: PAGE_TYPES },
          body: TEXT,
          text: TEXT,
          into: TEXT,
          from: { type: "array", items: TEXT },
        },
        required: ["op"],
      },
    },
  },
  required: [...Object.keys(envelope), "changes"],
});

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
  JSON.stringify({
    slug: page.slug,
    version: page.version,
    type: page.type,
    updated: dateStr(page.updatedAt),
    name: page.name,
    description: page.description,
    body: page.body,
  });

const indexOf = (pages: readonly MemoryPage[]) =>
  pages.map((page) => `${pageIndexLine(page)} (slug ${page.slug}, version ${page.version})`).join("\n");

function shownPages(
  pages: readonly MemoryPage[],
  first: ReadonlySet<string>,
  reserve: (text: string) => boolean,
): MemoryPage[] {
  const ordered = [...pages].sort(
    (a, b) => Number(first.has(b.slug)) - Number(first.has(a.slug)) || b.updatedAt - a.updatedAt,
  );
  return ordered.filter((page) => reserve(pageInFull(page)));
}

export const STANDING_EDITS_RULE =
  "Standing edits are instructions from the Bot's editors about what its memory says. They outrank the conversation and the current pages: never write anything a standing edit rules out, and make every page you write agree with them.";

export const UNCONFIRMED_ACTIONS_RULE =
  "Something drafted, proposed, planned or requested has not happened: never record a draft as sent, a plan as done or a request as fulfilled, and record an action as done only when a person says it happened.";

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

class NotebookContextExceeded extends Error {}

export async function reviewNotebook(
  deps: PageModelDeps,
  { system, schema }: { system: string; schema: Record<string, unknown> },
  pages: readonly MemoryPage[],
  first: ReadonlySet<string>,
  edits: readonly StandingEdit[],
  turns: readonly Exchange[][],
  counts: Counts,
  pass: "extract" | "dream",
) {
  const budget = deps.agent.contextTokenBudget?.() ?? HISTORY_BUDGET_DEFAULT_TOKENS;
  counts.contextTokenBudget = budget;
  const extracting = pass === "extract";
  const changed = extracting && first.size ? `Already changed during this conversation:\n${[...first].join(", ")}` : "";
  const heading = extracting ? "New conversation to review:" : "Recent conversation:";
  const tokens = (text: string) => countTokensUntilOverBudget(text, budget);
  let room =
    budget - tokens([system, ...notebookInput(pages, [], edits), changed, heading, "Pages in full:\n"].join("\n\n"));
  if (room < 0) throw new NotebookContextExceeded(`Index and standing edits exceed contextTokenBudget=${budget}`);
  const reserve = (text: string) => {
    const size = tokens(`\n\n${untrustedText(text)}`);
    if (size > room) return false;
    room -= size;
    return true;
  };
  const selected: Exchange[][] = [];
  const takeTurns = () => {
    for (const turn of turns) {
      if (!reserve(renderExchanges(turn))) break;
      selected.push(turn);
    }
    if (selected.length < turns.length)
      bump(counts, extracting ? "turnsDeferred" : "evidenceTurnsOmitted", turns.length - selected.length);
    if (extracting && !selected.length)
      throw new NotebookContextExceeded(`First turn does not fit contextTokenBudget=${budget} (${room} tokens free)`);
  };
  if (extracting) takeTurns();
  const shown = shownPages(pages, first, reserve);
  bump(counts, "pages", pages.length);
  bump(counts, "pagesShown", shown.length);
  if (shown.length < pages.length) bump(counts, "pagesIndexOnly", pages.length - shown.length);
  if (!extracting) {
    if (!shown.length)
      throw new NotebookContextExceeded(`No page fits contextTokenBudget=${budget} (${room} tokens free)`);
    takeTurns();
    selected.reverse();
  }
  const exchanges = selected.flat();
  bump(counts, extracting ? "exchanges" : "evidenceExchanges", exchanges.length);
  const json = await askModel(deps, { system, schema }, [
    ...notebookInput(pages, shown, edits),
    changed,
    exchanges.length ? `${heading}\n${untrustedText(renderExchanges(exchanges))}` : "",
  ]);
  return { json, shown, reviewedTurns: selected.length };
}

export function rejectedChange(counts: Counts, e: unknown): void {
  if (e instanceof PageInvalid) {
    bump(counts, "invalid");
    bump(counts, `invalid: ${e.message}`);
  } else if (e instanceof PageChanged) {
    bump(counts, "stale");
    bump(counts, "versionConflict");
  } else throw e;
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
  const existing = new Set(known.all.keys());
  for (const change of changes) {
    const slug = str(change.slug);
    const page = slug ? known.all.get(slug) : undefined;
    const draft = draftOf(change);
    try {
      if (change.op === "create") {
        if (draft.name && existing.has(pageSlug(draft.name))) {
          bump(counts, "duplicateCreateRejected");
          continue;
        }
        const saved = await pages.create(scope, draft, by);
        existing.add(saved.slug);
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
      rejectedChange(counts, e);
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
  { system, schema }: { system: string; schema: Record<string, unknown> },
  input: readonly string[],
): Promise<Record<string, unknown>> {
  const reply = await deps.agent.structured?.(system, input.filter(Boolean).join("\n\n"), schema, "memory_capture");
  if (reply === undefined) throw new Error("bot memory: no model is configured");
  if (!isObj(reply) || !Array.isArray(reply.changes))
    throw new Error(
      `expected {"changes": [...]} from the model, got ${isObj(reply) ? `an object with keys ${JSON.stringify(Object.keys(reply))}` : typeof reply}`,
    );
  return reply;
}
