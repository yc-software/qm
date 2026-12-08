import assert from "node:assert/strict";
import { test } from "node:test";
import { callPrompt, promptLinger, scheduledPrompt } from "../meeting-prompt.mjs";

const now = 1_800_000_000_000;
const minute = 60_000;

test("a scheduled meeting prompts a minute before it starts, once, and not after it has been going a while", () => {
  const next = { id: "evt", title: "Weekly sync", start: now + 10 * minute };
  assert.deepEqual(scheduledPrompt(next, now, new Set()), {
    delay: 9 * minute,
    hideAt: next.start + promptLinger,
  });
  assert.equal(scheduledPrompt(next, now + 9.5 * minute, new Set()).delay, 0);
  assert.equal(scheduledPrompt(next, now + 12 * minute, new Set()).delay, 0);
  assert.equal(scheduledPrompt(next, now, new Set(["evt"])), undefined);
  assert.equal(scheduledPrompt(next, next.start + promptLinger, new Set()), undefined);
  assert.equal(scheduledPrompt(null, now, new Set()), undefined);
  assert.equal(scheduledPrompt({ ...next, id: undefined }, now, new Set()), undefined);
});

test("a detected call prompts with the calendar event under way, or names the app, and never twice for an event", () => {
  assert.deepEqual(callPrompt("Zoom", undefined, now, new Set()), {
    key: "call:Zoom",
    title: "Zoom call",
    detail: "Now",
    app: "Zoom",
    hideAt: now + promptLinger,
  });
  assert.equal(callPrompt("Google Chrome", undefined, now, new Set()).title, "Call in Google Chrome");
  assert.deepEqual(callPrompt("Zoom", { id: "evt", title: "Board call" }, now, new Set()), {
    key: "evt",
    title: "Board call",
    detail: "On Zoom",
    app: "Zoom",
    hideAt: now + promptLinger,
  });
  assert.equal(callPrompt("Zoom", { id: "evt", title: "Board call" }, now, new Set(["evt"])), undefined);
});
