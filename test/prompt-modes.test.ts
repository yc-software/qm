import { test } from "node:test";
import assert from "node:assert/strict";
import { type OrchestratorInput, type OrchestratorDeps } from "../src/core/orchestrator.ts";
import { scopeId, type Conversation } from "../src/types.ts";
import { FEATURE_NAMES } from "../src/feature-flags.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testConfigStore, testDatabaseUrl } from "./support/test-database.ts";
import type { InputExtra } from "./support/turn-extra.ts";
import {
  ORG,
  actor,
  buildOrchestrator,
  dmConversation,
  channelConversation,
  slackDm,
  spineChannelTurn,
  sysprompt,
} from "./support/prompt-modes.ts";

function assertNoTemplateTokens(prompt: string, label: string) {
  assert.doesNotMatch(
    prompt,
    /\{\{/,
    `${label}: an unreplaced {{...}} template token leaked into the assembled prompt`,
  );
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count++;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

test("Mode 1 (DM): live-conversation frame, org policy once, no template leaks, no Mode-2 language", async () => {
  const ORG_SOUL = "ORG-POLICY-MARKER: be terse and never promise a refund.";
  const orch = await buildOrchestrator({ orgSoul: ORG_SOUL });
  const prompt = await sysprompt(orch, slackDm(""));

  assertNoTemplateTokens(prompt, "Mode 1 (DM)");

  assert.match(
    prompt,
    /You are QM, in a live private 1:1 with Alice(?: \([^)]+\))? over Slack\./,
    "expected the mode-conversation.md opening sentence, vars filled in for this DM turn",
  );

  assert.match(prompt, /What you write is your reply/);

  assert.equal(
    countOccurrences(prompt, ORG_SOUL),
    1,
    "org policy text must appear exactly once in a DM prompt with no scope soul",
  );

  assert.doesNotMatch(prompt, /no one ever reads this transcript/);
  assert.doesNotMatch(prompt, /stay_silent/);
  assert.match(prompt, /You are QM/);
});

test("Mode 1 (DM): org policy still renders exactly once when the scope soul duplicates it verbatim", async () => {
  const ORG_SOUL = "ORG-POLICY-MARKER-2: escalate security incidents immediately.";
  const orch = await buildOrchestrator({
    orgSoul: ORG_SOUL,
    scopeSoulFor: { conversation: dmConversation, soul: ORG_SOUL },
  });
  const prompt = await sysprompt(orch, slackDm(""));

  assertNoTemplateTokens(prompt, "Mode 1 (DM, duplicate scope soul)");
  assert.equal(
    countOccurrences(prompt, ORG_SOUL),
    1,
    "resolve() must dedupe when the scope soul is string-equal (after trim) to the org soul — " +
      "CONTRACT.md §3 'Org-policy dedupe'",
  );
});

test("Mode 2 (spine channel): autonomous-worklog frame, org policy once, no template leaks, no Mode-1 language", async () => {
  const ORG_SOUL = "ORG-POLICY-MARKER-3: never share customer PII outside the org.";
  const orch = await buildOrchestrator({ orgSoul: ORG_SOUL });
  const prompt = await sysprompt(orch, spineChannelTurn(""));

  assertNoTemplateTokens(prompt, "Mode 2 (spine channel)");
  assert.match(prompt, /Once you.ve posted, just stop/);
  assert.doesNotMatch(prompt, /stay_silent|Nothing to add|end with a short log line/);

  assert.doesNotMatch(prompt, /no one ever reads this transcript|private worklog/);

  assert.equal(
    countOccurrences(prompt, ORG_SOUL),
    1,
    "org policy text must appear exactly once in a spine-channel prompt with no scope soul",
  );

  assert.doesNotMatch(prompt, /your reply is what the person reads/);
  assert.doesNotMatch(prompt, /\/v1\/reach/);
});

test("Mode 2 (spine channel): org policy still renders exactly once when the scope soul duplicates it verbatim", async () => {
  const ORG_SOUL = "ORG-POLICY-MARKER-4: all deploys require a second approver.";
  const orch = await buildOrchestrator({
    orgSoul: ORG_SOUL,
    scopeSoulFor: { conversation: channelConversation, soul: ORG_SOUL },
  });
  const prompt = await sysprompt(orch, spineChannelTurn(""));

  assertNoTemplateTokens(prompt, "Mode 2 (spine channel, duplicate scope soul)");
  assert.equal(
    countOccurrences(prompt, ORG_SOUL),
    1,
    "resolve() must dedupe the channel's own soul against the org soul the same way it does for a DM",
  );
});

test("Mode 1 and Mode 2 frames are mutually exclusive within one prompt", async () => {
  const dmPrompt = await sysprompt(await buildOrchestrator(), slackDm(""));
  const spinePrompt = await sysprompt(await buildOrchestrator(), spineChannelTurn(""));

  assert.match(dmPrompt, /live private 1:1/);
  assert.doesNotMatch(dmPrompt, /no one ever reads this transcript/);

  assert.match(spinePrompt, /Your words reach people only through/);
  assert.doesNotMatch(spinePrompt, /live private 1:1/);
});

test("shared-core platform guidance reaches both the DM and the spine prompt", async () => {
  for (const prompt of [
    await sysprompt(await buildOrchestrator(), slackDm("")),
    await sysprompt(await buildOrchestrator(), spineChannelTurn("")),
  ]) {
    assert.match(prompt, /## System orientation/);
    assert.match(prompt, /## Files/);
    assert.match(prompt, /## Auth/);
    assert.match(prompt, /## Crons/);
    assert.match(prompt, /use `history` for this conversation/);
    assert.doesNotMatch(prompt, /`sessions` search for other accessible conversations/);
    assert.doesNotMatch(prompt, /## Scheduling & self-configuration/);
  }
});

test("session search guidance follows the callable surface", async () => {
  for (const surface of ["web", "slack", "monitor"] as const) {
    for (const destination of [
      undefined,
      { type: "principal" as const, target: "U1", audienceScopeId: scopeId("personal", "U1"), onBehalfOf: "U1" },
    ]) {
      const orchestrator = await buildOrchestrator({
        sessionSyscalls: { forTurn: () => ({}) } as unknown as OrchestratorDeps["sessionSyscalls"],
      });
      const prompt = await sysprompt(
        orchestrator,
        slackDm("", {
          surface,
          ...(destination
            ? { origin: { kind: "automation", source: "cron", destination } as OrchestratorInput["origin"] }
            : {}),
        }),
      );
      assert.equal(prompt.includes("`sessions` search for other accessible conversations"), true);
    }
  }
});

test("a live conversation is told to offer taking work over only when the turn can schedule and save", async () => {
  const offers = async (orch: Awaited<ReturnType<typeof buildOrchestrator>>, id: string, extra: InputExtra = {}) =>
    (
      await sysprompt(orch, slackDm("", { conversation: { ...dmConversation, threadRef: `dm:U1:${id}` }, ...extra }))
    ).includes("you could take over for good");
  const orch = await buildOrchestrator();
  assert.equal(await offers(orch, "live"), true);
  assert.equal(await offers(orch, "temporary", { ephemeral: true }), false);
  assert.equal(await offers(orch, "read-only", { readOnly: true }), false);
  assert.equal(await offers(orch, "notebook-only", { memoryNotebookOnly: true }), false);
  const cronFired = { kind: "automation", source: "cron" } as OrchestratorInput["origin"];
  assert.equal(await offers(orch, "cron-fired", { origin: cronFired }), false);
  assert.equal(await offers(await buildOrchestrator({ apiBaseUrl: undefined }), "no-self-api"), false);
});

test("Mode 2 (spine channel): static prose stays within the word-count ceiling (excl. live tail + soul)", async () => {
  const ORG_SOUL = "ORG-POLICY-MARKER-5: keep it short.";
  const orch = await buildOrchestrator({ orgSoul: ORG_SOUL });
  const prompt = await sysprompt(orch, spineChannelTurn("", { timezone: "America/New_York" }));

  const systemPrompt = prompt.split("\n\n<environment>")[0]!;
  assert.match(
    prompt,
    /<environment>[^]*Local time: /,
    "the volatile tail rides the environment note, not the system prompt",
  );

  const staticProse = systemPrompt.split(ORG_SOUL).join("");

  const wordCount = staticProse.trim().split(/\s+/).filter(Boolean).length;

  assert.ok(
    wordCount <= 1400,
    `spine-channel static prose is ${wordCount} words, over the 1400-word ceiling (CONTRACT.md S13). ` +
      "This is expected to fail until the menu deletions in CONTRACT.md S5 land.",
  );
});

for (const surface of ["web", "slack"]) {
  for (const mode of ["conversation", "autonomous", "fallback"]) {
    test(`${surface} ${mode} turns receive their surface formatting contract`, async () => {
      const prompt = await sysprompt(await buildOrchestrator(), {
        surface,
        actor,
        conversation: mode === "conversation" ? dmConversation : channelConversation,
        surfaceTools: mode === "autonomous",
        text: "",
        origin: mode === "fallback" ? { kind: "automation" } : { kind: "direct" },
      });
      if (surface === "web") {
        assert.match(prompt, /Use Markdown/);
        assert.match(prompt, /\[label\]\(url\)/);
      } else {
        assert.match(prompt, /Use Markdown text, with Markdown links/);
      }
      assert.equal(countOccurrences(prompt, "Use Markdown"), 1);
      const stablePrompt = prompt.split("\n\n<environment>")[0]!.trim();
      assert.equal(countOccurrences(stablePrompt, "## Rules for talking to users"), 1);
      assertNoTemplateTokens(prompt, `${surface} ${mode}`);
    });
  }
}

test("web group conversations are not described as private 1:1s", async () => {
  const prompt = await sysprompt(await buildOrchestrator(), {
    surface: "web",
    actor,
    conversation: { kind: "group", channelRef: "G1", threadRef: "G1:t", audience: [actor] },
    text: "",
    origin: { kind: "direct" },
  });
  assert.match(prompt, /live group conversation with the people here/);
  assert.doesNotMatch(prompt, /private 1:1/);
});

test("a guidance change from another session is announced on this session's next turn, once", async () => {
  const config = testConfigStore(ORG);
  const orch = await buildOrchestrator({ config, scopeSoulFor: { conversation: dmConversation, soul: "Be brief." } });
  assert.doesNotMatch(await sysprompt(orch, slackDm("")), /standing guidance/);
  await config.setSoul(
    scopeId("personal", "U1"),
    "Be brief.\nNever cite a PR by bare number.",
    "U1",
    "1aedf13a-0000-4000-8000-000000000000",
  );
  const next = await sysprompt(orch, slackDm(""));
  assert.match(next, /Never cite a PR by bare number\./, "the system prompt carries the new guidance");
  assert.match(
    next,
    /<environment>[\s\S]*In a different session \(1aedf13\) the user updated their standing guidance: "Never cite a PR by bare number\."\. Follow it moving forward but no need to directly mention you're doing so\.[\s\S]*<\/environment>/,
  );
  assert.doesNotMatch(await sysprompt(orch, slackDm("")), /updated their standing guidance/);
});

test("the live-subagents note rides wake turns and the first turn after a compaction, never an ordinary turn", async () => {
  const conversation: Conversation = { kind: "dm", threadRef: "dm:U1:roster", audience: [actor] };
  let roster = "Subagents opened from this conversation that are still working or blocked:\n- builder (s1) — running";
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const orchestrator = await buildOrchestrator({
    sessions,
    sessionSyscalls: {
      forTurn: () => ({
        open: async () => ({ ok: false, message: "unused" }),
        write: async () => ({ ok: false, message: "unused" }),
        read: async () => ({ ok: true, mode: "children", children: [] }),
        liveSubagents: async () => roster,
      }),
    },
    featureFlags: {
      list: async () => [],
      get: async () => null,
      enabled: async () => true,
      enabledFor: async () => new Set(FEATURE_NAMES),
      setEnabled: async () => {
        throw new Error("unused");
      },
    },
  });
  const destination = {
    type: "principal" as const,
    target: "U1",
    audienceScopeId: scopeId("personal", "U1"),
    onBehalfOf: "U1",
  };
  const wake = slackDm("", { conversation, origin: { kind: "automation", destination } });
  const ordinary = slackDm("", { conversation });
  const noted = (prompt: string) => /<environment>[\s\S]*- builder \(s1\) — running[\s\S]*<\/environment>/.test(prompt);

  assert.equal(noted(await sysprompt(orchestrator, ordinary)), false, "an ordinary turn carries no roster");
  assert.equal(noted(await sysprompt(orchestrator, wake)), true, "a wake turn carries the roster");
  const session = await sessions.getByThread(conversation.threadRef);
  assert.ok(session);
  const throughSeq = (await sessions.latestItemSeq(session.id)) - 1;
  await sessions.append({ sessionId: session.id }, { kind: "ContextCompaction", throughSeq, text: "summary" });
  assert.equal(noted(await sysprompt(orchestrator, ordinary)), true, "the first turn after a compaction carries it");
  assert.equal(noted(await sysprompt(orchestrator, ordinary)), false, "later ordinary turns do not");
  roster = "";
  assert.doesNotMatch(await sysprompt(orchestrator, wake), /still working or blocked/, "no note when no child is live");
});
