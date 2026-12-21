import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCard } from "../src/agent/agent-tools/card.ts";
import { slurpConfirmMessage, slurpConfirmedIds, type SlurpItem } from "../plugins/chassis/src/slurp.ts";

const items: SlurpItem[] = [
  { id: ".claude/CLAUDE.md", group: "agents", label: "Claude Code memory", detail: "~/.claude/CLAUDE.md" },
  { id: "code/app", group: "repos", label: "app" },
  { id: "GitHub", group: "apps", label: "GitHub" },
];
const noApi = async () => ({ status: 500, body: {} });

test("the slurp card carries the found items and refuses an empty or ambiguous list", async () => {
  assert.deepEqual(await checkCard(noApi, "slurp", undefined, items), {
    card: { kind: "slurp", items },
    note: "The card is shown with your reply and walks them through each group. Wait for their confirmation message; it names what they kept.",
  });
  assert.ok("error" in (await checkCard(noApi, "slurp", undefined, [])));
  assert.ok("error" in (await checkCard(noApi, "slurp", undefined, [items[0]!, items[0]!])));
  assert.ok("error" in (await checkCard(noApi, "slurp", undefined, [{ ...items[0]!, label: "a\nb" }])));
});

test("a confirm message round-trips to the ids that were kept", () => {
  for (const checked of [["code/app", "GitHub"], [], items.map((item) => item.id)])
    assert.deepEqual(slurpConfirmedIds(slurpConfirmMessage(items, checked), items), checked);
  assert.equal(slurpConfirmedIds("Keep these:\n- app [code/app]", items), null);
  assert.equal(slurpConfirmedIds("sounds good", items), null);
});
