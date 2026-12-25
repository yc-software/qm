import assert from "node:assert/strict";
import { test } from "node:test";

import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";

import { showStateError } from "../src/error-banner.ts";

const zeroUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function failed(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "test",
    usage: zeroUsage(),
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

test("the state banner is suppressed when the trailing message already shows the same error", () => {
  assert.equal(showStateError([failed("boom")], "boom"), false);
});

test("the state banner still renders an error the transcript does not carry", () => {
  assert.equal(showStateError([], "boom"), true);
  assert.equal(showStateError([{ role: "user", content: "hi" }], "boom"), true);
  assert.equal(showStateError([failed("other error")], "boom"), true, "a different trailing error is not this error");
});

test("no banner without an error, and aborted turns show the Stopped note instead", () => {
  assert.equal(showStateError([], undefined), false);
  assert.equal(showStateError([], ""), false);
  assert.equal(showStateError([failed("aborted")], "aborted"), false);
});
