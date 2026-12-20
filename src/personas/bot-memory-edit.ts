import type { StandingEdit } from "../memory/page-store.ts";
import type { ScopeId } from "../types.ts";
import { untrustedText } from "../util/text.ts";
import {
  applyChanges,
  askModel,
  changesOf,
  notebookInput,
  shownPages,
  type AppliedChange,
  type PageModelDeps,
} from "./bot-page-changes.ts";

export const EDIT_TEXT_CHARS = 2_000;
const EDIT_PAGE_CHARS = 60_000;

const EDIT_PROMPT = `An editor of a Bot's memory notebook typed an instruction about what the notebook should say. Apply it to the pages now. You see the index, the pages in full, the standing edits already in force, and the new instruction.
Output ONLY JSON: {"forget": true|false, "changes": [...]} with entries:
- {"op": "create", "name": "...", "description": "one line saying when the page is useful", "type": "user|feedback|project|reference", "body": "Markdown"} when the instruction states something no page covers.
- {"op": "update", "slug": "...", "name": "...", "description": "...", "type": "...", "body": "the complete new body"} for a page shown in full.
- {"op": "delete", "slug": "..."} for a page that holds nothing once the instruction is applied.
Set "forget" to true when the instruction asks to remove or stop remembering information, false when it corrects or adds information.
Rules:
- Change only what the instruction is about; leave every other claim as it is, and keep the standing edits satisfied.
- When removing information, remove it wholly: from bodies, names and descriptions, on every page that mentions it.
- When stating something new, record it with "(editor instruction, YYYY-MM-DD)" as its source, using today's date.
- Link related pages with [[slug]], only to pages that exist.
If no page needs changing, output {"forget": false, "changes": []}.`;

export class EditInvalid extends Error {}

export async function applyMemoryEdit(
  deps: PageModelDeps,
  scope: ScopeId,
  text: string,
  authorId: string,
): Promise<{ edit: StandingEdit; changes: AppliedChange[] }> {
  const instruction = text.trim();
  if (!instruction) throw new EditInvalid("An edit needs some text.");
  if (instruction.length > EDIT_TEXT_CHARS) throw new EditInvalid(`An edit is at most ${EDIT_TEXT_CHARS} characters.`);
  const [pages, edits] = await Promise.all([deps.pages.list(scope), deps.pages.edits(scope)]);
  const shown = shownPages(pages, new Set(), EDIT_PAGE_CHARS);
  const json = await askModel(deps, EDIT_PROMPT, [
    ...notebookInput(pages, shown, edits),
    `Today: ${new Date().toISOString().slice(0, 10)}`,
    `New instruction:\n${untrustedText(instruction)}`,
  ]);
  const edit = await deps.pages.addEdit(scope, instruction, authorId);
  const changes = await applyChanges(
    deps.pages,
    scope,
    changesOf(json),
    { all: new Map(pages.map((page) => [page.slug, page])), shown: new Set(shown.map((page) => page.slug)) },
    { actorId: authorId, source: "edit" },
    {},
  );
  if (json.forget === true)
    for (const change of changes) if (change.op !== "create") await deps.pages.scrub(scope, change.slug);
  return { edit, changes };
}
