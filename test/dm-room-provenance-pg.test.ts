import {
  channelPair,
  groupPair,
  privateRoom,
  storeChannels,
  storeGroups,
  storeMembers,
} from "./support/directory-fixtures.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "../src/agent/agent.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { withSignInMembers } from "../src/directory/sign-in-members.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import type { MemoryService } from "../src/memory/memory-service.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createRoutedMemoryService } from "../src/memory/provider-router.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { personalScope, scopeId, type ScopeId } from "../src/types.ts";
import { actor, buildOrchestrator, dm } from "./support/system-prompt-order.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";

const PERSONAL = personalScope(actor.id);
const ENG = scopeId("channel", "C-ENG");
const OPS = scopeId("group", "G-OPS");
const THREAD = "web:U1:durable-room-provenance";

test("DM room sources persist before consumption, restore on fresh-worker resume, and stay exact-turn bounded", async () => {
  const url = testDatabaseUrl();
  const sessions = createPostgresSessionStore(url);
  const { runs } = createPostgresRunStore(url);
  const pgMemory = createPostgresMemoryService(url);
  const brainCaptures: Array<{ scope: ScopeId; facts: string[] }> = [];
  const brain: MemoryService = {
    recall: async () => [],
    query: async () => [],
    read: async () => "",
    capture: async (scope, facts) => (brainCaptures.push({ scope, facts: [...facts] }), facts.length),
  };
  const memory = createRoutedMemoryService({
    providers: { default: pgMemory, brain },
    routes: [
      { provider: "default", scopes: ["personal", "channel", "group", "org"], capture: "automatic" },
      { provider: "brain", scopes: ["personal"], capture: "automatic", manage: false },
    ],
  });
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const directoryRaw = createPostgresDirectoryStore(url);
  const directory = withSignInMembers(directoryRaw, { identity });
  await storeMembers(directoryRaw, [
    { principalId: actor.id, displayName: "Alice", type: "internal", slackId: "U-ALICE" },
  ]);
  await storeChannels(directoryRaw, [privateRoom("C-ENG", "eng")], [channelPair("C-ENG", "U-ALICE")]);
  await storeGroups(directoryRaw, [groupPair("G-OPS", "U-ALICE")]);
  await pgMemory.capture(ENG, ["Launch schedule moved to Friday afternoon"], Date.now() - 2_000);
  await pgMemory.capture(OPS, ["Pager rotation lead is Dana"], Date.now() - 1_000);
  await pgMemory.capture(PERSONAL, ["Alice prefers morning standups"], Date.now() - 3_000);
  const existingId = (await pgMemory.facts!(PERSONAL))[0]!.id;

  const endCaptures: Array<readonly ScopeId[] | undefined> = [];
  let resolveEndCapture!: () => void;
  const endCaptureDone = new Promise<void>((resolve) => (resolveEndCapture = resolve));
  const runWorker = (text: string, runId: string, attempt: number, runTurn: Agent["runTurn"]) =>
    buildOrchestrator({
      identity,
      directory,
      sessions,
      runs,
      memory,
      agent: { runTurn, screenSecurity: async () => ({ decision: "auto" }) },
      memoryStrategy: {
        onTurnEnd: async (turn) => {
          endCaptures.push(turn.sources);
          resolveEndCapture();
        },
      },
    }).orchestrator.handleTurn(dm(THREAD, text, { origin: { kind: "human" }, runId, attempt }));
  const enqueue = async (text: string) =>
    (await runs.enqueue({ sessionId: THREAD, request: dm(THREAD, text, { origin: { kind: "human" } }) })).run.id;
  const factSources = async (textOrId: string) =>
    new Set((await pgMemory.facts!(PERSONAL)).find((f) => f.id === textOrId || f.text === textOrId)?.sources);

  const run1 = await enqueue("What changed with the launch schedule?");
  let sessionId = "";
  await assert.rejects(
    runWorker("What changed with the launch schedule?", run1, 1, async (turn) => {
      sessionId = turn.session.id;
      await turn.emit({ kind: "UserMessage", text: turn.input, body: { roomSources: ["channel:ignored"] } });
      assert.deepEqual((await sessions.getItems(sessionId, { turnId: run1 }))[0]?.body.roomSources, [ENG]);
      await turn.emit({
        kind: "ToolCall",
        tool: "memory",
        callId: "c-ops",
        body: { action: "read", scope: OPS, roomSources: ["channel:ignored"] },
      });
      const opsBody = await turn.tools.memoryRead(OPS);
      assert.match(opsBody ?? "", /Dana/);
      await turn.emit({
        kind: "ToolResult",
        tool: "memory",
        callId: "c-ops",
        text: opsBody ?? "",
        body: { action: "read", roomSources: ["channel:ignored"] },
      });
      const afterTool = await sessions.getItems(sessionId, { turnId: run1 });
      assert.equal(afterTool.find((item) => item.kind === "ToolCall")?.body.roomSources, undefined);
      assert.deepEqual(afterTool.find((item) => item.kind === "ToolResult")?.body.roomSources, [OPS]);
      throw new Error("worker crashed before finishing turn");
    }),
    /worker crashed/,
  );

  let resumedContinue: boolean | undefined;
  const resumed = await runWorker("What changed with the launch schedule?", run1, 2, async (turn) => {
    resumedContinue = turn.continueTurn;
    if (!turn.continueTurn) await turn.emit({ kind: "UserMessage", text: turn.input });
    assert.equal((await turn.tools.memoryAdd(["Follow up on Friday launch"]))?.added, 1);
    await turn.tools.memoryEdit([{ id: existingId, text: "Alice prefers morning standups after Friday" }]);
    const reply = "Noted the Friday launch and Dana on pager.";
    await turn.emit({ kind: "AgentMessage", text: reply });
    return { reply, modelCalls: 1 };
  });
  assert.equal(resumed.status, "ok");
  assert.equal(resumedContinue, true);
  assert.equal(brainCaptures.length, 0);
  assert.deepEqual(await factSources("Follow up on Friday launch"), new Set([PERSONAL, ENG, OPS]));
  assert.deepEqual(await factSources(existingId), new Set([PERSONAL, ENG, OPS]));
  await endCaptureDone;
  assert.deepEqual(new Set(endCaptures[0]), new Set([ENG, OPS]));

  const run2 = await enqueue("Thanks, got it");
  await runWorker("Thanks, got it", run2, 1, async (turn) => {
    await turn.emit({ kind: "UserMessage", text: turn.input });
    await turn.emit({ kind: "AgentMessage", text: "You're welcome." });
    return { reply: "You're welcome.", modelCalls: 1 };
  });

  const run3 = await enqueue("Save my coffee order");
  const clean = await runWorker("Save my coffee order", run3, 1, async (turn) => {
    await turn.emit({ kind: "UserMessage", text: turn.input });
    assert.equal((await turn.tools.memoryAdd(["Prefers pour-over coffee"]))?.added, 1);
    await turn.emit({ kind: "AgentMessage", text: "Saved." });
    return { reply: "Saved.", modelCalls: 1 };
  });
  assert.equal(clean.status, "ok");
  assert.equal((await sessions.getItems(sessionId, { turnId: run3 }))[0]?.body.roomSources, undefined);
  assert.deepEqual(brainCaptures, [{ scope: PERSONAL, facts: ["Prefers pour-over coffee"] }]);
  assert.deepEqual(await factSources("Prefers pour-over coffee"), new Set([PERSONAL]));
});
