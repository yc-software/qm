import { item } from "./item-fixture.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { messageLinkSeq, loadMessageTranscript, messageEntrySeqs, highlightMessage } from "../src/message-link.ts";
import { sessionLink } from "../src/deep-link.ts";
import { itemsToMessages, type TranscriptPage } from "../src/core-bridge.ts";

test("message URLs preserve zero and reject malformed, negative, and unsafe sequences", () => {
  assert.equal(messageLinkSeq("?seq=120"), 120);
  assert.equal(messageLinkSeq("?seq=0"), 0);
  for (const q of ["", "?seq=", "?seq=-1", "?seq=1.5", "?seq=1e2", "?seq=9007199254740992", "?seq=abc"])
    assert.equal(messageLinkSeq(q), null);
  assert.equal(sessionLink("https://qm.example", "/web-ui", "s1", 120), "https://qm.example/web-ui/s/s1?seq=120");
});

test("an old message link loads older pages while retaining the live tail and remaining history", async () => {
  const calls: unknown[] = [];
  const page = (seqs: number[], earlierItems: number): TranscriptPage => ({
    items: seqs.map((seq) => item("UserMessage", { seq, createdAt: seq, text: `Message ${seq}` })),
    earlierItems,
  });
  const pages = [page([200, 201], 200), page([100, 120, 200], 100)];
  const result = await loadMessageTranscript(
    async (window) => {
      calls.push(window);
      return pages.shift()!;
    },
    120,
    10,
  );
  assert.deepEqual(
    result.items.map((e) => e.seq),
    [100, 120, 200, 201],
  );
  assert.equal(result.earlierItems, 100);
  assert.deepEqual(calls, [{ tailTurns: 10 }, { tailTurns: 40, beforeSeq: 200 }]);
});

test("unavailable items terminate without an endless pagination loop", async () => {
  let calls = 0;
  await loadMessageTranscript(
    async () => {
      calls++;
      return { items: [item("UserMessage", { seq: 200, createdAt: 0, text: "x" })], earlierItems: 20 };
    },
    120,
    10,
  );
  assert.equal(calls, 2);
});

test("user, assistant, and collapsed final text items retain their message target", () => {
  const messages = itemsToMessages([
    item("UserMessage", { seq: 120, createdAt: 1, text: "hi" }),
    item("AgentMessage", { seq: 121, createdAt: 2, variant: "narration", text: "hello" }),
    item("AgentMessage", { seq: 122, createdAt: 3, text: "hello" }),
  ]);
  assert.deepEqual(messageEntrySeqs(messages[0]), [120]);
  assert.deepEqual(messageEntrySeqs(messages[1]), [122, 121]);
});

test("a linked row is focused, centered and highlighted afresh on every visit", () => {
  const dom = new JSDOM('<main><article class="message-row" data-entry-seqs="120 121"></article></main>');
  const host = dom.window.document.querySelector("main")!;
  const row = host.querySelector("article")!;
  const highlightedWhileScrolling: boolean[] = [];
  row.scrollIntoView = () => {
    highlightedWhileScrolling.push(row.classList.contains("linked-message"));
  };
  assert.equal(highlightMessage(host, 120), true);
  assert.equal(highlightMessage(host, 121), true);
  assert.deepEqual(highlightedWhileScrolling, [false, false]);
  assert.equal(row.classList.contains("linked-message"), true);
  assert.equal(dom.window.document.activeElement, row);
  assert.equal(highlightMessage(host, 999), false);
});

test("the highlight covers every row of the message, each until its own flash ends", () => {
  const bubble = '<article class="message-row" data-entry-seqs="120"><p></p></article>';
  const dom = new JSDOM(`<main>${bubble}${bubble}</main>`);
  const host = dom.window.document.querySelector("main")!;
  const rows = [...host.querySelectorAll("article")];
  const row = rows[0]!;
  const lit = () => rows.map((each) => each.classList.contains("linked-message"));
  row.scrollIntoView = () => {};
  const end = (target: Element, animationName: string) =>
    target.dispatchEvent(Object.assign(new dom.window.Event("animationend", { bubbles: true }), { animationName }));
  highlightMessage(host, 120);
  end(row.querySelector("p")!, "tok-in");
  assert.deepEqual(lit(), [true, true]);
  end(row, "linked-message-flash");
  assert.deepEqual(lit(), [false, true]);
});
