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
  const response = await postTurn({ clientSurface: "ios" }, "web:alice:client-surface-ios");
  assert.equal(response.status, 202);
  const { runId } = (await response.json()) as { runId: string };
  assert.equal((await built.runs.get(runId))?.request.clientSurface, "ios");
});

test("a client surface is kept on turns of other surfaces, as approval replays into swarm workers are", async () => {
  const response = await postTurn(
    {
      surface: "cron",
      actor: { externalId: "internal:owner" },
      conversation: {
        kind: "channel",
        channelRef: "C9",
        threadRef: "t-client-surface-cron",
        audience: [{ externalId: "internal:owner" }],
      },
      origin: { kind: "automation" },
      clientSurface: "browser",
    },
    "unused",
  );
  assert.equal(response.status, 202);
  const { runId } = (await response.json()) as { runId: string };
  assert.equal((await built.runs.get(runId))?.request.clientSurface, "browser");
});

test("each message a person sends gets its own QM id on any surface, kept on its run and shown to the agent", async () => {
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
    if (ids.at(-1)) assert.ok(seen.at(-1)!.includes(ids.at(-1)!), "the agent is shown the id its run stores");
  }
  assert.equal(ids[3], undefined, "scheduled work is not a person's message");
  assert.equal(new Set(ids.slice(0, 3).filter(Boolean)).size, 3);
});

test("an unknown client surface is refused", async () => {
  assert.equal((await postTurn({ clientSurface: "watch" }, "web:alice:client-surface-bad")).status, 400);
});

test("a conversation keeps the first client that sent to it, each message keeps its own, and legacy ones stay unknown", async () => {
  const say = (text: string, clientSurface: ClientSurface | undefined, threadRef: string, surface = "web") => ({
    surface,
    ...(clientSurface ? { clientSurface } : {}),
    actor: { externalId: "U1" },
    conversation: { kind: "dm" as const, threadRef },
    text,
    origin: { kind: "human" as const },
  });
  const environments: string[] = [];
  const mock = createMockAgent();
  const { app, sessions, runtime } = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "client-origin-")) }), {
    agent: {
      ...mock,
      async runTurn(turn) {
        environments.push(turn.environment ?? "");
        const result = await mock.runTurn(turn);
        if (turn.input === "steer from embedded")
          await recordSteerIntake(
            turn,
            await turn.prepareSteer!("steer", say("steer", "embedded", turn.session.threadRef)),
          );
        return result;
      },
    },
  });
  try {
    const threadRef = "web:U1:client-origin";
    await app.turn(say("steer from embedded", "browser", threadRef));
    await app.turn(say("embedded again", "embedded", threadRef));
    await app.turn(say("from slack", undefined, threadRef, "slack"));
    assert.match(environments[1]!, /embedded/i, "the model hears about the switch even after an embedded steer");
    const session = (await sessions.getByThread(threadRef))!;
    assert.equal(session.clientSurface, "browser");
    const summary = (await sessions.scopeSessionSummaries(session.scopeId, false, { limit: 10 })).find(
      (s) => s.id === session.id,
    )!;
    assert.deepEqual([summary.surface, summary.clientSurface], ["web", "browser"]);
    const sources = (await sessions.getItems(session.id)).filter(isUserItem).map((item) => item.body.source);
    assert.deepEqual(sources, [
      { surface: "web", client: "browser" },
      { surface: "web", client: "embedded" },
      { surface: "web", client: "embedded" },
      { surface: "slack" },
    ]);

    const spawned = (await app.spawnSession("U1", { scopeId: session.scopeId }))!.session;
    const forked = (await app.forkSession(session.id, "U1"))!.session;
    await sessions.getOrCreateByThread("web:U1:legacy", "dm", session.scopeId, undefined, "web");
    for (const ref of [spawned.threadRef, forked.threadRef, "web:U1:legacy"]) {
      assert.equal((await sessions.getByThread(ref))?.clientSurface, undefined);
      await app.turn(say("first real message", "embedded", ref));
      await app.turn(say("later message", "ios", ref));
    }
    assert.equal((await sessions.getByThread(spawned.threadRef))?.clientSurface, "embedded");
    assert.equal((await sessions.getByThread(forked.threadRef))?.clientSurface, "embedded");
    assert.equal((await sessions.getByThread("web:U1:legacy"))?.clientSurface, undefined);
  } finally {
    await runtime.stop();
  }
});
