import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDetectVerdict, renderDetectPrompt } from "../src/agent/utility-prompts.ts";
import { storedItem } from "../src/sessions/items.ts";

test("parseDetectVerdict anchors on the verdict token: YES replies, NO or unknown stays silent, REACT only reacts", () => {
  assert.equal(parseDetectVerdict("YES (a direct answer to you, no mention needed)", false).respond, true);
  assert.equal(parseDetectVerdict("YES — no question mark, but it's feedback aimed at you", true).respond, true);
  assert.equal(parseDetectVerdict("Verdict: YES (no mention needed)", false).respond, true);
  assert.equal(parseDetectVerdict("**YES** — follow-up to your work", false).respond, true);
  assert.equal(parseDetectVerdict("NO (they said yes to each other, not to you)", false).respond, false);
  assert.equal(parseDetectVerdict("Answer: no — chit-chat", false).respond, false);
  assert.equal(parseDetectVerdict("", false).respond, false);
  assert.equal(parseDetectVerdict("Maybe?", false).respond, false, "an unrecognized verdict fails quiet");
  assert.equal(parseDetectVerdict("Eyes on this one", false).respond, false, "'yes' inside a word does not count");
  assert.deepEqual(parseDetectVerdict("REACT :pray:", true), {
    respond: false,
    reactions: ["pray"],
    reason: "REACT :pray:",
  });
  assert.deepEqual(parseDetectVerdict("REACT", true), { respond: false, reason: "REACT" });
  assert.equal(parseDetectVerdict("REACT :pray:", false).respond, false, "reactions disabled → REACT is not a YES");
});

test("renderDetectPrompt uses prior assistant replies, not assembled prior user prompts", () => {
  const prompt = renderDetectPrompt({
    session: {} as any,
    message: "yes, send it",
    recentContext: "carol: Can you send the chart?",
    assistant: "Agent Prod",
    systemPrompt: "",
    history: [
      storedItem(
        {
          kind: "UserMessage",
          text: "## The conversation right now\nnoisy rendered Slack block\n\nCan you send the chart?",
        },
        { sessionId: "s", seq: 1, createdAt: 1 },
      ),
      storedItem(
        { kind: "AgentMessage", text: "I can send the chart if you share it again." },
        { sessionId: "s", seq: 2, createdAt: 2 },
      ),
    ],
    recordModelCall() {},
  });

  assert.match(prompt, /I can send the chart if you share it again/);
  assert.doesNotMatch(prompt, /noisy rendered Slack block/);
  assert.match(prompt, /yes, send it/);
});
