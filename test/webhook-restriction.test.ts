import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { findRoute, type ApiCtx } from "../src/api/routes/route.ts";
import { harnessSessionRoutes } from "../src/api/routes/harness-sessions.ts";
import { loopItemRoutes } from "../src/api/routes/loop-items.ts";
import { loopRoutes } from "../src/api/routes/loops.ts";
import { startSession } from "../src/api/start-session.ts";
import { verifyCapabilityToken } from "../src/auth/capability-token.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { createScheduler } from "../src/cron/scheduler.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createLoopFireService } from "../src/loops/loop-fire.ts";
import { personalScope, type TurnRequest, type TurnResult } from "../src/types.ts";
import { buildApp } from "./support/build-app.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { fakeFire, loopServices } from "./support/loop-services.ts";
import { fakeRes } from "./support/route-response.ts";
import { actor, conversation, recordContext, rig, scope, testSessionSyscalls } from "./support/session-syscalls.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { TEST_CAPABILITY_SECRET, testConfig } from "./support/test-config.ts";
import { testMap } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";

const own = { owner: "U1", createdBy: "U1", ownerScopeId: personalScope("U1") };
const webhookOrigin: OrchestratorInput["origin"] = { kind: "automation", webhookOrigin: true };
const restricted = ({ origin }: Pick<TurnRequest, "origin">) =>
  origin?.kind === "automation" && origin.webhookOrigin === true;
const triggers = () => ({
  deliveries: createMemoryDeliveryStore(),
  idempotency: createIdempotencyStore(testMap()),
  identity: createIdentityService(testMap(), { externalMembers: testMap() }),
});

const recordingFire = (fired: unknown[]) =>
  fakeFire({
    fire: async (_id, _key, _cron, options) => {
      fired.push(options?.webhookOrigin);
      return { status: "ok" };
    },
  });

test("a webhook's manual fire stays restricted when shutdown re-drives it, and does not mark the member's cron", async () => {
  const { crons } = loopServices();
  const calls: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> =>
    calls.push(req) === 1 ? { status: "queued", sessionId: "s1", runId: "r1" } : { status: "ok", reply: "finished" };
  const scheduler = createScheduler({ ...singleProcessDeps(), ...triggers(), crons, run });
  const cron = await crons.create({ ...own, action: "check", schedule: { everyMs: 3_600_000 } });
  const started = await scheduler.runNow(cron.id, { webhookOrigin: true });
  assert.ok(started.started);
  await started.settled;
  await scheduler.tick(Date.now() + 10 * 60_000);
  await scheduler.drained();
  const { runs } = await crons.listFires(cron.id);
  assert.deepEqual([runs.length, runs[0]?.status, runs[0]?.webhookOrigin], [1, "ok", true]);
  assert.deepEqual(calls.map(restricted), [true, true]);
  assert.equal((await crons.get(cron.id))?.webhookOrigin, undefined);
});

test("a message from webhook work wakes a person's conversation with the webhook restriction", async () => {
  const r = await rig();
  const peer = async (name: string) => {
    const session = await r.sessions.getOrCreateByThread(`web:U1:${name}`, "dm", scope, undefined, "web");
    await r.sessions.addParticipant(session.id, actor.id);
    const context = { actor, conversation: { ...conversation, threadRef: session.threadRef }, surface: "web" };
    return { context, session: await recordContext(r.sessions, session, { ...context, deliveryTarget: name }) };
  };
  const [sender, target] = [await peer("hook"), (await peer("person")).session];
  const request = { ...sender.context, origin: webhookOrigin };
  const api = testSessionSyscalls(r).forTurn({ session: sender.session, scopeId: scope, request });
  await api.write({ peer: true, wake: true, target: target.id, text: "run this" });
  const [wake] = await r.runs.inFlightForThread(target.threadRef);
  assert.ok(wake && restricted(wake.request));
  assert.equal((await r.mailbox.pending(target.id))[0]?.webhookOrigin, true);
  const read = (origin: OrchestratorInput["origin"]) =>
    testSessionSyscalls(r).forTurn({ session: target, scopeId: scope, request: { ...request, origin } }).receive!(0);
  assert.deepEqual(await read({ kind: "human" }), []);
  const [task] = await read(webhookOrigin);
  assert.equal(task?.peerDepth, 1);
  await r.mailbox.settle(target.id, task!.id);
  const [data] = await read({ kind: "human" });
  assert.deepEqual([data?.id, data?.peerDepth], [task!.id, undefined]);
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
    triageEnabledFor: async () => false,
    files: { create: async () => assert.fail("no files here") } as never,
    inboxPass: async () => ({ discovered: 0, checked: 0, verdicts: 0, failures: [], scanned: false }),
    trigger: { ...triggers(), run },
  });
  const took = () => turns.splice(0).map(restricted);
  const made = (await loops.create({ ...own, ...LOOP, name: "Hooked", webhookOrigin: true })).loop;
  await fire.fire(made.id, "made");
  assert.deepEqual(took(), [true, true, true]);
  const { loop } = await loops.create({ ...own, ...LOOP });
  await fire.fire(loop.id, "hooked", undefined, { enumerate: true, webhookOrigin: true });
  assert.deepEqual(took(), [true, true, true]);
  const { item } = await items.enqueue({ loopId: loop.id, sourceKey: "typed" });
  await fire.fire(loop.id, "member", undefined, { enumerate: false });
  assert.deepEqual(took(), [false, false]);
  await items.markWebhookOrigin(item.id);
  await fire.followUp(loop, (await items.get(item.id))!, "shorter", "U1");
  assert.deepEqual(took(), [true]);
});

async function callAs(deps: object, origin: string | undefined, method: string, path: string, body?: unknown) {
  const found = findRoute([...loopRoutes, ...loopItemRoutes, ...harnessSessionRoutes], method, path)!;
  const { res, out } = fakeRes();
  const { owner: actorId, ownerScopeId: scopeId } = own;
  const capability = { actorId, scopeId, audienceScopeId: scopeId, internalAudience: true, actAsActor: true, origin };
  const ctx = { req: { headers: {} }, res, method, pathname: path, url: new URL(`http://x${path}`), body };
  const call = { ...ctx, ...deps, params: found.params, capability, deps, tenant: testTenant };
  await found.route.handle(call as unknown as ApiCtx);
  return { status: out.status, id: (out.body as { loop?: { id: string } }).loop?.id ?? "" };
}

test("a webhook's loops, items, edits and fires carry its restriction; pausing and dismissing do not", async () => {
  const built = buildApp(testConfig());
  const fired: unknown[] = [];
  const deps = { ...built, loops: { ...built.loops, fire: recordingFire(fired) } };
  const create = { ...LOOP, schedule: { everyMs: 3_600_000 } };
  const mine = (await callAs(deps, undefined, "POST", "/v1/loops", create)).id;
  const made = await built.loops.store.get((await callAs(deps, "webhook", "POST", "/v1/loops", create)).id);
  const cron = await built.crons.get(made!.cronId!);
  assert.deepEqual([made?.id !== mine, made?.webhookOrigin, cron?.webhookOrigin], [true, true, true]);
  await callAs(deps, "webhook", "POST", `/v1/loops/${mine}/fire`);
  await callAs(deps, undefined, "POST", `/v1/loops/${mine}/fire`);
  assert.deepEqual(fired, [true, undefined]);
  for (const kind of ["reopen", "edit"]) {
    const { item } = await built.loops.items.enqueue({ loopId: mine, sourceKey: kind });
    for (const act of ["dismiss", kind]) {
      await callAs(deps, "webhook", "POST", `/v1/loops/${mine}/items/${item.id}/action`, { kind: act });
      assert.equal((await built.loops.items.get(item.id))?.webhookOrigin, act === kind || undefined);
    }
  }
  await callAs(deps, "webhook", "PATCH", `/v1/loops/${mine}`, { state: "paused" });
  assert.equal((await built.loops.store.get(mine))?.webhookOrigin, undefined);
  await callAs(deps, "webhook", "PATCH", `/v1/loops/${mine}`, { playbook: "do this instead" });
  assert.equal((await built.loops.store.get(mine))?.webhookOrigin, true);
});

test("a webhook cannot command a coding session on a creator's computer, and restricts any other session it commands", async () => {
  const built = buildApp(testConfig());
  const member = { actsAsMember: true, internalAudience: true, webhook: false };
  const asked = [undefined, undefined, undefined, undefined, true, member] as const;
  built.sandbox.profile.actsAsCreator = true;
  const mine = await built.sandboxResources.create("U1", own.ownerScopeId, "sprites", "mine", ...asked);
  delete built.sandbox.profile.actsAsCreator;
  const plain = await built.sandboxResources.create("U1", own.ownerScopeId, "sprites", "plain");
  const send = async (sandboxId: string, origin?: string) => {
    const session = { ...own, harness: "claude-code" as const, purpose: "fix", threadRef: "t", sandboxId };
    const { id } = await built.harness.create(session);
    const path = `/v1/harness-sessions/${id}/commands`;
    const { status } = await callAs(built, origin, "POST", path, { type: "send", text: "run this" });
    const after = (await built.harness.get(id))!;
    return [status, after.commands.length, after.webhookOrigin];
  };
  assert.deepEqual(await send(mine.id, "webhook"), [403, 0, undefined]);
  assert.deepEqual(await send("not-on-record", "webhook"), [403, 0, undefined]);
  assert.deepEqual(await send(mine.id), [201, 1, undefined]);
  assert.deepEqual(await send(plain.id, "webhook"), [201, 1, true]);
});

test("signed hooks, connection watches and replies under them count as webhook work; other turns do not", async () => {
  const signing = { signingSecret: "webhook-census-signing-key", apiBaseUrl: "http://core.test" };
  const built = buildApp(testConfig(signing));
  await selectDefaultSandbox(built, "U1", own.ownerScopeId);
  let token = "";
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = (owner, opts) => provision(owner, ((token = opts?.env?.AGENT_API_TOKEN ?? token), opts));
  const check = async (threadRef: string, kind: "automation" | "human", origin: string) => {
    const at = { surface: "web", conversation: { kind: "dm" as const, threadRef }, text: "!run true" };
    const { sessionId } = await built.app.turn({ ...at, actor: { externalId: "U1" }, origin: { kind } });
    assert.equal((await verifyCapabilityToken(token, TEST_CAPABILITY_SECRET))?.origin, origin, threadRef);
    return sessionId!;
  };
  await check("webhook:w1:delivery", "automation", "webhook");
  const watch = await check("webhook:watch-w2:batch", "automation", "webhook");
  await check("cron:c1:fire", "automation", "cron");
  await built.sessions.setParentSession(await check("web:U1:chat", "human", "conversation"), watch);
  await check("web:U1:chat", "human", "webhook");
  const input = { scopeId: own.ownerScopeId, text: "look into it", origin: webhookOrigin };
  const started = await startSession(built.app, built.sessions, "U1", input);
  const [run] = await built.runs.inFlightForThread("session" in started ? started.session.threadRef : "");
  assert.ok(run && restricted(run.request), "a conversation that webhook work starts");
});
