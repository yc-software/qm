import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { scopeId } from "../src/types.ts";
import { testTenant } from "./support/test-tenant.ts";
import { CHAT_VOICE_PROFILE_PROMPT } from "../src/agent/next-prompt-prompt.ts";
import { CHAT_VOICE_PROFILE_NAME } from "../src/core/orchestrator/next-prompt.ts";

test("next-prompt suggestions run only for people with the flag, on the session's latest reply and their voice profile", async () => {
  const transcripts: string[] = [];
  const samples: string[] = [];
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ap-next-prompt-")) }), {
    agent: {
      ...createMockAgent(),
      suggestNextPrompt: async (system: string, input: string) => {
        if (system === CHAT_VOICE_PROFILE_PROMPT) {
          samples.push(input);
          return "terse, lowercase";
        }
        transcripts.push(input);
        return "merge it";
      },
    },
  });
  const turn = await built.app.turn({
    surface: "test",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:main:personal" },
    origin: { kind: "human" },
    text: "Open the PR for the sidebar fix",
  });
  assert.equal(turn.status, "ok");
  const sessionId = turn.sessionId!;

  assert.deepEqual(await built.app.suggestNextPrompt(testTenant, sessionId, "U1"), { suggestion: "merge it" });
  assert.equal(transcripts.length, 1);
  assert.match(
    transcripts[0]!,
    /^<conversation>\nUser:\nOpen the PR for the sidebar fix\n\nAssistant:\n[\s\S]+\n<\/conversation>$/,
  );

  const profileFiles = () =>
    built.files.listOwnedByScopes([scopeId("personal", "U1")], { name: CHAT_VOICE_PROFILE_NAME });
  while ((await profileFiles()).files.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(samples, ["Person: Open the PR for the sidebar fix"]);
  await built.app.suggestNextPrompt(testTenant, sessionId, "U1");
  assert.ok(transcripts[1]!.startsWith("<voice-profile>\nterse, lowercase\n</voice-profile>\n\n<conversation>"));
  assert.equal((await profileFiles()).files.length, 1);
  const clears = await Promise.all([
    built.app.clearMainChat(testTenant, sessionId, "U1"),
    built.app.clearMainChat(testTenant, sessionId, "U1"),
  ]);
  assert.deepEqual(clears, [{ cleared: true }, { cleared: true }]);
  const markers = (await built.sessions.getItems(sessionId)).filter((item) => item.kind === "ContextCompaction");
  assert.equal(markers.length, 1);
  assert.deepEqual(await built.app.sessionTails("U1", [sessionId]), [{ id: sessionId, preview: [], hasEarlier: true }]);
  assert.equal(typeof markers[0]!.body.lastUserAt, "number");
  assert.deepEqual(await built.app.suggestNextPrompt(testTenant, sessionId, "U1"), { suggestion: null });
  let checks = 0;
  const more = () => built.sessions.append({ sessionId }, { kind: "UserMessage", text: "one more thing" });
  await more();
  const late = async () => {
    if (!checks++) await more();
    return false;
  };
  assert.equal(
    await built.sessions.appendClear(
      testTenant,
      { sessionId },
      { text: "cleared", busy: late, carry: async () => ({}) },
    ),
    "cleared",
  );
  const marker = (await built.sessions.getItems(sessionId)).at(-1)!;
  assert.deepEqual([checks, marker.kind, marker.throughSeq], [2, "ContextCompaction", marker.seq - 1]);

  assert.equal(
    await built.app.suggestNextPrompt(testTenant, sessionId, "stranger"),
    null,
    "no suggestions on a session they cannot read",
  );
});

test("a hidden wake that ends without a reply leaves the suggestion on the latest visible reply", async () => {
  const transcripts: string[] = [];
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ap-next-prompt-wake-")) }), {
    agent: {
      ...createMockAgent(),
      suggestNextPrompt: async (_system: string, input: string) => {
        transcripts.push(input);
        return "merge it";
      },
    },
  });
  const turn = await built.app.turn({
    surface: "test",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:next-prompt-wake" },
    text: "Open the PR for the sidebar fix",
  });
  const sessionId = turn.sessionId!;
  await built.sessions.append(
    { sessionId },
    { kind: "UserMessage", text: '<wake reason="monitor">job exited</wake>', hidden: true },
  );

  assert.deepEqual(await built.app.suggestNextPrompt(testTenant, sessionId, "U1"), { suggestion: "merge it" });
  assert.equal(transcripts.length, 1);
  assert.ok(!transcripts[0]!.includes("wake reason"), "the hidden wake is not sent to the model");
  assert.ok(transcripts[0]!.includes("User:\nOpen the PR for the sidebar fix"));
});
