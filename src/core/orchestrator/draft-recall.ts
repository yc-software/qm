import type { ReplyVerdict } from "../../agent/agent.ts";
import { renderRecall, type RecalledFact } from "../../memory/cross-scope.ts";
import { memoryRecallQuery } from "../../memory/semantic-recall.ts";

export function draftRecallCheck(turn: {
  recall: (query: string) => Promise<readonly RecalledFact[]>;
  shown: readonly RecalledFact[];
  labels: ReadonlyMap<string, string>;
}): (draft: string) => Promise<ReplyVerdict | undefined> {
  const seen = new Set(turn.shown.map((fact) => fact.text));
  let checked = false;
  return async (draft) => {
    if (checked) return undefined;
    checked = true;
    const unseen = (await turn.recall(memoryRecallQuery(draft, [], false))).filter((fact) => !seen.has(fact.text));
    if (!unseen.length) return undefined;
    return {
      action: "retry",
      reason: "checked against memory",
      message: `Memory recalled for this draft holds facts this turn had not shown you:\n\n${renderRecall(unseen, turn.labels)}\n\nWhere one cancels, replaces or corrects something in the draft, follow it.`,
    };
  };
}
