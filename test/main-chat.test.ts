import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import type { Agent } from "../src/agent/agent.ts";
import { parseScopeId, type Session } from "../src/types.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { settle } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";

test("each bot's main chat opens once, wears its bot and coordinates web turns and subagent wakes", async (t) => {
  const turns: Array<{ id: string; delegateWork?: boolean }> = [];
  let child = "";
  const agent: Agent = {
    async runTurn(turn) {
      if (turn.session.parentSessionId) return { reply: "checked", modelCalls: 1 };
      turns.push({ id: turn.session.id, delegateWork: turn.delegateWork });
      if (turn.delegateWork && !child) {
        const opened = await turn.tools.sessionSyscalls!.open({ task: "check the deploy" });
        assert.ok(opened.ok);
        child = opened.sessionId;
      }
      return { reply: "ok", modelCalls: 1 };
    },
  };
  const built = buildApp(testConfig({ workers: 1 }), { agent });
  built.runtime.start();
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  t.after(async () => {
    await built.runtime.stop();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const web = async (threadRef: string) =>
    (await built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef },
      text: "check the deploy",
    }))!.sessionId!;
  const plain = await web("web:U1:plain");
  const scope = (await built.sessions.get(plain))!.scopeId;
  const principalId = parseScopeId(scope).ref;
  const open = (mainChatBot: string, scopeId: string = scope, restoreArchived?: boolean) =>
    fetch(`${base}/v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId, scopeId, mainChatBot, restoreArchived }),
    }).then(async (r) => ({ status: r.status, session: ((await r.json()) as { session?: Session }).session }));
  const persona = (await built.app.personas!.create(principalId, { name: "Ada" })) as { value: { id: string } };

  assert.equal((await open("personal")).status, 403);
  await built.featureFlags.setEnabled("bot-first", scope, true, "admin");
  assert.deepEqual(
    [(await open("personal", "channel:C1")).status, (await open("a:b")).status, (await open("ghost")).status],
    [400, 400, 404],
  );
  const raced = await Promise.all([open("personal"), open("personal")]);
  const main = raced[0]!.session!;
  assert.deepEqual(
    raced.map((r) => [r.status, r.session?.id]),
    [
      [201, main.id],
      [201, main.id],
    ],
  );
  const bot = (await open(persona.value.id)).session!;
  assert.equal(bot.personaId, persona.value.id);
  assert.equal(bot.canContinue, true);
  assert.equal(main.canContinue, true);
  await fetch(`${base}/v1/sessions/${main.id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ principalId, archived: true, title: "Mine" }),
  });
  assert.equal((await open("personal")).session?.archived, true);
  const reopened = (await open("personal", scope, true)).session!;
  assert.deepEqual([reopened.id, reopened.archived ?? false, reopened.title], [main.id, false, "Mine"]);

  turns.length = 0;
  await web(main.threadRef);
  await settle(async () => turns.length >= 2);
  await web(bot.threadRef);
  await built.sessions.setPersona(bot.id, null);
  await web(bot.threadRef);
  await web("web:U1:plain");
  assert.deepEqual(turns, [
    { id: main.id, delegateWork: true },
    { id: main.id, delegateWork: true },
    { id: bot.id, delegateWork: true },
    { id: bot.id, delegateWork: false },
    { id: plain, delegateWork: false },
  ]);
  assert.equal((await built.sessions.get(child))?.spawnMeta?.persistent, true);
  await built.featureFlags.setEnabled("bot-first", scope, false, "admin");
  await web(main.threadRef);
  assert.deepEqual(turns.at(-1), { id: main.id, delegateWork: false });
});
