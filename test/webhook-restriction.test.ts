import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { findRoute, type ApiCtx } from "../src/api/routes/route.ts";
import { loopRoutes } from "../src/api/routes/loops.ts";
import { createControlService } from "../src/api/control-service.ts";
import { CAPABILITY_TTL_MS, type CapabilityClaims } from "../src/auth/capability-token.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";
import { createScheduler } from "../src/cron/scheduler.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createLoopFireService } from "../src/loops/loop-fire.ts";
import { personalScope, type PendingApprovalRecord, type TurnRequest, type TurnResult } from "../src/types.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { fakeFire, loopServices } from "./support/loop-services.ts";
import { fakeRes } from "./support/route-response.ts";
import { actor, conversation, recordContext, rig, scope, testSessionSyscalls } from "./support/session-syscalls.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testConfig } from "./support/test-config.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";

const own = { owner: "U1", createdBy: "U1", ownerScopeId: personalScope("U1") };
const webhookOrigin = { kind: "automation" as const, webhookOrigin: true as const };
const restricted = ({ origin }: Pick<TurnRequest, "origin">) =>
  origin?.kind === "automation" && origin.webhookOrigin === true;
const triggers = () => ({
  deliveries: createMemoryDeliveryStore(),
  idempotency: createIdempotencyStore(testMap()),
  identity: createIdentityService(testMap(), { externalMembers: testMap() }),
});

test("a webhook's manual fire stays restricted when shutdown re-drives it, and does not mark the member's cron", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const calls: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> =>
    calls.push(req) === 1
      ? { status: "queued", sessionId: "s1", runId: "r1" }
      : { status: "ok", reply: "finished", sessionId: "s1" };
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

test("a webhook can pause a member's cron unmarked, cannot leave it a note, and marks it by resuming it", async () => {
  const built = buildApp(testConfig());
  const control = createControlService(built.app, built.scheduler);
  const destination = { key: "k", type: "slack", target: "D1", audienceScopeId: own.ownerScopeId, label: "this DM" };
  const claims: CapabilityClaims = {
    actorId: "U1",
    scopeId: own.ownerScopeId,
    audienceScopeId: own.ownerScopeId,
    internalAudience: true,
    destination,
    destinations: [destination],
    defaultDestinationKey: "k",
    exp: Date.now() + CAPABILITY_TTL_MS,
  };
  const hook = { ...claims, origin: "webhook" as const };
  const made = await control.createCron(testTenant, { schedule: { everyMs: 3_600_000 }, action: "check" }, claims);
  assert.ok(made.ok);
  const note = await control.noteCron(made.cron.id, "from a webhook", hook);
  assert.equal(note.ok ? "" : note.code, "forbidden");
  const paused = await control.patchCron(made.cron.id, { enabled: false }, hook);
  assert.ok(paused.ok && !paused.cron.webhookOrigin);
  const resumed = await control.setCronEnabled(made.cron.id, true, hook);
  assert.ok(resumed.ok && resumed.cron.webhookOrigin);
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

const LOOP = {
  name: "Triage",
  playbook: "triage the issues",
  successCondition: "a fix is linked",
  shipActions: [{ action: "open_pr", gate: "hold" as const }],
};

test("a loop, item or fire that came from a webhook restricts only its own turns", async () => {
  const { store: loops, items, outputs, grants, crons } = loopServices();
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
    loops,
    items,
    outputs,
    grants,
    crons,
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

test("a webhook's loops, edits and fires carry its restriction; pausing does not", async () => {
  const fired: unknown[] = [];
  const loops = loopServices(
    fakeFire({
      fire: async (_id, _key, _cron, options) => {
        fired.push(options?.webhookOrigin);
        return { status: "ok" };
      },
    }),
  );
  const run = { runId: "run:U1", sessionId: "dm:U1", internalAudience: true, personAuthority: true };
  const call = async (origin: string | undefined, method: string, path: string, body?: unknown) => {
    const found = findRoute(loopRoutes, method, path)!;
    const { res, out } = fakeRes();
    const ctx = {
      req: { headers: {} },
      res,
      method,
      pathname: path,
      url: new URL(`http://x${path}`),
      body,
      tenant: testTenant,
      params: found.params,
      capability: { actorId: "U1", scopeId: own.ownerScopeId, ...run, origin, destinations: [] },
      app: {
        membershipControlsScope: async () => false,
        managesScope: async () => false,
        loopAdministration: async (_by: unknown, all: unknown[]) => all.map(() => true),
        samePerson: async (a: string, b: string) => a === b,
      },
      deps: {
        ...testCore(),
        loops,
        sessions: { getItems: async () => [] },
        approvals: testMap<PendingApprovalRecord>(),
        admin: { adminStatusOf: async () => ({ isAdmin: false }) },
      },
    } as unknown as ApiCtx;
    await found.route.handle(ctx);
    return (out.body as { loop?: { id: string } }).loop?.id ?? "";
  };
  const create = { ...LOOP, schedule: { everyMs: 3_600_000 } };
  const mine = await call(undefined, "POST", "/v1/loops", create);
  const made = await loops.store.get(await call("webhook", "POST", "/v1/loops", create));
  assert.notEqual(made?.id, mine);
  assert.deepEqual([made?.webhookOrigin, (await loops.crons.get(made!.cronId!))?.webhookOrigin], [true, true]);
  await call("webhook", "POST", `/v1/loops/${mine}/fire`);
  await call(undefined, "POST", `/v1/loops/${mine}/fire`);
  assert.deepEqual(fired, [true, undefined]);
  await call("webhook", "PATCH", `/v1/loops/${mine}`, { state: "paused" });
  assert.equal((await loops.store.get(mine))?.webhookOrigin, undefined);
  await call("webhook", "PATCH", `/v1/loops/${mine}`, { playbook: "do this instead" });
  assert.equal((await loops.store.get(mine))?.webhookOrigin, true);
});
