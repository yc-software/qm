import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import type { Agent } from "../src/agent/agent.ts";
import { parseScopeId, type Session } from "../src/types.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { settle } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";

test("each bot's main chat opens once titled, wears its bot, sees its other sessions and hands work to sessions that report back", async (t) => {
  const turns: Array<{ id: string; delegateWork?: boolean }> = [];
  const started: string[] = [];
  const starters = new Set<string>();
  const asked: string[] = [];
  const seen: unknown[] = [];
  const sides = new Map<string, unknown>();
  const notes = new Map<string, string>();
  const recalled = new Map<string, string[]>();
  const agent: Agent = {
    async runTurn(turn) {
      const calls = turn.tools.sessionSyscalls!;
      for (const mail of (await calls.receive?.()) ?? []) sides.set(mail.id, mail.mainChat);
      if (started.includes(turn.session.id)) {
        asked.push(turn.input);
        const mainId = /target (\S+), wake true/.exec(turn.input)?.[1];
        if (mainId && turn.session.id === started[0])
          seen.push((await calls.write({ peer: true, wake: true, target: mainId, text: "deployed" })).ok);
        return { reply: "checked", modelCalls: 1 };
      }
      turns.push({ id: turn.session.id, delegateWork: turn.delegateWork });
      notes.set(turn.session.id, turn.environment ?? "");
      recalled.set(
        turn.session.id,
        turn.history.flatMap((item) => (item.kind === "AgentMessage" ? [item.text ?? ""] : [])),
      );
      if (turn.mainChat && !starters.has(turn.session.id)) {
        starters.add(turn.session.id);
        const tools = createAgentTools(
          { current: turn.tools },
          { delegateWork: turn.delegateWork, mainChat: turn.mainChat, sessionTools: true },
        );
        for (const name of ["execute", "code", "background", "subagents", "sessions"])
          assert.ok(
            tools.some((tool) => tool.name === name),
            name,
          );
        const opened = await calls.start!({ text: "check the deploy", title: "Deploy checked", fork: false });
        if (opened.ok) started.push(opened.sessionId);
      } else if (turn.mainChat && asked.length === 1) {
        const sent = await calls.write({ peer: true, wake: true, target: started[0]!, text: "and staging" });
        seen.push(sent.ok && sent.delivered);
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
  assert.equal(main.title, "Main chat");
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
  await built.sessions.append({ sessionId: plain }, { kind: "AgentMessage", text: "deployed" });
  await web(main.threadRef);
  await settle(async () => turns.length >= 2);
  assert.match(notes.get(main.id)!, new RegExp(`- check the deploy \\(${plain}\\) — replied, unread`));
  await web(bot.threadRef);
  assert.doesNotMatch(notes.get(bot.id)!, /check the deploy/);
  await built.sessions.setPersona(bot.id, null);
  await web(bot.threadRef);
  await web("web:U1:plain");
  assert.deepEqual(turns, [
    { id: main.id, delegateWork: false },
    { id: main.id, delegateWork: false },
    { id: bot.id, delegateWork: false },
    { id: bot.id, delegateWork: false },
    { id: plain, delegateWork: false },
  ]);
  assert.deepEqual(seen, [true, "queued_turn"]);
  assert.deepEqual([...sides.values()].sort(), ["followup", "report"]);
  assert.match(asked[1]!, /main chat sent this session a follow-up/);
  const [first, second] = await Promise.all(started.map((id) => built.sessions.get(id)));
  const opening = (await built.runs.list()).find(
    (run) => run.sessionId === first?.threadRef && run.request.origin.kind === "direct",
  );
  assert.equal((await built.app.getRun(opening!.id))?.input?.text, "check the deploy");
  assert.deepEqual(
    [first?.parentSessionId, first?.title, first?.personaId ?? null, second?.personaId],
    [undefined, "Deploy checked", null, persona.value.id],
  );
  const clear = (id: string) =>
    fetch(`${base}/v1/sessions/${id}/clear`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId }),
    }).then((r) => r.status);
  const shown = async () => {
    const page = (await built.app.getSessionForViewer(main.id, { actorId: principalId }, { tailTurns: 20 }))!;
    if (page.earlierItems) assert.equal(page.items[0]?.kind, "ContextCompaction");
    return [page.items.some((item) => item.kind === "AgentMessage"), (page.earlierItems ?? 0) > 0];
  };
  const said = async (text: string) => {
    await built.sessions.append({ sessionId: main.id }, { kind: "AgentMessage", text });
    await web(main.threadRef);
    await settle(async () => !(await built.runs.inFlightForThread(main.threadRef)).length);
    return [recalled.get(main.id), await shown()];
  };
  assert.deepEqual(await said("before"), [["before"], [true, false]]);
  assert.deepEqual([await clear(plain), await clear(main.id), await clear(main.id)], [404, 200, 200]);
  assert.deepEqual(await shown(), [false, true]);
  assert.deepEqual(await said("after"), [["after"], [true, true]]);
  await built.featureFlags.setEnabled("bot-first", scope, false, "admin");
  await web(main.threadRef);
  assert.deepEqual(turns.at(-1), { id: main.id, delegateWork: false });
});
