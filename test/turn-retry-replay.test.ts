import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrchestrator, type OrchestratorInput } from "../src/core/orchestrator.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createResolutionService } from "../src/resolution/resolution-service.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import type { Agent } from "../src/agent/agent.ts";
import { createAgent } from "../src/agent/agent-run.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import { anthropicStream } from "./support/gateway-stream.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDockerDeployProvider } from "../src/deploy/docker-deploy-provider.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createDeliveryStore, turnDeliveryProvenance } from "../src/delivery/delivery-store.ts";
import { turnPostKeys } from "../src/core/orchestrator/turn-helpers.ts";
import { scopeId, type Conversation, type Principal, personalScope } from "../src/types.ts";
import { type Item, type NewItem, USER_ITEM_KINDS } from "../src/sessions/items.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { orchestratorTestDeps } from "./support/orchestrator-deps.ts";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import { fileArtifactId } from "../src/files/file-artifact-store.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testConfigStore, testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";

const ORG = "default-org";
const actor: Principal = { id: "U1", type: "internal" };
const conversation: Conversation = { kind: "dm", threadRef: "web:U1:retry", audience: [actor] };
scopeId("personal", "U1");

const ASK = "where is that running?";

function fakeSandbox(): Sandbox {
  const unreached = () => {
    throw new Error("the retry-replay tests must not provision a sandbox");
  };
  return {
    profile: { backend: "fake", writablePersistence: "snapshot_to_workspace", processSessions: false },
    provision: unreached as never,
    run: unreached as never,
    readFile: unreached as never,
    writeFile: unreached as never,
    writeFileBytes: unreached as never,
    readFileBytes: unreached as never,
    listDir: unreached as never,
    removeDir: unreached as never,
    teardown: unreached as never,
  };
}

function buildScenario(interruptAfterToolResult = false, runTurn?: Agent["runTurn"]) {
  const turns: string[] = [];
  const continued: Array<boolean | undefined> = [];
  const environments: Array<string | undefined> = [];
  const histories: Item[][] = [];
  const sandbox = fakeSandbox();
  const agent: Agent = {
    async runTurn(turn) {
      histories.push([...turn.history]);
      turns.push(turn.input);
      continued.push(turn.continueTurn);
      environments.push(turn.environment);
      if (!turn.continueTurn) await turn.emit({ kind: "UserMessage", text: turn.input });
      if (interruptAfterToolResult && turns.length === 1) {
        await turn.emit({ kind: "ToolCall", tool: "execute", callId: "c1", body: { command: "ls" } });
        await turn.emit({ kind: "ToolResult", tool: "execute", callId: "c1", text: "a.txt" });
        throw new Error("interrupted after recording a tool result");
      }
      const reply = "it runs on this conversation's computer";
      await turn.emit({ kind: "AgentMessage", text: reply });
      return { reply, modelCalls: 1 };
    },
    async screenSecurity() {
      return { decision: "auto" as const };
    },
    ...(runTurn ? { runTurn } : {}),
  };
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const auditLog = createPostgresAuditLog(testDatabaseUrl());
  const deliveries = createDeliveryStore();
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const baseDeps = orchestratorTestDeps();
  const orchestrator = createOrchestrator({
    ...baseDeps,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    resolution: createResolutionService(ORG, testConfigStore(ORG), acl),
    config: testConfigStore(ORG),
    sessions,
    runs,
    files,
    sandbox,
    auditLog,
    agent,
    memory: createPostgresMemoryService(testDatabaseUrl()),
    deploy: createDeployService({
      ...singleProcessDeps(),
      deployStore: createDeployStore(testDeployBackings()),
      provider: createDockerDeployProvider(),
      deployDir: join(tmpdir(), "retry-replay-deploy"),
      auditLog,
      acl,
    }),
    acl,
    deliveries,
  });
  const input = (text: string, extra: Partial<OrchestratorInput> = {}): OrchestratorInput => ({
    surface: "web",
    actor,
    conversation,
    origin: { kind: "human" },
    text,
    ...extra,
  });
  const asks = async (): Promise<Item[]> => {
    const session = (await sessions.getByThread(conversation.threadRef))!;
    return (await sessions.getItems(session.id, { limit: 200 })).filter(
      (item) => USER_ITEM_KINDS.includes(item.kind) && (item.text ?? "").startsWith(ASK),
    );
  };
  return {
    orchestrator,
    sessions,
    runs,
    files,
    signals: baseDeps.signals,
    deliveries,
    turns,
    continued,
    environments,
    histories,
    sandbox,
    input,
    asks,
  };
}

test("a reclaimed cron trial refuses an unknown outcome without asking the model", async () => {
  const { orchestrator, input, turns, sandbox } = buildScenario();
  let runs = 0;
  Object.assign(sandbox, {
    provision: async () => ({ id: "sb-1", rootDir: "/tmp" }),
    run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, _r: (runs += 1) }),
    listDir: async () => [],
    teardown: async () => {},
  });
  const trial = {
    surface: "cron",
    attempt: 2,
    cronScriptTrial: true,
    cronScript: { command: "true" },
    origin: { kind: "automation" as const },
  };
  const [r1, r2] = [
    await orchestrator.handleTurn(input("true", { ...trial, resumeCause: { kind: "shutdown" } })),
    await orchestrator.handleTurn(input("true", trial)),
  ];
  assert.deepEqual([r1.status, r2.status, runs, turns.length], ["refused", "silent", 1, 0]);
});

test("a retry replays the answer the previous attempt recorded instead of asking again", async () => {
  const { orchestrator, runs, turns, input, asks } = buildScenario();
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;

  const first = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 1 }));
  assert.equal(first.status, "ok");
  assert.equal((await asks()).length, 1, "the first attempt recorded the ask once");
  const boundary = (await runs.get(run.id))?.turnUserSeq;
  assert.equal(typeof boundary, "number", "the attempt recorded its turn boundary against the run");

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "ok", "the reaped run completes instead of re-answering");
  assert.equal(retry.reply, "it runs on this conversation's computer", "the recorded answer is replayed, not lost");
  assert.equal(retry.sourceUserSeq, boundary, "the replay points at the turn the answer belongs to");
  assert.equal(typeof retry.sourceAssistantEntrySeq, "number", "the replay names the recorded answer entry");
  assert.equal((await asks()).length, 1, "the ask is not appended a second time");
  assert.equal(turns.length, 1, "the model is not asked to answer twice");
  assert.equal((await runs.get(run.id))?.turnUserSeq, boundary, "the boundary is not moved by the retry");
});

test("a retry with no recorded boundary runs the turn, so a lost attempt never drops the ask", async () => {
  const { orchestrator, runs, turns, input, asks } = buildScenario();
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "ok", "an attempt that died before recording anything still answers");
  assert.equal((await asks()).length, 1);
  assert.equal(turns.length, 1);
});

test("a repeated identical ask in its own run is answered, not mistaken for a replay", async () => {
  const { orchestrator, runs, turns, input, asks } = buildScenario();
  const first = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await orchestrator.handleTurn(input(ASK, { runId: first.id, attempt: 1 }));

  const second = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  const again = await orchestrator.handleTurn(input(ASK, { runId: second.id, attempt: 2 }));

  assert.equal(again.status, "ok", "a different run's retry is not silenced by the earlier answer");
  assert.equal((await asks()).length, 2);
  assert.equal(turns.length, 2);
});

test("a retry does not claim a later message's answer as its own", async () => {
  const { orchestrator, sessions, runs, turns, input, asks } = buildScenario();
  const mine = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  const session = await sessions.getOrCreateByThread(conversation.threadRef, "dm", personalScope("U1"));
  const writer = { sessionId: session.id };
  const boundary = await sessions.append(writer, { kind: "UserMessage", text: ASK });
  await sessions.append(writer, { kind: "UserMessage", text: "a later ask" });
  await sessions.append(writer, { kind: "AgentMessage", text: "answering the later ask" });
  await runs.noteTurnUserSeq(mine.id, boundary.seq);

  const retry = await orchestrator.handleTurn(input(ASK, { runId: mine.id, attempt: 2 }));
  assert.equal(retry.status, "ok");
  assert.notEqual(retry.reply, "answering the later ask", "the other turn's answer is not replayed as this one's");
  assert.equal(turns.length, 1, "the unanswered turn is resumed rather than silenced");
  assert.equal((await asks()).length, 1, "resuming does not append the ask again");
});

async function seedTurn(sessions: ReturnType<typeof buildScenario>["sessions"], items: NewItem[]): Promise<number> {
  const session = await sessions.getOrCreateByThread(conversation.threadRef, "dm", personalScope("U1"));
  const writer = { sessionId: session.id };
  let first = -1;
  for (const item of items) {
    const appended = await sessions.append(writer, item);
    if (first < 0) first = appended.seq;
  }
  return first;
}

test("a steer mid-turn does not make an answered turn look unanswered", async () => {
  const { orchestrator, sessions, runs, turns, input, asks } = buildScenario();
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  const marker = await seedTurn(sessions, [
    { kind: "UserMessage", text: ASK },
    { kind: "ToolCall", tool: "execute", callId: "c1", body: { command: "ls" } },
    { kind: "SteeringMessage", text: "also check the log", body: { ts: "1" } },
    { kind: "AgentMessage", text: "checked both" },
  ]);
  await runs.noteTurnUserSeq(run.id, marker);

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "ok");
  assert.equal(retry.reply, "checked both", "the steered turn's own answer is replayed");
  assert.equal(turns.length, 0, "the model is not asked to answer the steered turn again");
  assert.equal((await asks()).length, 1, "the ask is not appended again");
});

test("a turn that recorded no reply replays as silent, not as an empty answer", async () => {
  const { orchestrator, sessions, runs, turns, input } = buildScenario();
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  const marker = await seedTurn(sessions, [
    { kind: "UserMessage", text: ASK },
    { kind: "AgentMessage", text: "" },
  ]);
  await runs.noteTurnUserSeq(run.id, marker);

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "silent", "an empty reply must not surface as a turn with no response");
  assert.equal(retry.reply, undefined);
  assert.equal(turns.length, 0);
});

test("a resume whose recorded work ends at a tool result asks the agent to continue the assistant turn", async () => {
  const { orchestrator, runs, turns, continued, environments, input, asks } = buildScenario(true);
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await assert.rejects(
    orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 1 })),
    /interrupted after recording a tool result/,
  );

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "ok");
  assert.deepEqual(continued, [undefined, true], "unchanged inventories preserve assistant continuation");
  assert.doesNotMatch(environments[1]!, /## Where you are|Environment changes/);
  assert.equal(turns[1], ASK, "only the original request travels, as the agent's fallback");
  assert.equal((await asks()).length, 1);
});

test("a resume whose last tool call has no recorded result settles it and continues the assistant turn", async () => {
  const { orchestrator, sessions, runs, turns, continued, input } = buildScenario();
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  const marker = await seedTurn(sessions, [
    { kind: "UserMessage", text: ASK },
    { kind: "ToolCall", tool: "execute", callId: "c1", body: { command: "ls" } },
  ]);
  await runs.noteTurnUserSeq(run.id, marker);

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "ok");
  assert.deepEqual(continued, [true]);
  assert.equal(turns[0], ASK, "only the original request travels, as the agent's fallback");
  const settled = (await sessions.getItems((await sessions.getByThread(conversation.threadRef))!.id)).find(
    (item) => item.kind === "ToolResult",
  );
  assert.ok(settled);
  assert.match(settled.text ?? "", /^\[system\] This call was interrupted/);
});

test("a first attempt and a no-work retry are never asked to continue", async () => {
  const { orchestrator, runs, continued, input } = buildScenario();
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 1 }));
  const again = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await orchestrator.handleTurn(input(ASK, { runId: again.id, attempt: 2 }));
  assert.deepEqual(continued, [undefined, undefined]);
});

test("a retry resumes its own interrupted turn even when the run never recorded its boundary", async () => {
  const { orchestrator, runs, continued, input, asks } = buildScenario(true);
  runs.noteTurnUserSeq = async () => false;
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await assert.rejects(orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 1 })), /interrupted/);

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "ok");
  assert.deepEqual(continued, [undefined, true]);
  assert.equal((await asks()).length, 1);
});

test("a retry does not resume another run's interrupted turn that asked the same thing", async () => {
  const { orchestrator, runs, continued, input, asks } = buildScenario(true);
  const first = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await assert.rejects(orchestrator.handleTurn(input(ASK, { runId: first.id, attempt: 1 })), /interrupted/);

  const second = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  const retry = await orchestrator.handleTurn(input(ASK, { runId: second.id, attempt: 2 }));
  assert.equal(retry.status, "ok");
  assert.deepEqual(continued, [undefined, undefined]);
  assert.equal((await asks()).length, 2);
});

test("a turn that overtakes a paused one shares its history, and the paused turn resumes after it with a note", async () => {
  const { orchestrator, runs, turns, continued, histories, input } = buildScenario(true);
  const shape = (items: Item[]) => items.map((e) => `${e.kind}:${e.callId ?? e.text}`);
  const paused = (await runs.enqueue({ sessionId: conversation.threadRef, request: input("nightly report") })).run;
  await assert.rejects(
    orchestrator.handleTurn(input("nightly report", { runId: paused.id, attempt: 1 })),
    /interrupted/,
  );

  const person = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  assert.equal((await orchestrator.handleTurn(input(ASK, { runId: person.id, attempt: 1 }))).status, "ok");
  assert.deepEqual(
    shape(histories[1]!),
    ["UserMessage:nightly report", "ToolCall:c1", "ToolResult:c1"],
    "the person's turn sees the paused turn's work so far",
  );

  assert.equal((await orchestrator.handleTurn(input("nightly report", { runId: paused.id, attempt: 2 }))).status, "ok");
  assert.deepEqual(continued, [undefined, undefined, undefined], "the paused turn is prompted, not silently continued");
  assert.match(
    turns[2]!,
    /^\[system\] This turn paused while another turn ran in this conversation\..*Original task: nightly report$/,
  );
  assert.deepEqual(shape(histories[2]!), [
    "UserMessage:nightly report",
    "ToolCall:c1",
    "ToolResult:c1",
    `UserMessage:${ASK}`,
    "AgentMessage:it runs on this conversation's computer",
  ]);
});

const slackThread = "ch:C1:100.1";
const slackInput = (runId: string, attempt: number): OrchestratorInput =>
  ({
    surface: "slack",
    actor,
    conversation: { kind: "channel", threadRef: slackThread, channelRef: "C1", audience: [actor] } as Conversation,
    deliveryTarget: "slack:C1:100.1",
    origin: { kind: "direct" },
    text: ASK,
    surfaceTools: true,
    addressed: true,
    runId,
    attempt,
  }) as OrchestratorInput;

async function seedSlackTurn(
  scenario: ReturnType<typeof buildScenario>,
  runId: string,
  items: NewItem[],
): Promise<number> {
  const session = await scenario.sessions.getOrCreateByThread(slackThread, "channel", "channel:C1");
  const appended = await scenario.sessions.appendMany({ sessionId: session.id, turnId: runId }, items);
  await scenario.runs.noteTurnUserSeq(runId, appended[0]!.seq);
  return appended[0]!.seq;
}

const ANSWER = "it runs on this conversation's computer";

for (const addressed of [false, true])
  test(`a reclaimed ${addressed ? "addressed empty answer" : "human follow-up"} resumes only its delivery decision`, async (t) => {
    const shutdown = new AbortController();
    const pi = createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) });
    const prompts: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(anthropicStream(addressed && prompts.length === 1 ? "" : ANSWER), {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const scenario = buildScenario(false, async (turn) => {
      prompts.push(turn.input);
      const res = await pi.runTurn(turn);
      if (prompts.length === 1) shutdown.abort();
      return res;
    });
    const req = { ...slackInput("", 1), addressed, origin: { kind: "human" as const } };
    const { run } = await scenario.runs.enqueue({ sessionId: slackThread, request: req });
    const first = await scenario.orchestrator.handleTurn({
      ...req,
      runId: run.id,
      cancel: shutdown.signal,
      shutdown: shutdown.signal,
    });
    for (const attempt of [2, 3])
      await scenario.orchestrator.handleTurn({ ...req, runId: run.id, attempt, resumeCause: { kind: "shutdown" } });
    assert.deepEqual([first.status, prompts.length, prompts[1] !== prompts[0]], ["queued", 2, true]);
    assert.deepEqual(
      (await scenario.deliveries.pending("slack")).map((d) => d.text),
      addressed ? [ANSWER] : [],
    );
  });

test("a retried surface-tool turn does not post the reply its first attempt already delivered", async () => {
  const { orchestrator, runs, deliveries, turns } = buildScenario();
  const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;

  assert.equal((await orchestrator.handleTurn(slackInput(run.id, 1))).status, "silent");
  const delivered = await deliveries.pending("slack");
  assert.deepEqual(
    delivered.map((d) => d.text),
    [ANSWER],
    "the first attempt delivers the reply itself",
  );

  const retry = await orchestrator.handleTurn(slackInput(run.id, 2));
  assert.equal(retry.status, "silent", "the surface's own reply path gets nothing to post again");
  assert.equal(retry.reply, undefined);
  assert.equal(turns.length, 1, "the model is not asked to answer again");
  assert.deepEqual(await deliveries.pending("slack"), delivered, "the thread still has exactly one reply");
});

test("a retried surface-tool turn delivers a recorded reply its first attempt died before sending, once", async () => {
  const scenario = buildScenario();
  const { orchestrator, runs, deliveries, turns } = scenario;
  const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  await seedSlackTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "AgentMessage", text: ANSWER },
  ]);

  assert.equal((await orchestrator.handleTurn(slackInput(run.id, 2))).status, "silent");
  assert.equal((await orchestrator.handleTurn(slackInput(run.id, 3))).status, "silent");
  assert.deepEqual(
    (await deliveries.pending("slack")).map((d) => d.text),
    [ANSWER],
    "the reply is delivered once across repeated retries",
  );
  assert.equal(turns.length, 0);
});

test("a retried surface-tool turn does not repeat the acknowledgement its first attempt already posted", async () => {
  const scenario = buildScenario();
  const { orchestrator, runs, deliveries } = scenario;
  const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  await seedSlackTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "AgentMessage", text: `Checking now. ${ANSWER}` },
  ]);
  await deliveries.enqueue({
    destination: { type: "slack", target: "C1:100.1" },
    text: "Checking now.",
    idempotencyKey: `ack:${run.id}`,
    provenance: turnDeliveryProvenance({
      origin: { kind: "direct" },
      surface: "slack",
      fireKey: `ack:${run.id}`,
      sourceScopeId: scopeId("channel", "C1"),
      sourceThreadRef: slackThread,
    }),
  });

  assert.equal((await orchestrator.handleTurn(slackInput(run.id, 2))).status, "silent");
  assert.deepEqual(
    (await deliveries.pending("slack")).map((d) => d.text),
    ["Checking now.", ANSWER],
    "the replayed reply leaves out the acknowledgement already in the thread",
  );
});

test("a retried surface-tool turn whose model already posted does not deliver its trailing text", async () => {
  const scenario = buildScenario();
  const { orchestrator, runs, deliveries, turns } = scenario;
  const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  await seedSlackTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "ToolCall", tool: "slack", callId: "p1", body: { action: "post", text: "posted answer" } },
    { kind: "ToolResult", tool: "slack", callId: "p1", text: "[sent]", body: { action: "post", ok: true } },
    { kind: "AgentMessage", text: "trailing text the surface-tool rules withhold" },
  ]);

  const retry = await orchestrator.handleTurn(slackInput(run.id, 2));
  assert.equal(retry.status, "silent");
  assert.equal(retry.reply, undefined);
  assert.deepEqual(await deliveries.pending("slack"), []);
  assert.equal(turns.length, 0);
});

async function seedWebTurn(scenario: ReturnType<typeof buildScenario>, runId: string, items: NewItem[]) {
  const session = await scenario.sessions.getOrCreateByThread(conversation.threadRef, "dm", personalScope("U1"));
  const appended = await scenario.sessions.appendMany({ sessionId: session.id, turnId: runId }, items);
  await scenario.runs.noteTurnUserSeq(runId, appended[0]!.seq);
}

test("a retry of a person-stopped turn replays the stop with its partial, as the first attempt reported it", async () => {
  const scenario = buildScenario();
  const { orchestrator, runs, turns, input } = scenario;
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await seedWebTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "AgentMessage", text: "it runs on", body: { stopped: true } },
    { kind: "Stop", body: { reason: "by user" } },
  ]);

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.stopped, true, "the replay keeps the stop the first attempt recorded");
  assert.equal(retry.reply, "it runs on", "the partial is reported as a stopped reply, not a finished one");
  assert.equal(turns.length, 0, "the stopped turn is not run again");
});

test("a retry of a turn stopped by its run being cancelled replays silent and stopped", async () => {
  const scenario = buildScenario();
  const { orchestrator, runs, turns, input } = scenario;
  const run = (await runs.enqueue({ sessionId: conversation.threadRef, request: input(ASK) })).run;
  await seedWebTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "AgentMessage", text: "it runs on", body: { stopped: true, cancelled: true } },
    { kind: "Stop", body: { reason: "because the run was cancelled" } },
  ]);

  const retry = await orchestrator.handleTurn(input(ASK, { runId: run.id, attempt: 2 }));
  assert.equal(retry.status, "silent", "the cancelled partial is not handed out as a reply");
  assert.equal(retry.stopped, true);
  assert.equal(turns.length, 0);
});

test("a retried surface-tool turn does not re-send a reply its first attempt delivered through the fallback post", async () => {
  const scenario = buildScenario();
  const { orchestrator, runs, deliveries, turns } = scenario;
  const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  await seedSlackTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "AgentMessage", text: ANSWER },
  ]);
  const destination = { type: "slack", target: "slack:C1:100.1" };
  const fallbackKey = turnPostKeys(run.id).key(destination, 1);
  const fallback = await deliveries.enqueue({ destination, text: ANSWER, idempotencyKey: fallbackKey });
  fallback.expiredAt = Date.now() - 1000;
  assert.equal((await orchestrator.handleTurn(slackInput(run.id, 2))).status, "silent");
  assert.deepEqual(
    [(await deliveries.get(fallback.id))?.expiredAt, (await deliveries.pending("slack")).map((d) => d.idempotencyKey)],
    [undefined, [fallbackKey]],
  );
  await deliveries.fail(fallback.id, "channel_not_found", Date.now());
  assert.equal((await orchestrator.handleTurn(slackInput(run.id, 3))).status, "silent");
  assert.deepEqual(
    (await deliveries.pending("slack")).map((d) => d.idempotencyKey),
    [turnPostKeys(run.id).key(destination, 0)],
  );
  const noProvRun = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  const noProv = await deliveries.enqueue({
    destination,
    text: "no-prov",
    idempotencyKey: turnPostKeys(noProvRun.id).key(destination, 0),
  });
  noProv.expiredAt = Date.now() - 1000;
  await seedSlackTurn(scenario, noProvRun.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "ToolCall", tool: "slack", callId: "np0", body: { action: "post" } },
    { kind: "ToolResult", tool: "slack", callId: "np0", body: { ok: true, deliveryId: noProv.id } },
    { kind: "AgentMessage", text: ANSWER },
  ]);
  assert.equal((await orchestrator.handleTurn(slackInput(noProvRun.id, 2))).status, "silent");
  assert.equal((await deliveries.get(noProv.id))?.expiredAt, undefined);
  await deliveries.fail(noProv.id, "channel_not_found", Date.now());
  assert.equal((await orchestrator.handleTurn(slackInput(noProvRun.id, 3))).status, "silent");
  assert.ok(
    (await deliveries.pending("slack")).some(
      (d) => d.idempotencyKey === turnPostKeys(noProvRun.id).key(destination, 1),
    ),
  );
  assert.equal(turns.length, 0);
  const reachRun = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  await seedSlackTurn(scenario, reachRun.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "ToolCall", tool: "slack", callId: "r0", body: { action: "reach" } },
    { kind: "ToolResult", tool: "slack", callId: "r0", body: { ok: true } },
    { kind: "AgentMessage", text: "reached", body: { surfaceReplyPending: true } },
  ]);
  const other = { type: "slack", target: "slack:C-OTHER:1.0" };
  const enq = (dest: typeof destination, text: string, key: string) =>
    deliveries.enqueue({ destination: dest, text, idempotencyKey: key, provenance: slackProv(key, reachRun.id) });
  const local = await enq(destination, "local-sent", turnPostKeys(reachRun.id).key(destination, 0));
  await deliveries.ack(local.id, Date.now());
  const reached = await enq(other, "cross-room", turnPostKeys(reachRun.id).key(other, 1));
  assert.deepEqual([(await orchestrator.handleTurn(slackInput(reachRun.id, 2))).status, turns.length], ["silent", 0]);
  reached.expiredAt = Date.now() - 1000;
  assert.equal((await orchestrator.handleTurn({ ...slackInput(reachRun.id, 3), addressed: false })).status, "silent");
  const revived = await deliveries.get(reached.id);
  assert.deepEqual(
    [revived?.expiredAt, revived?.destination, (await deliveries.get(local.id))?.deliveredAt !== null],
    [undefined, other, true],
  );
});

const slackProv = (fireKey: string, sourceRunId?: string) =>
  turnDeliveryProvenance({
    origin: { kind: "direct" },
    surface: "slack",
    fireKey,
    sourceScopeId: scopeId("channel", "C1"),
    sourceThreadRef: slackThread,
    ...(sourceRunId ? { sourceRunId } : {}),
  });

test("a resumed turn after a thrown enqueue seeds past settled posts and dedups unsettled ones", async () => {
  const destination = { type: "slack", target: "slack:C1:100.1" };
  for (const mode of ["settled", "lost", "failed"] as const) {
    const lostResult = mode !== "settled";
    let step = 0;
    const scenario = buildScenario(false, async (turn) => {
      step += 1;
      const msg = mode === "lost" ? "sent at slot 1" : { 1: "after resume", 2: "attempt 3" }[step]!;
      const sent = await turn.tools.post!(msg);
      await turn.emit({ kind: "ToolCall", tool: "slack", callId: `r-${step}`, body: { action: "post" } });
      await turn.emit({
        kind: "ToolResult",
        tool: "slack",
        callId: `r-${step}`,
        body: { ok: true, deliveryId: sent.deliveryId },
      });
      if (mode === "failed" && step === 1) return { reply: "", stopped: true, interrupted: true, modelCalls: 1 };
      await turn.emit({ kind: "AgentMessage", text: "done" });
      return { reply: "done", modelCalls: 1 };
    });
    const { orchestrator, runs, deliveries } = scenario;
    const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
    const key1 = turnPostKeys(run.id).key(destination, 1);
    const d1 = await deliveries.enqueue({
      destination,
      text: "sent at slot 1",
      idempotencyKey: key1,
      provenance: slackProv(key1, lostResult ? run.id : undefined),
    });
    if (mode === "failed") await deliveries.fail(d1.id, "channel_not_found", Date.now());
    await seedSlackTurn(scenario, run.id, [
      { kind: "UserMessage", text: ASK },
      { kind: "ToolCall", tool: "slack", callId: "p0", body: { action: "post" } },
      { kind: "ToolResult", tool: "slack", callId: "p0", body: { ok: false, message: "enqueue threw" } },
      { kind: "ToolCall", tool: "slack", callId: "p1", body: { action: "post" } },
      ...(lostResult
        ? []
        : [{ kind: "ToolResult" as const, tool: "slack", callId: "p1", body: { ok: true, deliveryId: d1.id } }]),
    ]);
    if (lostResult)
      await scenario.sessions.appendMany(
        {
          sessionId: (await scenario.sessions.getByThread(slackThread))!.id,
          turnId: "00000000-0000-4000-8000-000000000002",
        },
        [
          { kind: "ToolCall", tool: "slack", callId: "other-p0", body: { action: "post" } },
          { kind: "ToolResult", tool: "slack", callId: "other-p0", body: { ok: true } },
        ],
      );
    await orchestrator.handleTurn(slackInput(run.id, 2));
    if (mode === "failed") {
      const settled2 = (await deliveries.pending("slack")).find((d) => d.text === "after resume")!;
      settled2.expiredAt = Date.now() - 1000;
      await orchestrator.handleTurn(slackInput(run.id, 3));
      const kept = await deliveries.get(settled2.id);
      assert.deepEqual([kept?.text, kept?.expiredAt], ["after resume", undefined]);
    }
    const texts = (await deliveries.pending("slack"))
      .filter((d) => d.idempotencyKey.startsWith(`post:${run.id}:`))
      .map((d) => d.text);
    const expected = {
      lost: ["sent at slot 1"],
      failed: ["after resume", "attempt 3"],
      settled: ["sent at slot 1", "after resume"],
    };
    assert.deepEqual(texts, expected[mode]);
  }
  for (const variant of ["direct", "fallback", "acked_failed"] as const) {
    let calls = 0;
    const scenario = buildScenario(false, async (turn) => {
      calls += 1;
      const reply = variant === "fallback" && calls === 1 ? "" : "plain continuation";
      await turn.emit({ kind: "AgentMessage", text: reply });
      return { reply, modelCalls: 1 };
    });
    const { orchestrator, runs, deliveries } = scenario;
    const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
    const key0 = turnPostKeys(run.id).key(destination, 0);
    const put = (text: string, k: string) =>
      deliveries.enqueue({ destination, text, idempotencyKey: k, provenance: slackProv(k, run.id) });
    await deliveries.ack((await put("working on it", `${key0}:interim`)).id, Date.now());
    const failed = await put("lost", key0);
    await deliveries.fail(failed.id, "channel_not_found", Date.now());
    await seedSlackTurn(scenario, run.id, [
      { kind: "UserMessage", text: ASK },
      { kind: "ToolCall", tool: "slack", callId: "f0", body: { action: "post" } },
      ...(variant === "acked_failed"
        ? [{ kind: "ToolResult" as const, tool: "slack", callId: "f0", body: { ok: true, deliveryId: failed.id } }]
        : []),
    ]);
    await orchestrator.handleTurn(slackInput(run.id, 2));
    assert.deepEqual(
      (await deliveries.pending("slack")).map((d) => d.text),
      ["plain continuation"],
    );
  }
});

test("a retry replays bare user Stop with its scope, silent tool results, and re-runs bare lease-loss cancels", async () => {
  const scenario = buildScenario();
  const { orchestrator, runs, signals, deliveries, turns } = scenario;
  const replaySlack = async (items: NewItem[], abort?: { scope?: "session" | "run" }) => {
    const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
    if (abort) await signals.send(run.id, { kind: "abort", reason: "by user", ...abort });
    await seedSlackTurn(scenario, run.id, [{ kind: "UserMessage", text: ASK }, ...items]);
    return orchestrator.handleTurn(slackInput(run.id, 2));
  };
  const stop: NewItem = { kind: "Stop", body: { reason: "by user" } };
  const silent = (callId: string): NewItem => ({
    kind: "ToolResult",
    tool: "finish_silently",
    callId,
    body: { silent: true },
  });
  const u = await replaySlack([stop], { scope: "session" });
  const n = await replaySlack([{ kind: "AgentMessage", text: "draft" }, stop], {});
  const s = await replaySlack([
    { kind: "AgentMessage", text: "draft", body: { surfaceReplyPending: true } },
    silent("s1"),
    { kind: "AgentMessage", text: "" },
  ]);
  const k = await replaySlack([
    { kind: "AgentMessage", text: "it runs on", body: { stopped: true } },
    { kind: "Stop", body: { reason: "because the run was cancelled" } },
  ]);
  assert.deepEqual(
    [u.status, u.stopped, u.stopScope, n.status, n.stopped, n.stopScope, s.status, k.status, k.stopped],
    ["silent", true, "session", "silent", true, undefined, "silent", "silent", true],
  );
  assert.deepEqual([(await deliveries.pending("slack")).length, turns.length], [0, 0]);
  const g = await replaySlack([silent("s2")]);
  const l = await replaySlack([{ kind: "Stop", body: { reason: "because the run was cancelled" } }]);
  assert.deepEqual([g.stopped, l.stopped, turns.length], [undefined, undefined, 2]);
  const partialRun = (await runs.enqueue({ sessionId: conversation.threadRef, request: scenario.input(ASK) })).run;
  await signals.send(partialRun.id, { kind: "abort", reason: "by user", scope: "run" });
  await seedWebTurn(scenario, partialRun.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "AgentMessage", text: "half", body: { stopped: true } },
    stop,
  ]);
  const p = await orchestrator.handleTurn(scenario.input(ASK, { runId: partialRun.id, attempt: 2 }));
  assert.deepEqual([p.status, p.reply, p.stopped, p.stopScope], ["ok", "half", true, "run"]);
});

test("out-of-order parallel posts reuse slot 0 interrupted delivery when slot 1 already completed", async () => {
  const scenario = buildScenario(false, async (turn) => {
    await turn.tools.post("first-retry");
    await turn.tools.post("third");
    return { reply: "", modelCalls: 1 };
  });
  const { orchestrator, runs, deliveries } = scenario;
  const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  const dest = { type: "slack", target: "slack:C1:100.1" };
  const d0 = await deliveries.enqueue({
    destination: dest,
    text: "first",
    idempotencyKey: `post:${run.id}:slack:slack:C1:100.1:0`,
  });
  const d1 = await deliveries.enqueue({
    destination: dest,
    text: "second",
    idempotencyKey: `post:${run.id}:slack:slack:C1:100.1:1`,
  });
  await seedSlackTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "ToolCall", tool: "slack", callId: "c0", body: { action: "post" } },
    { kind: "ToolCall", tool: "slack", callId: "c1", body: { action: "post" } },
    { kind: "ToolResult", tool: "slack", callId: "c1", body: { ok: true, deliveryId: d1.id } },
    { kind: "ToolResult", tool: "slack", callId: "c0", isError: true, body: { interrupted: true, deliveryId: d0.id } },
  ]);
  const res = await orchestrator.handleTurn(slackInput(run.id, 2));
  assert.equal(res.status, "silent", res.reason);
  assert.deepEqual((await deliveries.pending("slack")).map((d) => [d.idempotencyKey, d.text]).sort(), [
    [`post:${run.id}:slack:slack:C1:100.1:0`, "first"],
    [`post:${run.id}:slack:slack:C1:100.1:1`, "second"],
    [`post:${run.id}:slack:slack:C1:100.1:2`, "third"],
  ]);
});

test("retrying an interrupted file post reuses identical uploads while distinct files or changed bytes allocate fresh slots", async () => {
  const bytesMap: Record<string, Uint8Array> = {
    "a/report.txt": Buffer.from("same-bytes"),
    "b/report.txt": Buffer.from("diff-bytes"),
  };
  const scenario = buildScenario(false, async (turn) => {
    await turn.tools.post("same stored", undefined, [{ file_id: "file-same" }]);
    await turn.tools.post("other stored", undefined, [{ file_id: "file-other" }]);
    await turn.tools.post("same path", undefined, ["a/report.txt"]);
    await turn.tools.post("diff path", undefined, ["b/report.txt"]);
    return { reply: "", modelCalls: 1 };
  });
  const { orchestrator, runs, files, deliveries, sandbox } = scenario;
  Object.assign(sandbox, {
    provision: async () => ({ id: "sb-1", rootDir: "/root/workspace" }),
    readFileBytes: async (_h: unknown, p: string) => bytesMap[p] ?? null,
    listDir: async () => [],
    removeDir: async () => {},
    writeFile: async () => {},
    writeFileBytes: async () => {},
    readFile: async () => null,
    teardown: async () => {},
  });
  const owner = scopeId("personal", "U1");
  for (const id of ["file-same", "file-other"])
    await files.put({
      id,
      ownerScopeId: owner,
      createdBy: "U1",
      name: "report.txt",
      path: `artifacts/${id}/report.txt`,
      mimetype: "text/plain",
      data: Buffer.from("same-bytes"),
      direction: "out",
    });
  const run = (await runs.enqueue({ sessionId: slackThread, request: slackInput("", 1) })).run;
  const dest = { type: "slack", target: "slack:C1:100.1" };
  const sameDigest = createHash("sha256").update("same-bytes").digest("hex");
  const diffDigest = createHash("sha256").update("diff-bytes").digest("hex");
  const samePathId = fileArtifactId(`${run.id}:${sameDigest}`, "out", 0);
  const diffPathId = fileArtifactId(`${run.id}:${diffDigest}`, "out", 0);
  const d0 = await deliveries.enqueue({
    destination: dest,
    text: "same stored",
    attachments: [
      {
        name: "report.txt",
        mimetype: "text/plain",
        sizeBytes: 10,
        blobId: "0".repeat(31) + "1",
        artifactId: "file-same",
      },
    ],
    idempotencyKey: `post:${run.id}:slack:slack:C1:100.1:0`,
  });
  const d1 = await deliveries.enqueue({
    destination: dest,
    text: "same path",
    attachments: [
      {
        name: "report.txt",
        mimetype: "text/plain",
        sizeBytes: 10,
        blobId: "0".repeat(31) + "2",
        artifactId: samePathId,
      },
    ],
    idempotencyKey: `post:${run.id}:slack:slack:C1:100.1:1`,
  });
  await seedSlackTurn(scenario, run.id, [
    { kind: "UserMessage", text: ASK },
    { kind: "ToolCall", tool: "slack", callId: "c0", body: { action: "post" } },
    { kind: "ToolResult", tool: "slack", callId: "c0", isError: true, body: { interrupted: true, deliveryId: d0.id } },
    { kind: "ToolCall", tool: "slack", callId: "c1", body: { action: "post" } },
    { kind: "ToolResult", tool: "slack", callId: "c1", isError: true, body: { interrupted: true, deliveryId: d1.id } },
  ]);
  const res = await orchestrator.handleTurn(slackInput(run.id, 2));
  assert.equal(res.status, "silent", res.reason);
  const rows = await deliveries.pending("slack");
  assert.equal(new Set(rows.map((d) => d.idempotencyKey)).size, 4);
  assert.deepEqual(
    rows.map((d) => d.attachments?.[0]?.artifactId).sort(),
    ["file-other", "file-same", diffPathId, samePathId].sort(),
  );
  assert.equal(rows.find((d) => d.attachments?.[0]?.artifactId === "file-same")?.idempotencyKey, d0.idempotencyKey);
  assert.equal(rows.find((d) => d.attachments?.[0]?.artifactId === samePathId)?.idempotencyKey, d1.idempotencyKey);
});
