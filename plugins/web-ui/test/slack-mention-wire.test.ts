import { test } from "node:test";
import assert from "node:assert/strict";
import { mentionToken, plainMentions } from "../src/mention-wire.ts";

test("mention tokens start at a word boundary", () => {
  assert.deepEqual(mentionToken("hi @ali", 7), { start: 3, end: 7, query: "ali" });
  assert.deepEqual(mentionToken("@", 1), { start: 0, end: 1, query: "" });
  assert.equal(mentionToken("a@b.com", 7), null);
});

test("id mentions read back as names", () => {
  assert.equal(plainMentions("hi <@carol@example.com|Carol Demo> and <@bob@example.com>"), "hi @Carol Demo and @bob");
  assert.equal(
    plainMentions("<@carol@example.com|Carol Demo>", (id, label) => (id.startsWith("carol") ? "Carol D." : label)),
    "@Carol D.",
  );
});
