import { HISTORY_BUDGET_DEFAULT_TOKENS } from "../model/pi-models.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import type { StandingEdit } from "../memory/page-store.ts";
import { checkedDraft, pageSlug } from "../memory/pages.ts";
import type { ScopeId } from "../types.ts";
import { untrustedText } from "../util/text.ts";
import {
  draftOf,
  str,
  askModel,
  changesOf,
  notebookInput,
  type AppliedChange,
  type PageModelDeps,
} from "./bot-page-changes.ts";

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
  const [pages, edits] = await Promise.all([deps.pages.list(scope), deps.pages.edits(scope)]);
  const input = [
    ...notebookInput(pages, pages, edits),
    `Today: ${new Date().toISOString().slice(0, 10)}`,
    `New instruction:\n${untrustedText(instruction)}`,
  ];
  const budget = deps.agent.contextTokenBudget?.() ?? HISTORY_BUDGET_DEFAULT_TOKENS;
  if (countTokensUntilOverBudget([EDIT_PROMPT, ...input].join("\n\n"), budget) > budget)
    throw new EditInvalid("This notebook is too large to edit safely in one pass.");
  const json = await askModel(deps, EDIT_PROMPT, input);
  const proposed = changesOf(json);
  if (
    typeof json.forget !== "boolean" ||
    !Array.isArray(json.changes) ||
    proposed.length !== json.changes.length ||
    (json.forget && pages.length && !proposed.length)
  )
    throw new EditInvalid("The model returned an incomplete edit. Please retry.");
  return deps.pages.commitEdit(scope, {
    text: instruction,
    authorId,
    pages,
    edits,
    forget: json.forget,
    changes: proposed.map((change) => {
      const slug = str(change.slug);
      if (change.op === "delete" && slug) return { op: "delete", slug };
      const fields = draftOf(change);
      if (!fields.type) throw new EditInvalid("The model omitted a valid page type.");
      const draft = checkedDraft(fields);
      if (change.op === "create") return { op: "create", slug: pageSlug(draft.name), draft };
      if (change.op === "update" && slug) return { op: "edit", slug, draft };
      throw new EditInvalid("The model returned an invalid page operation.");
    }),
  });
}
