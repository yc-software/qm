import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import type { Agent } from "../src/agent/agent.ts";
import { parseScopeId } from "../src/types.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { settle } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";

test("one main chat per bot binds atomically and coordinates its web turns and subagent wakes", async (t) => {
  const turns: Array<{ id: string; delegateWork?: boolean }> = [];
  let main = "";
  let child = "";
  const agent: Agent = {
    async runTurn(turn) {
      if (turn.session.parentSessionId) return { reply: "checked", modelCalls: 1 };
      turns.push({ id: turn.session.id, delegateWork: turn.delegateWork });
      if (turn.session.id === main && turns.length === 1) {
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
  const web = async (thread: string) =>
    (await built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: thread },
      text: "check the deploy",
    }))!.sessionId!;
  const [a, b] = [await web("web:U1:a"), await web("web:U1:b")];
  const scope = (await built.sessions.get(a))!.scopeId;
  const principalId = parseScopeId(scope).ref;
  const call = (method: string, path: string, body: object) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId, ...body }),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as { sessionId?: string } }));
  const bind = (value: unknown) => call("PUT", "/v1/ui-state", { key: "bot-first-threads", value });

  assert.equal((await bind({ personal: a })).status, 403);
  await built.featureFlags.setEnabled("bot-first", scope, true, "admin");
  assert.deepEqual(
    [(await bind({ personal: a, other: b })).status, (await bind({ "persona-x": a })).status],
    [400, 422],
  );
  const raced = await Promise.all([bind({ personal: a }), bind({ personal: b })]);
  const winner = raced[0]!.body.sessionId!;
  assert.deepEqual(
    raced.map(({ body }) => body.sessionId),
    [winner, winner],
  );
  assert.deepEqual((await built.uiState.get(`${principalId}#bot-first-threads`))!.value, { personal: winner });
  main = winner === a ? b : a;
  assert.equal((await call("POST", `/v1/sessions/${winner}`, { archived: true })).status, 200);
  assert.deepEqual((await bind({ personal: main })).body, {
    ok: true,
    updatedAt: (await built.uiState.get(`${principalId}#bot-first-threads`))!.updatedAt,
    sessionId: main,
  });

  turns.length = 0;
  await web(main === a ? "web:U1:a" : "web:U1:b");
  await settle(async () => turns.length >= 2);
  await web(main === a ? "web:U1:b" : "web:U1:a");
  assert.deepEqual(turns, [
    { id: main, delegateWork: true },
    { id: main, delegateWork: true },
    { id: winner, delegateWork: false },
  ]);
  assert.equal((await built.sessions.get(child))?.spawnMeta?.persistent, true);
  await built.featureFlags.setEnabled("bot-first", scope, false, "admin");
  await web(main === a ? "web:U1:a" : "web:U1:b");
  assert.deepEqual(turns.at(-1), { id: main, delegateWork: false });
});
