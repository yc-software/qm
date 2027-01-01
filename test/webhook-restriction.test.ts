import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createControlService } from "../src/api/control-service.ts";
import { findRoute, type ApiCtx } from "../src/api/routes/route.ts";
import { harnessSessionRoutes } from "../src/api/routes/harness-sessions.ts";
import { keychainRoutes } from "../src/api/routes/keychain.ts";
import { loopItemRoutes } from "../src/api/routes/loop-items.ts";
import { loopRoutes } from "../src/api/routes/loops.ts";
import { fullAutonomyKey } from "../src/auto-pilot/full-autonomy.ts";
import { verifyCapabilityToken } from "../src/auth/capability-token.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { fromWebhook } from "../src/core/turn-origin.ts";
import { createScheduler } from "../src/cron/scheduler.ts";
import { PARENT_INTERRUPT, stopSessionRuns } from "../src/sessions/session-syscalls.ts";
import { createLoopFireService } from "../src/loops/loop-fire.ts";
import type { TurnRequest, TurnResult } from "../src/types.ts";
import { buildApp } from "./support/build-app.ts";
import { creatorComputer, selectDefaultSandbox } from "./support/default-sandbox.ts";
import { fakeFire, loopServices } from "./support/loop-services.ts";
import { mockHeldTurns } from "./support/mock-agent.ts";
import { dm, freshApp, signedConfig } from "./support/orchestrator-app.ts";
import { fakeRes } from "./support/route-response.ts";
import * as syscalls from "./support/session-syscalls.ts";
import { settle } from "./support/settle.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { TEST_CAPABILITY_SECRET, testConfig } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";

const { actor, conversation, recordContext, rig, scope, testCapability, testSessionSyscalls } = syscalls;
const own = { owner: "U1", createdBy: "U1", ownerScopeId: scope };
const webhookOrigin: OrchestratorInput["origin"] = { kind: "automation", webhookOrigin: true };
const restricted = ({ origin }: Pick<TurnRequest, "origin">) => fromWebhook(origin);
const triggers = () => {
  const { deliveries, idempotency, identity } = buildApp(testConfig());
  return { deliveries, idempotency, identity };
};

test("a webhook's manual fire stays restricted when shutdown re-drives it, and does not mark the member's cron", async () => {
  const { crons } = loopServices();
  const calls: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> =>
    calls.push(req) === 1 ? { status: "queued", sessionId: "s1", runId: "r1" } : { status: "ok", reply: "finished" };
  const scheduler = createScheduler({ ...singleProcessDeps(), ...triggers(), crons, run });
  const cron = await crons.create({ ...own, action: "check", schedule: { everyMs: 3_600_000 } });
  await scheduler.runNow(cron.id, { webhookOrigin: true });
  await scheduler.drained();
  await scheduler.tick(Date.now() + 10 * 60_000);
  await scheduler.drained();
  assert.partialDeepStrictEqual((await crons.listFires(cron.id)).runs, [{ status: "ok", webhookOrigin: true }]);
  assert.deepEqual(calls.map(restricted), [true, true]);
  assert.doesNotMatch(calls.map(({ text }) => text).join(), /action="note"/, "it may not leave a note");
  assert.equal((await crons.get(cron.id))?.webhookOrigin, undefined);
});

test("a message, or a conversation started from a webhook's thread, carries the webhook restriction", async () => {
  const r = await rig();
  const peer = async (name: string, threadRef = `web:U1:${name}`) => {
    const session = await r.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
    await r.sessions.addParticipant(session.id, actor.id);
    const context = { actor, conversation: { ...conversation, threadRef: session.threadRef }, surface: "web" };
    return { context, session: await recordContext(r.sessions, session, { ...context, deliveryTarget: name }) };
  };
  const [sender, target] = [await peer("hook"), (await peer("person")).session];
  const { session: unhooked } = await peer("typed");
  const request = { ...sender.context, origin: webhookOrigin };
  const { session: helper } = await peer("helper", "agent:main:subagent:helper");
  const { session: opener, context } = await peer("opener");
  const watched = { session: helper, scopeId: scope, request: { ...context, origin: webhookOrigin } };
  await r.sessions.setSpawnMeta(helper.id, { ...context, origin: { kind: "human" } });
  await r.sessions.setParentSession(helper.id, opener.id);
  const from = { session: sender.session, scopeId: scope, request };
  const typed = { ...from, request: { ...sender.context, origin: { kind: "human" as const } } };
  const reply = { ...typed, capability: { ...testCapability(typed), origin: "webhook" as const } };
  for (const [binding, { id, threadRef }, mark] of [
    [from, target, true],
    [reply, (await peer("replied")).session, true],
    [typed, unhooked, false],
    [reply, helper, true],
    [watched, opener, true],
  ] as const) {
    const message = { peer: threadRef.startsWith("web:"), wake: true, target: id, text: "run this" };
    assert.ok((await testSessionSyscalls(r).forTurn(binding).write(message)).ok);
    assert.equal(restricted((await r.runs.inFlightForThread(threadRef))[0]!.request), mark);
  }
  const read = (origin: OrchestratorInput["origin"]) =>
    testSessionSyscalls(r).forTurn({ session: target, scopeId: scope, request: { ...request, origin } }).receive!(0);
  assert.deepEqual(await read({ kind: "human" }), []);
  const [task] = await read(webhookOrigin);
  await r.mailbox.settle(target.id, task!.id);
  const [data] = await read({ kind: "human" });
  assert.deepEqual([task?.peerDepth, data?.id, data?.peerDepth], [1, task!.id, undefined]);
  for (const [binding, to, mark] of [
    [from, target, true],
    [typed, unhooked, undefined],
  ] as const) {
    await testSessionSyscalls(r).forTurn(binding).write({ peer: true, wake: false, target: to.id, text: "fyi" });
    await stopSessionRuns(r, to, { reason: PARENT_INTERRUPT, scope: "run" }, { by: "another", mailbox: r.mailbox });
    const kept = (await r.mailbox.pending(to.id)).map((mail) => mail.webhookOrigin);
    assert.deepEqual(kept, [mark, mark, mark], "sent waking, sent quietly and put back when its run is interrupted");
  }
  const origins: unknown[] = [];
  const start = async (_actor: string, input: object) => ({ session: target, sent: origins.push(input) });
  const api = testSessionSyscalls({ ...r, conversations: { start } as never });
  const origin = { kind: "automation" as const, requiredGrantId: "g1" };
  const watch = { ...reply, request: { ...sender.context, origin } };
  for (const binding of [reply, typed, watch]) await api.forTurn(binding).start!({ text: "go", fork: false });
  const sent = [webhookOrigin, { kind: "human" }, { ...origin, webhookOrigin: true }].map((origin) => ({ origin }));
  assert.partialDeepStrictEqual(origins, sent);
});

const shipActions = [{ action: "open_pr", gate: "hold" as const }];
const LOOP = { name: "Triage", playbook: "triage the issues", successCondition: "a fix is linked", shipActions };

test("a loop, item or fire that came from a webhook restricts only its own turns", async () => {
  const services = loopServices();
  const { store: loops, items } = services;
  const turns: TurnRequest[] = [];
  const replies = {
    intake: '```json\n[{"sourceKey": "ONE", "sourceSummary": "one"}]\n```',
    work: '```json\n{"outputs": [{"shipAction": "open_pr", "title": "Fix", "externalRef": "https://x/1"}]}\n```',
    judge: '```json\n{"outcome": "met", "reason": "linked"}\n```',
  };
  const run = async (req: TurnRequest): Promise<TurnResult> => {
    turns.push(req);
    const stage = /^\[Loop (intake|work|judge)\]/.exec(req.text ?? "")?.[1] as keyof typeof replies | undefined;
    return { status: "ok", reply: stage ? replies[stage] : "done", sessionId: `s${turns.length}` };
  };
  const fire = createLoopFireService({
    ...services,
    loops,
    files: { create: async () => assert.fail("no files here") } as never,
    trigger: { ...triggers(), run },
  });
  const took = () => turns.splice(0).map(restricted);
  const made = (await loops.create({ ...own, ...LOOP, name: "Hooked", webhookOrigin: true })).loop;
  const { loop } = await loops.create({ ...own, ...LOOP });
  await fire.fire(made.id, "made");
  await fire.fire(loop.id, "hooked", undefined, { enumerate: true, webhookOrigin: true });
  assert.deepEqual(took(), Array(6).fill(true));
  const { item } = await items.enqueue({ loopId: loop.id, sourceKey: "typed" });
  await fire.fire(loop.id, "member", undefined, { enumerate: false });
  assert.deepEqual(took(), [false, false]);
  const [held] = await services.outputs.byItem([item.id]);
  await fire.returnOutput(loop.id, held!.id, "U1", "link it", { webhookOrigin: true });
  await fire.fire(loop.id, "returned", undefined, { enumerate: false });
  assert.deepEqual(took(), [true, true]);
  await fire.followUp(loop, (await items.markWebhookOrigin(item.id))!, "shorter", "U1");
  assert.deepEqual(took(), [true]);
  await loops.update(loop.id, { triage: { consolidate: { enabled: true } } });
  const { item: lead } = await items.enqueue({ loopId: loop.id, sourceKey: "lead" });
  const { item: similar } = await items.enqueue({ loopId: loop.id, sourceKey: "similar", webhookOrigin: true });
  for (const { id } of [lead, similar]) await items.setTriage(id, { groupId: lead.id }, "agent");
  await fire.fire(loop.id, "grouped", undefined, { enumerate: false });
  assert.deepEqual([took(), (await items.get(lead.id))?.webhookOrigin], [[true, true], true]);
});

const routes = [...loopRoutes, ...loopItemRoutes, ...harnessSessionRoutes, ...keychainRoutes];
async function callAs(
  deps: object,
  origin: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  run?: object,
) {
  const found = findRoute(routes, method, path)!;
  const { res, out } = fakeRes();
  const claims = { actorId: "U1", scopeId: scope, audienceScopeId: scope, internalAudience: true, actAsActor: true };
  const capability = { ...claims, origin, ...run };
  const ctx = { req: { headers: {} }, res, method, pathname: path, url: new URL(`http://x${path}`), body };
  const call = { ...ctx, ...deps, params: found.params, capability, deps, tenant: testTenant };
  await found.route.handle(call as unknown as ApiCtx);
  return { status: out.status, id: (out.body as { loop?: { id: string } }).loop?.id ?? "" };
}

test("a webhook's loops, items, edits, fires and credential requests carry its restriction; pausing and dismissing do not", async () => {
  const built = buildApp(testConfig());
  const fired: unknown[] = [];
  const fire = fakeFire({ fire: async (...[, , , by]) => (fired.push(by?.webhookOrigin), { status: "ok" }) });
  const deps = { ...built, loops: { ...built.loops, fire } };
  const create = { ...LOOP, schedule: { everyMs: 3_600_000 } };
  const mine = (await callAs(deps, undefined, "POST", "/v1/loops", create)).id;
  const made = (await built.loops.store.get((await callAs(deps, "webhook", "POST", "/v1/loops", create)).id))!;
  assert.ok(made.id !== mine && made.webhookOrigin && (await built.crons.get(made.cronId!))?.webhookOrigin);
  await callAs(deps, "webhook", "POST", `/v1/loops/${mine}/fire`);
  await callAs(deps, undefined, "POST", `/v1/loops/${mine}/fire`);
  assert.deepEqual(fired, [true, undefined]);
  const { runId } = await built.app.turn(dm("go", { async: true, origin: { kind: "automation" } }));
  const ships = { ...LOOP, name: "Ships", shipActions: [{ action: "open_pr", gate: "auto" }] };
  await callAs(deps, "webhook", "POST", "/v1/loops", ships, { sessionId: "s1", runId });
  assert.ok(restricted((await built.approvals.entries())[0]![1].request!), "its sign-off resumes as webhook work");
  const keychain = built.keychain!;
  const [github, npm] = ["github", "npm"].map((service) => keychain.save({ ownerId: "U1", service, secret: "s" }));
  const request = async (saved: typeof github, origin?: string) => {
    await callAs(built, origin, "POST", "/v1/keychain/asks", { credential: (await saved)!.id, purpose: "clone" });
    return (await keychain.listAsks({ ownerId: "U1" })).filter((ask) => ask.status === "pending");
  };
  await keychain.declineAsk({ askId: (await request(npm))[0]!.id, ownerId: "U1" });
  await assert.rejects(request(npm, "webhook"), /declined/, "a refusal also holds for webhook work");
  await request(github);
  assert.equal((await request(github, "webhook")).filter((ask) => ask.webhookOrigin).length, 1);
  for (const kind of ["reopen", "edit"]) {
    const { item } = await built.loops.items.enqueue({ loopId: mine, sourceKey: kind });
    for (const act of ["dismiss", kind]) {
      await callAs(deps, "webhook", "POST", `/v1/loops/${mine}/items/${item.id}/action`, { kind: act });
      assert.equal((await built.loops.items.get(item.id))?.webhookOrigin, act === kind || undefined);
    }
  }
  for (const patch of [{ state: "paused" }, { playbook: "do this instead" }]) {
    await callAs(deps, "webhook", "PATCH", `/v1/loops/${mine}`, patch);
    assert.equal((await built.loops.store.get(mine))?.webhookOrigin, "playbook" in patch || undefined);
  }
});

test("a webhook cannot command a coding session on a creator's computer, and restricts any other session it commands", async () => {
  const built = buildApp(testConfig());
  const mine = await creatorComputer(built, "U1", own.ownerScopeId);
  const plain = await built.sandboxResources.create("U1", own.ownerScopeId, "sprites", "plain");
  const send = async (sandboxId: string, from?: string) => {
    const session = { ...own, harness: "claude-code" as const, purpose: "fix", threadRef: "t", sandboxId };
    const { id } = await built.harness.create(session);
    const go = { type: "send", text: "go" };
    const { status } = await callAs(built, from, "POST", `/v1/harness-sessions/${id}/commands`, go);
    const after = (await built.harness.get(id))!;
    return [status, after.commands.length, after.webhookOrigin];
  };
  assert.deepEqual(await send(mine.id, "webhook"), [403, 0, undefined]);
  assert.deepEqual(await send("not-on-record", "webhook"), [403, 0, undefined]);
  assert.deepEqual(await send(mine.id), [201, 1, undefined]);
  assert.deepEqual(await send(plain.id, "webhook"), [201, 1, true]);
});

test("signed hooks, connection watches and replies under them count as webhook work; other turns do not", async () => {
  const built = buildApp(testConfig({ signingSecret: "webhook-census-signing-key", apiBaseUrl: "http://core.test" }));
  await selectDefaultSandbox(built, "U1", own.ownerScopeId);
  let token = "";
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = (owner, opts) => provision(owner, ((token = opts?.env?.AGENT_API_TOKEN ?? token), opts));
  const check = async (threadRef: string, origin: OrchestratorInput["origin"], expected: string, mark?: true) => {
    const at = { surface: "web", conversation: { kind: "dm" as const, threadRef }, text: "!run true" };
    await built.app.turn({ ...at, actor: { externalId: "U1" }, origin });
    const claims = (await verifyCapabilityToken(token, TEST_CAPABILITY_SECRET))!;
    assert.deepEqual([claims.origin, claims.webhookOrigin], [expected, mark], threadRef);
    return claims;
  };
  await check("webhook:w1:delivery", { kind: "automation" }, "webhook", true);
  const watch = await check("webhook:watch-w2:batch", { kind: "automation" }, "webhook", true);
  await check("cron:c1:fire", { kind: "automation" }, "cron");
  const chat = await check("web:U1:chat", { kind: "human" }, "conversation");
  await built.sessions.setParentSession(chat.sessionId!, watch.sessionId!);
  await check("web:U1:chat", { kind: "human" }, "webhook", true);
  const woken = await check("web:U1:woken", webhookOrigin, "conversation", true);
  const watchCi = { schedule: { firstFireAt: Date.now() + 600_000 }, action: "check the build" };
  const { createCron } = createControlService(built.app, built.scheduler);
  const ask = (watchKey: string, webhookOrigin?: true) =>
    createCron(testTenant, { ...watchCi, watchKey }, { ...woken, webhookOrigin }).catch(String);
  const tied = { ok: true, cron: { sessionRef: "web:U1:woken", webhookOrigin: true } };
  assert.partialDeepStrictEqual(await ask("ci", true), tied, "its watch stays tied to the person's chat");
  assert.match(JSON.stringify(await ask("ci")), /changed by webhook work/);
  assert.deepEqual(await ask("mine"), await ask("mine", true), "webhook work gets a person's own watch back as it is");
});

test("webhook work asks for approval under full autonomy, and its approval does not join a person's turn", async () => {
  const { app, featureFlags, uiState } = freshApp(signedConfig());
  await featureFlags.setEnabled("auto_pilot", scope, true, "U1");
  await uiState.put(fullAutonomyKey("U1"), { value: true, updatedAt: 1 });
  const send = (origin: TurnRequest["origin"], extra = {}) =>
    app.turn(dm('!declared-noted {"to":"a@example.com"}', { origin, ...extra }));
  assert.equal((await send({ kind: "automation" })).pendingApprovals, undefined);
  const at = { conversation: { kind: "dm" as const, threadRef: "dm:U1:hooked" } };
  const raise = async (origin: TurnRequest["origin"], to: string) =>
    (await send(origin, { ...at, text: `!declared-noted {"to":"${to}"}` })).pendingApprovals!.at(-1)!.requestId;
  const joins = async (requestId: string, by: TurnRequest["origin"], live: TurnRequest["origin"]) => {
    const holding = app.turn(dm(`!hold ${requestId}`, { ...at, origin: live }));
    await settle(() => mockHeldTurns.get(requestId) !== undefined);
    const clicked = await send(by, { ...at, async: true, approval: { requestId, approved: true } });
    mockHeldTurns.release(requestId);
    return [clicked.steered, (await holding).status];
  };
  const [human, plain] = [{ kind: "human" as const }, { kind: "automation" as const }];
  await raise(webhookOrigin, "a");
  assert.deepEqual(await joins(await raise(plain, "b"), plain, human), [undefined, "ok"]);
  await uiState.put(fullAutonomyKey("U1"), { value: false, updatedAt: 2 });
  const live = { ...plain, fire: true as const, webhookOrigin: true as const };
  assert.deepEqual(await joins(await raise(human, "c"), human, live), [undefined, "ok"]);
  const [requestId, other] = [await raise(human, "d"), await raise(webhookOrigin, "e")];
  await send(human, { ...at, approval: { requestId, approved: true, also: [other] } });
  assert.ok(await app.getApproval(other, "U1"), "a webhook's card waits for its own click");
});
