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
import { cancelGoal, createGoalRecord } from "../src/agent/goal.ts";
import { testConfig } from "./support/test-config.ts";

test("each bot's main chat opens once titled, wears its bot, lists only its own sessions and hands work to sessions that report back", async (t) => {
  const turns: Array<{ id: string; delegateWork?: boolean }> = [];
  const started: string[] = [];
  const starters = new Set<string>();
  const asked: string[] = [];
  const reports: Array<[string, string]> = [];
  const seen: unknown[] = [];
  const mail = new Map<string, string>();
  const listed = new Map<string, string[]>();
  let mainId = "";
  let followUp = false;
  const isMain = (turn: { session: Session }) => turn.session.threadRef.includes(":main:");
  const recalled = new Map<string, string[]>();
  const agent: Agent = {
    async runTurn(turn) {
      const calls = turn.tools.sessionSyscalls!;
      const received = (await calls.receive?.()) ?? [];
      for (const got of received)
        mail.set(
          got.id,
          [turn.session.id, got.senderId, got.peerDepth !== undefined, got.resultOf !== undefined].join(),
        );
      if (followUp && turn.session.id === mainId) {
        followUp = false;
        await calls.write({ peer: true, wake: true, target: started[0]!, text: "and prod" });
      }
      if (asked.length >= 2 && !started.includes(turn.session.id) && !turn.input.includes("check the deploy"))
        return { reply: "noted", modelCalls: 1 };
      if (started.includes(turn.session.id)) {
        asked.push(turn.input);
        reports.push([turn.session.id, turn.systemPrompt]);
        if (asked.length === 1)
          seen.push((await calls.write({ peer: true, wake: true, target: mainId, text: "deployed" })).ok);
        return { reply: "verified", modelCalls: 1 };
      }
      turns.push({ id: turn.session.id, delegateWork: turn.delegateWork });
      if (isMain(turn))
        listed.set(
          turn.session.id,
          ((await calls.list!()) as { sessions: Array<{ sessionId: string }> }).sessions.map((s) => s.sessionId),
        );
      recalled.set(
        turn.session.id,
        turn.history.flatMap((item) => (item.kind === "AgentMessage" ? [item.text ?? ""] : [])),
      );
      if (isMain(turn) && !starters.has(turn.session.id)) {
        starters.add(turn.session.id);
        const tools = createAgentTools(
          { current: turn.tools },
          { delegateWork: turn.delegateWork, sessionTools: true },
        );
        for (const name of ["execute", "code", "background", "subagents", "sessions"])
          assert.ok(
            tools.some((tool) => tool.name === name),
            name,
          );
        const opened = await calls.start!({ text: "check the deploy", title: "Deploy checked", fork: false });
        if (opened.ok) started.push(opened.sessionId);
      } else if (isMain(turn) && asked.length === 1) {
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
  mainId = main.id;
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
  assert.ok(listed.get(main.id)!.includes(plain) && !listed.get(main.id)!.includes(bot.id));
  assert.ok(!listed.get(bot.id)!.includes(plain));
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
  const [first, second] = await Promise.all(started.map((id) => built.sessions.get(id)));
  assert.deepEqual([first?.spawnMeta?.reportTo, second?.spawnMeta?.reportTo], [main.id, bot.id]);
  assert.deepEqual(
    [
      ...new Set(
        reports.map(([id, prompt]) =>
          [id === first!.id, prompt.includes(`(session ${main.id})`), prompt.includes(`(session ${bot.id})`)].join(),
        ),
      ),
    ].sort(),
    ["false,false,true", "true,true,false"],
  );
  assert.ok(reports.filter(([id]) => id === first!.id).length >= 2);
  const relayed = [
    [main.id, first!.id, true, false],
    [first!.id, main.id, true, false],
    [main.id, first!.id, true, true],
    [main.id, first!.id, true, true],
    [bot.id, second!.id, true, true],
  ].map((row) => row.join());
  await settle(async () => mail.size >= relayed.length);
  await web(first!.threadRef);
  await settle(async () => !(await built.runs.inFlightForThread(first!.threadRef)).length);
  await web(main.threadRef);
  assert.deepEqual([...mail.values()].sort(), relayed.toSorted());
  await settle(async () => (await built.runs.pendingReturns()).length === 0);
  await built.featureFlags.setEnabled("bot-first", scope, false, "admin");
  followUp = true;
  await web(main.threadRef);
  await settle(async () => asked.length >= 4 && !(await built.runs.inFlightForThread(first!.threadRef)).length);
  await built.featureFlags.setEnabled("bot-first", scope, true, "admin");
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal((await built.runs.pendingReturns()).length, 0);
  assert.equal(mail.size, relayed.length + 1);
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
  const goal = createGoalRecord({ objective: "ship it" });
  await built.sessions.setGoal({ sessionId: main.id }, goal);
  assert.equal(await clear(main.id), 409);
  cancelGoal(goal, "done");
  await built.sessions.setGoal({ sessionId: main.id }, goal);
  assert.deepEqual([await clear(plain), await clear(main.id), await clear(main.id)], [404, 200, 200]);
  assert.deepEqual(await shown(), [false, true]);
  assert.deepEqual(await said("after"), [["after"], [true, true]]);
  await built.featureFlags.setEnabled("bot-first", scope, false, "admin");
  await web(main.threadRef);
  assert.deepEqual(turns.at(-1), { id: main.id, delegateWork: false });
});
