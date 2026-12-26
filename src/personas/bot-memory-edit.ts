import { dateStr } from "../memory/facts.ts";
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
  changesSchema,
  notebookInput,
  type AppliedChange,
  type PageModelDeps,
} from "./bot-page-changes.ts";

const EDIT_PROMPT = `An editor of a Bot's memory notebook typed an instruction about what the notebook should say. Apply it to the pages now. You see the index, the pages in full, the standing edits already in force, and the new instruction.
Return {"forget": true|false, "changes": [...]} with entries:
- {"op": "create", "name": "...", "description": "one line saying when the page is useful", "type": "user|feedback|project|reference", "body": "Markdown"} when the instruction states something no page covers.
- {"op": "update", "slug": "...", "name": "...", "description": "...", "type": "...", "body": "the complete new body"} for a page shown in full.
- {"op": "delete", "slug": "..."} for a page that holds nothing once the instruction is applied.
Set "forget" to true when the instruction asks to remove or stop remembering information, false when it corrects or adds information.
Rules:
- Change only what the instruction is about; leave every other claim as it is, and keep the standing edits satisfied.
- When removing information, remove it wholly: from bodies, names and descriptions, on every page that mentions it.
- When stating something new, record it with "(editor instruction, YYYY-MM-DD)" as its source, using today's date.
- Link related pages with [[slug]], only to pages that exist.
- The notebook may arrive in batches. Only update or delete pages shown in full. Only create pages in the first batch.
If no page in this batch needs changing, return {"forget": false, "changes": []}.`;

const EDIT = {
  system: EDIT_PROMPT,
  schema: changesSchema(["create", "update", "delete"], { forget: { type: "boolean" } }),
};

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
  const budget = deps.agent.contextTokenBudget?.() ?? HISTORY_BUDGET_DEFAULT_TOKENS;
  const today = dateStr(Date.now());
  const batches: { shown: typeof pages; input: string[] }[] = [];
  function split(shown: typeof pages, index = pages): void {
    const input = [
      ...notebookInput(index, shown, edits),
      `Today: ${today}. Batch ${batches.length + 1}.`,
      `New instruction:\n${untrustedText(instruction)}`,
    ];
    if (countTokensUntilOverBudget([EDIT_PROMPT, ...input].filter(Boolean).join("\n\n"), budget) <= budget) {
      batches.push({ shown, input });
      return;
    }
    if (shown.length === 1 && index !== shown) return split(shown, shown);
    if (shown.length <= 1) throw new EditInvalid("The edit and its context are too large for one model call.");
    const mid = Math.ceil(shown.length / 2);
    split(shown.slice(0, mid));
    split(shown.slice(mid));
  }
  split(pages);
  const proposed = [];
  let forget: boolean | undefined;
  for (const batch of batches) {
    const json = await askModel(deps, EDIT, batch.input);
    const changes = changesOf(json);
    if (
      typeof json.forget !== "boolean" ||
      !Array.isArray(json.changes) ||
      changes.length !== json.changes.length ||
      (changes.length && forget !== undefined && forget !== json.forget) ||
      (json.forget && pages.length && !changes.length)
    )
      throw new EditInvalid("The model returned an incomplete edit. Please retry.");
    for (const change of changes) {
      if (change.op === "create" ? batch !== batches[0] : !batch.shown.some((p) => p.slug === str(change.slug)))
        throw new EditInvalid("The model returned a change outside this batch.");
      forget = json.forget;
      proposed.push(change);
    }
  }
  return deps.pages.commitEdit(scope, {
    text: instruction,
    authorId,
    pages,
    edits,
    forget: forget ?? false,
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
