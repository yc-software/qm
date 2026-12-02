import assert from "node:assert/strict";
import test from "node:test";
import { voiceRecall } from "../src/core/orchestrator/turn-helpers.ts";

test("voice turns stop waiting for slow memory recall", async () => {
  const slow = new Promise<{ recalled: string[]; cards: string[] }>((resolve) =>
    setTimeout(() => resolve({ recalled: ["late"], cards: [] }), 200),
  );
  assert.deepEqual(await voiceRecall(slow, true, 20), { recalled: [], cards: [] });
  assert.deepEqual(await voiceRecall(slow, false, 20), { recalled: ["late"], cards: [] });
  const quick = Promise.resolve({ recalled: ["fact"], cards: ["card"] });
  assert.deepEqual(await voiceRecall(quick, true, 20), { recalled: ["fact"], cards: ["card"] });
});
