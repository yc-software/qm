import "./support/auto-fake-sprites.ts";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { signedHeaders } from "../plugins/chassis/src/core-client.ts";
import { testConfig } from "./support/test-config.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { recordSteerIntake } from "../src/agent/turn-support.ts";
import { isUserItem } from "../src/sessions/items.ts";
import type { ClientSurface } from "../plugins/chassis/src/client-surface.ts";
import type { TurnRequest } from "../src/types.ts";

const SECRET = "core-signing-secret".repeat(3);
const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "turn-client-surface-")) }));
const core = createServer(built.app, {
  ...testCore(built),
  replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
  signingSecret: SECRET,
});
core.listen(0);
const base = `http://localhost:${(core.address() as AddressInfo).port}`;

after(async () => {
  await new Promise<void>((r) => core.close(() => r()));
  await built.runtime.stop();
});

async function postTurn(fields: Record<string, unknown>, threadRef: string): Promise<Response> {
  const body = JSON.stringify({
    surface: "web",
    actor: { externalId: "alice" },
    conversation: { kind: "dm", threadRef },
    text: "hello",
    origin: { kind: "human" },
    async: true,
    ...fields,
  });
  return fetch(`${base}/v1/turns`, {
    method: "POST",
    headers: { ...signedHeaders(SECRET, "POST", "/v1/turns", body), "content-type": "application/json" },
    body,
  });
}

test("a web turn keeps the client surface it came from on its run", async () => {
  const claimed = { clientSurface: "ios", typedOn: { desktopApp: false } };
  const response = await postTurn(claimed, "web:alice:client-surface-ios");
  assert.equal(response.status, 202);
  const { runId } = (await response.json()) as { runId: string };
  const { clientSurface, typedOn } = (await built.runs.get(runId))!.request;
  assert.deepEqual([clientSurface, typedOn], ["ios", undefined]);
});

test("a steer that missed its run replays with the client that run came from", async () => {
  const threadRef = "web:alice:client-surface-orphan";
  const response = await postTurn({ clientSurface: "embedded" }, threadRef);
  const posted = (await response.json()) as { runId: string };
  const finish = async (id: string) =>
    built.runs.complete(id, (await built.runs.claimById(id, "worker", 60_000))!.leaseToken!, { status: "ok" });
  await finish(posted.runId);
  const typed = { ...(await built.runs.get(posted.runId))!.request, typedOn: { desktopApp: false as const } };
  const runId = (await built.runs.enqueue({ sessionId: threadRef, request: typed })).run.id;
  await finish(runId);
  await built.signals.send(runId, { kind: "steer", text: "one more thing" });
  await built.app.replayOrphanedRunSignals(runId);
  const replays = (await built.runs.inFlightForThread(threadRef)).filter((run) =>
    run.dedupKey?.startsWith("signal-replay:"),
  );
  assert.deepEqual(
    replays.map((run) => [run.request.surface, run.request.clientSurface, run.request.typedOn]),
    [["web", "embedded", undefined]],
    "and not as a message the person typed",
  );
});

test("a client sent with a non-web surface is accepted and dropped", async () => {
  const response = await postTurn({ surface: "slack", clientSurface: "browser" }, "dm:D-client-surface-slack");
  assert.equal(response.status, 202);
  const { runId } = (await response.json()) as { runId: string };
  const stored = (await built.runs.get(runId))?.request;
  assert.equal(stored?.surface, "slack");
  assert.equal(stored?.clientSurface, undefined);
});

test("each message a person sends gets its own QM id on any surface, kept on its run and not shown to the agent", async () => {
  const seen: string[] = [];
  const mock = createMockAgent();
  const { app, runs } = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "turn-message-id-")) }), {
    agent: { ...mock, runTurn: (turn) => (seen.push(turn.environment ?? ""), mock.runTurn(turn)) },
  });
  const ids: Array<string | undefined> = [];
  for (const [surface, threadRef, origin] of [
    ["web", "web:U1:message-id", { kind: "human" }],
    ["web", "web:U1:message-id", { kind: "human" }],
    ["slack", "dm:D-message-id", { kind: "human", messageTs: "100.1" }],
    ["cron", "cron:message-id", { kind: "automation" }],
  ] as const) {
    await app.turn({
      surface,
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef },
      text: "hello",
      origin,
    });
    const stored = (await runs.list({ threadRef, limit: 1 }))[0]!.request.origin;
    assert.deepEqual({ ...stored, id: undefined }, { ...origin, id: undefined }, "the surface's own id is untouched");
    ids.push("id" in stored ? stored.id : undefined);
    if (ids.at(-1)) assert.ok(!seen.at(-1)!.includes(ids.at(-1)!), "the agent is not shown the id its run stores");
  }
  assert.equal(ids[3], undefined, "scheduled work is not a person's message");
  assert.equal(new Set(ids.slice(0, 3).filter(Boolean)).size, 3);
});

test("an unknown client surface is refused", async () => {
  assert.equal((await postTurn({ clientSurface: "watch" }, "web:alice:client-surface-bad")).status, 400);
});

const say = (text: string, clientSurface: ClientSurface | undefined, threadRef: string): TurnRequest => ({
  surface: "web",
  ...(clientSurface ? { clientSurface } : {}),
  actor: { externalId: "U1" },
  conversation: { kind: "dm" as const, threadRef },
  text,
  origin: { kind: "human" as const },
});

const cron = (text: string): TurnRequest => ({
  ...say(text, "browser", "web:U1:automated"),
  origin: { kind: "automation" },
});

test("each message keeps the source it was sent from, and the client the person switched to", async () => {
  const environments: string[] = [];
  const mock = createMockAgent();
  const { app, sessions, runtime } = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "client-origin-")) }), {
    agent: {
      ...mock,
      async runTurn(turn) {
        environments.push(turn.environment ?? "");
        const result = await mock.runTurn(turn);
        const steer = {
          "steer from embedded": { ...say("steer", "embedded", turn.session.threadRef), spoken: true },
          cron: cron("steer"),
        }[turn.input];
        if (steer) await recordSteerIntake(turn, await turn.prepareSteer!(steer.text, steer));
        return result;
      },
    },
  });
  try {
    const threadRef = "web:U1:client-origin";
    await app.turn(say("steer from embedded", "browser", threadRef));
    await app.turn({ ...say("embedded again", "embedded", threadRef), spoken: true });
    const { clientSurface: _client, ...slack } = say("from slack", undefined, threadRef);
    await app.turn({ ...slack, surface: "slack" });
    assert.match(environments[1]!, /embedded/i, "the model hears about the switch even after an embedded steer");
    const session = (await sessions.getByThread(threadRef))!;
    const sources = (await sessions.getItems(session.id)).filter(isUserItem).map((item) => item.body.source);
    assert.deepEqual(sources, [
      { surface: "web", client: "browser" },
      { surface: "web", client: "embedded", spoken: true },
      { surface: "web", client: "embedded", spoken: true },
      { surface: "slack" },
    ]);
    await app.turn(cron("cron"));
    assert.equal((await sessions.getByThread("web:U1:automated"))?.firstUserSource, undefined);
  } finally {
    await runtime.stop();
  }
});

test("a conversation takes the source of its first person-sent message, and an older one takes it on its next message", async () => {
  const { app, sessions } = built;
  await app.turn({ ...say("first", "embedded", "web:U1:summary-source"), spoken: true });
  await app.turn(say("second", "ios", "web:U1:summary-source"));
  const current = (await sessions.getByThread("web:U1:summary-source"))!;
  const older = await sessions.getOrCreateByThread("web:U1:summary-older", "dm", current.scopeId, undefined, "web");
  await sessions.append({ sessionId: older.id }, { kind: "UserMessage", text: "from before sources" });
  const summaries = await sessions.scopeSessionSummaries(current.scopeId, false, { limit: 50 });
  const sourceOf = (id: string) => summaries.find((s) => s.id === id)?.source;
  const spoken = { surface: "web", client: "embedded", spoken: true };
  assert.deepEqual(sourceOf(current.id), spoken);
  assert.deepEqual(sourceOf(older.id), { surface: "web" });
  const fork = await sessions.getOrCreateByThread("web:U1:summary-fork", "dm", current.scopeId, undefined, "web");
  await sessions.appendCopies({ sessionId: fork.id }, await sessions.getItems(current.id));
  const rows = await Promise.all([current.id, older.id, fork.id].map((id) => sessions.get(id)));
  assert.deepEqual(
    rows.map((row) => row?.firstUserSource),
    [spoken, undefined, spoken],
  );
  await app.turn(say("back again", "ios", "web:U1:summary-older"));
  assert.deepEqual((await sessions.get(older.id))?.firstUserSource, { surface: "web", client: "ios" });
  const handover = { ...say("handed over", undefined, "web:U1:summary-handover"), spawned: true };
  await app.turn({ ...handover, sessionSenderId: current.id });
  assert.equal((await sessions.getByThread("web:U1:summary-handover"))?.firstUserSource, undefined);
});
