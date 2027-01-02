import assert from "node:assert/strict";
import test from "node:test";
import type { Conversation } from "../src/conv-types.ts";
import { itemsToMessages } from "../src/core-bridge.ts";
import { item } from "./item-fixture.ts";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";

test("an out-of-budget turn offers the connect card in place of the error, on the latest failure only", async () => {
  const ask = item("UserMessage", { seq: 1, text: "Summarize this" });
  const spent = item("Error", {
    seq: 2,
    errorCode: "turn_failure",
    text: "Out of budget: open Settings",
    body: { setupCard: "model_connect" },
  });
  const h = await harness({ path: `/s/${SESSION.id}`, items: [ask, spent] });
  try {
    await h.boot();
    h.releaseSessions();
    await h.sessionsReady();
    const chat = h.visibleConversation() as Conversation;
    const show = (items: (typeof ask)[]): number => {
      chat.state.agent!.state.messages = itemsToMessages(items);
      chat.drawActiveChat();
      return document.querySelectorAll("qm-model-connect[card]").length;
    };

    assert.equal(show([ask, spent]), 1);
    assert.doesNotMatch(h.mainText(), /open Settings/);

    assert.equal(show([ask, spent, { ...ask, seq: 3 }, { ...spent, seq: 4 }]), 1);
    assert.match(h.mainText(), /used up its included model budget\./, "the earlier failure folds to a note");
  } finally {
    await h.close();
  }
});
