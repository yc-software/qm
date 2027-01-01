import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalCardId } from "../src/core/approval-id.ts";
import { loopRoutes, type LoopServiceDeps } from "../src/api/routes/loops.ts";
import { decideShip } from "../src/loops/ship-gate.ts";
import { findRoute } from "../src/api/routes/route.ts";
import type { ApiCtx, Route } from "../src/api/routes/route.ts";
import { scopeId, type PendingApprovalRecord, type TurnRequest } from "../src/types.ts";
import { createLoopFireService } from "../src/loops/loop-fire.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import type { Loop, ShipGrant } from "../src/loops/types.ts";
import type { ApiAction } from "../src/api/action-approval.ts";
import { testAdvisoryLock, testMap } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { approvedRequest, signOffs } from "./support/signed-off-action.ts";
import { fakeFire, loopServices } from "./support/loop-services.ts";
import { fakeRes } from "./support/route-response.ts";
import { testCore } from "./support/build-app.ts";

const signOff = signOffs({ getItems: async () => [] });
const approvals = testMap<PendingApprovalRecord>();

const runOf = (actor: string) => ({
  runId: `run:${actor}`,
  sessionId: `dm:${actor}`,
  internalAudience: true,
  personAuthority: true,
});

const runs = {
  get: async (id: string) => {
    const actor = { id: id.slice("run:".length) };
    return {
      id,
      status: "running",
      sessionId: `dm:${actor.id}`,
      request: {
        actor,
        conversation: { kind: "dm", threadRef: `dm:${actor.id}`, audience: [actor] },
        text: "work the loop",
        origin: { kind: "direct" },
      },
    };
  },
};

interface CallOptions {
  signed?: boolean;
  isAdmin?: boolean;
  managesScope?: boolean;
  botActor?: boolean;
  noAuthority?: boolean;
  personas?: Array<{ id: string; name: string }>;
  card?: PendingApprovalRecord;
}

async function call(
  deps: LoopServiceDeps,
  method: string,
  path: string,
  body?: unknown,
  actor = "josh",
  mode: "capability" | "source" | "browser" = "capability",
  {
    signed = true,
    isAdmin = false,
    managesScope = false,
    botActor = false,
    noAuthority = false,
    personas,
    card,
  }: CallOptions = {},
): Promise<{ status: number; body: unknown }> {
  const found = findRoute(loopRoutes as ReadonlyArray<Route<ApiCtx>>, method, path);
  assert.ok(found, `no route for ${method} ${path}`);
  const { res, out } = fakeRes();
  const url = new URL(`http://x${path}`);
  if (mode === "source") url.searchParams.set("principalId", actor);
  const run = runOf(actor);
  const ctx = {
    req: approvedRequest(undefined),
    res,
    method,
    url,
    body,
    tenant,
    actor: mode === "browser" ? { p: actor } : null,
    params: found.params,
    capability:
      mode === "capability"
        ? {
            actorId: actor,
            scopeId: scopeId("personal", actor),
            ...run,
            audienceScopeId: scopeId("personal", actor),
            ...(botActor ? { botActor: true, personAuthority: false } : {}),
            ...(noAuthority ? { personAuthority: false } : {}),
            destinations: [{ key: "alerts", label: "Alerts", type: "slack", target: "C-alerts" }],
          }
        : null,
    app: {
      isOrgAdmin: async () => isAdmin,
      membershipControlsScope: async () => false,
      managesScope: async () => managesScope,
      loopAdministration: async ({ actorId: actor }: { actorId: string }, loops: { owner: string }[]) =>
        loops.map((loop) => loop.owner === actor || managesScope),
      samePerson: async (a: string, b: string) => a === b,
      isRegisteredBot: async (id: string) => id === "release-bot",
      ...(personas ? { personas: { list: async () => ({ status: "ok", value: personas }) } } : {}),
    },
    deps: {
      ...testCore(),
      featureFlags: { enabled: async (flag: string) => flag === "inbox_loops" },
      loops: deps,
      runs,
      sessions: signOff.sessions,
      approvals,
      admin: { adminStatusOf: async () => ({ isAdmin }) },
    },
  } as unknown as ApiCtx;
  if (card) return replay(ctx, card);
  await found.route.handle(ctx);
  return signed && out.status === 202 ? replay(ctx, await issued(out)) : out;
}

async function replay(ctx: ApiCtx, card: PendingApprovalRecord) {
  const { actorId, sessionId, runId } = ctx.capability as { actorId: string; sessionId: string; runId: string };
  const id = signOff.approve({ actorId, sessionId, runId }, card.call!.input as unknown as ApiAction);
  const { res, out } = fakeRes();
  await findRoute(loopRoutes as ReadonlyArray<Route<ApiCtx>>, ctx.method, ctx.url.pathname)!.route.handle({
    ...ctx,
    req: approvedRequest(id),
    res,
  });
  return out;
}

async function issued(out: { body: unknown }) {
  const { card } = out.body as { card: string };
  return (await approvals.all()).find((record) => approvalCardId(record.approvalKey!) === card)!;
}

const unsigned = { signed: false } as const;

function cardRaised(out: { status: number; body: unknown }, message?: string) {
  assert.equal(out.status, 202, message);
  assert.equal((out.body as { error: string }).error, "approval_required", message);
}

const CREATE = {
  name: "Sentry triage",
  playbook: "triage the issues",
  successCondition: "a fix PR is linked",
  shipActions: [{ action: "open_pr", gate: "hold" }],
};

test("creating a loop with a schedule creates a bound child cron", async () => {
  const deps = loopServices();
  const out = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 3_600_000 } });
  assert.equal(out.status, 200);
  const loop = (out.body as { loop: { id: string; cronId?: string; owner: string } }).loop;
  assert.equal(loop.owner, "josh");
  assert.ok(loop.cronId);
  const cron = await deps.crons!.get(loop.cronId!);
  assert.equal(cron?.loopId, loop.id);
  assert.equal(cron?.title, "Loop: Sentry triage");
});

test("create parses and validates schedules before storing the loop", async () => {
  const deps = loopServices();
  const tooFast = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 1 } });
  assert.equal(tooFast.status, 400);
  assert.match((tooFast.body as { message: string }).message, /schedule\.everyMs/);
  const nonObject = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: "hourly" });
  assert.equal(nonObject.status, 400);
  assert.match((nonObject.body as { message: string }).message, /schedule/);
  const calendar = await call(deps, "POST", "/v1/loops", {
    ...CREATE,
    schedule: { cron: "0 * * * *", timezone: "UTC" },
  });
  assert.equal(calendar.status, 200);
  assert.ok((calendar.body as { loop: { cronId?: string } }).loop.cronId);
});

test("create and patch configure a validated escalation destination", async () => {
  const deps = loopServices();
  const invalid = await call(deps, "POST", "/v1/loops", { ...CREATE, destinationKey: "missing" });
  assert.equal(invalid.status, 400);
  const created = await call(deps, "POST", "/v1/loops", { ...CREATE, destinationKey: "alerts" });
  assert.equal(created.status, 200);
  const loop = (created.body as { loop: Loop }).loop;
  assert.equal(loop.destination?.target, "C-alerts");
  const cleared = await call(
    deps,
    "PATCH",
    `/v1/loops/${loop.id}`,
    { destinationKey: null },
    "josh",
    "capability",
    unsigned,
  );
  assert.equal((cleared.body as { loop: Loop }).loop.destination, undefined);
  assert.equal((cleared.body as { loop: Loop }).loop.policyVersion, loop.policyVersion);
  const restored = await call(
    deps,
    "PATCH",
    `/v1/loops/${loop.id}`,
    { destinationKey: "alerts" },
    "josh",
    "capability",
    unsigned,
  );
  assert.equal(restored.status, 200, "the owner's fire sets the destination without a card");
  assert.equal((restored.body as { loop: Loop }).loop.destination?.target, "C-alerts");
});

test("reposting a loop with a different schedule creates the requested cron", async () => {
  const deps = loopServices();
  const first = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 3_600_000 } });
  const original = (first.body as { loop: { id: string; cronId: string } }).loop;
  const second = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 7_200_000 } });
  const body = second.body as { loop: { cronId: string }; created: boolean };
  assert.equal(second.status, 200);
  assert.equal(body.created, true);
  assert.notEqual(body.loop.cronId, original.cronId);
  assert.equal((await deps.crons!.list()).length, 2);
});

test("reposting a loop with an invalid schedule leaves the existing loop intact", async () => {
  const deps = loopServices();
  const first = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 3_600_000 } });
  const original = (first.body as { loop: { id: string; cronId: string } }).loop;
  const second = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: -1 } });
  assert.equal(second.status, 400);
  assert.equal((await deps.store.get(original.id))?.cronId, original.cronId);
  assert.equal((await deps.crons!.list()).length, 1);
});

test("reposting an identical scheduled loop is deduplicated", async () => {
  const deps = loopServices();
  const body = { ...CREATE, schedule: { everyMs: 3_600_000 } };
  const first = await call(deps, "POST", "/v1/loops", body);
  const second = await call(deps, "POST", "/v1/loops", body);
  assert.equal((first.body as { created: boolean }).created, true);
  assert.equal((second.body as { created: boolean }).created, false);
  assert.equal((await deps.crons!.list()).length, 1);
});

test("create validates the essentials", async () => {
  const deps = loopServices();
  assert.equal((await call(deps, "POST", "/v1/loops", { playbook: "p", successCondition: "c" })).status, 400);
  assert.equal(
    (await call(deps, "POST", "/v1/loops", { ...CREATE, shipActions: [{ action: "x", gate: "yolo" }] })).status,
    400,
  );
  assert.equal((await call(deps, "POST", "/v1/loops", { ...CREATE, caps: { maxItemsPerFire: -1 } })).status, 400);
});

test("create and patch reject invalid operational numbers and accept their boundaries", async () => {
  const invalid = [
    ["caps", "maxItemsPerFire", 1.5],
    ["caps", "maxConcurrentItems", 0],
    ["caps", "maxOpenOutputs", 0],
    ["caps", "maxItemAttempts", Number.POSITIVE_INFINITY],
    ["governor", "maxConsecutiveFailedFires", 0],
    ["governor", "returnRateMinDecisions", 1.5],
    ["governor", "maxQueueDepth", Number.NaN],
    ["governor", "maxQueueAgeMs", 0],
    ["governor", "staleFireMs", 1.5],
    ["governor", "maxReturnRate", 1.01],
    ["governor", "maxReturnRate", 0],
  ] as const;
  for (const [section, field, value] of invalid) {
    const deps = loopServices();
    const result = await call(deps, "POST", "/v1/loops", { ...CREATE, [section]: { [field]: value } });
    assert.equal(result.status, 400, `${section}.${field} accepted ${value}`);
    assert.match((result.body as { message: string }).message, new RegExp(field));
  }

  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", {
    ...CREATE,
    caps: { maxItemsPerFire: 1, maxConcurrentItems: 1, maxOpenOutputs: 1, maxItemAttempts: 1 },
    governor: {
      maxConsecutiveFailedFires: 1,
      returnRateMinDecisions: 1,
      maxQueueDepth: 1,
      maxQueueAgeMs: 1,
      staleFireMs: 1,
      maxReturnRate: 1,
    },
  });
  assert.equal(created.status, 200);
  const id = (created.body as { loop: { id: string } }).loop.id;
  assert.equal((created.body as { loop: Loop }).loop.caps?.maxConcurrentItems, 1);
  const patchedCap = await call(deps, "PATCH", `/v1/loops/${id}`, {
    caps: { maxItemsPerFire: 1, maxConcurrentItems: 2 },
  });
  assert.equal(patchedCap.status, 200);
  assert.equal((patchedCap.body as { loop: Loop }).loop.caps?.maxConcurrentItems, 2);
  const patched = await call(deps, "PATCH", `/v1/loops/${id}`, {
    caps: { maxItemsPerFire: 1 },
    governor: { maxReturnRate: Number.NEGATIVE_INFINITY },
  });
  assert.equal(patched.status, 400);
  assert.match((patched.body as { message: string }).message, /maxReturnRate/);
});

test("introducing an auto ship gate raises an approval card and applies once approved", async () => {
  const deps = loopServices();
  const autoCreate = { ...CREATE, shipActions: [{ action: "open_pr", gate: "auto" }] };
  cardRaised(await call(deps, "POST", "/v1/loops", autoCreate, "josh", "capability", unsigned));
  const fromSource = await call(deps, "POST", "/v1/loops", autoCreate, "josh", "source");
  assert.equal(fromSource.status, 403);
  assert.equal((fromSource.body as { error: string }).error, "approval_unavailable");
  assert.deepEqual(await deps.store.list(), []);
  const approvedCreate = await call(deps, "POST", "/v1/loops", autoCreate);
  assert.equal(approvedCreate.status, 200);
  assert.equal((approvedCreate.body as { loop: Loop }).loop.shipActions[0]?.gate, "auto");

  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: { id: string } }).loop.id;
  const toAuto = { shipActions: [{ action: "open_pr", gate: "auto" }] };
  cardRaised(await call(deps, "PATCH", `/v1/loops/${id}`, toAuto, "josh", "capability", unsigned));
  assert.equal((await deps.store.get(id))?.shipActions[0]?.gate, "hold");
  assert.equal((await call(deps, "PATCH", `/v1/loops/${id}`, toAuto)).status, 200);
  assert.equal((await deps.store.get(id))?.shipActions[0]?.gate, "auto");
  assert.equal((await call(deps, "PATCH", `/v1/loops/${id}`, toAuto, "josh", "capability", unsigned)).status, 200);
  assert.equal(
    (
      await call(
        deps,
        "PATCH",
        `/v1/loops/${id}`,
        { shipActions: [{ action: "open_pr", gate: "hold" }] },
        "josh",
        "capability",
        unsigned,
      )
    ).status,
    200,
  );
});

test("create and patch accept the stale-fire governor threshold", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", { ...CREATE, governor: { staleFireMs: 60_000 } });
  assert.equal(created.status, 200);
  const loop = (created.body as { loop: { id: string; governor: { staleFireMs: number } } }).loop;
  assert.equal(loop.governor.staleFireMs, 60_000);
  const patched = await call(deps, "PATCH", `/v1/loops/${loop.id}`, { governor: { staleFireMs: 120_000 } });
  assert.equal((patched.body as { loop: { governor: { staleFireMs: number } } }).loop.governor.staleFireMs, 120_000);
});

test("only the owner may read, patch, or delete a personal loop", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: { id: string } }).loop.id;
  assert.equal((await call(deps, "GET", `/v1/loops/${id}`)).status, 200);
  assert.equal((await call(deps, "GET", `/v1/loops/${id}`, undefined, "mallory")).status, 403);
  assert.equal((await call(deps, "PATCH", `/v1/loops/${id}`, { name: "stolen" }, "mallory")).status, 403);
  assert.equal((await call(deps, "DELETE", `/v1/loops/${id}`, undefined, "mallory")).status, 403);
  const list = await call(deps, "GET", "/v1/loops", undefined, "mallory");
  assert.deepEqual((list.body as { loops: unknown[] }).loops, []);
});

test("a loop made for a persona belongs to it, for people who can write to the persona", async () => {
  const deps = loopServices();
  const ada = { personas: [{ id: "P1", name: "Ada" }] };
  const body = { ...CREATE, persona: "Ada", schedule: { everyMs: 3_600_000 } };
  assert.equal((await call(deps, "POST", "/v1/loops", body, "josh", "capability", ada)).status, 403);
  const out = await call(deps, "POST", "/v1/loops", body, "josh", "capability", { ...ada, managesScope: true });
  const loop = (out.body as { loop: Loop }).loop;
  assert.deepEqual([loop.ownerScopeId, loop.owner], ["persona:P1", "josh"]);
  assert.equal((await deps.crons.get(loop.cronId!))?.ownerScopeId, "persona:P1");
  const writer = await call(deps, "GET", `/v1/loops/${loop.id}`, undefined, "mallory", "capability", {
    ...ada,
    isAdmin: false,
    managesScope: true,
  });
  assert.equal(writer.status, 403);
});

test("pausing a loop pauses its child cron; re-enabling resumes it", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 3_600_000 } });
  const loop = (created.body as { loop: { id: string; cronId: string } }).loop;
  await call(deps, "PATCH", `/v1/loops/${loop.id}`, { state: "paused" });
  assert.equal((await deps.crons!.get(loop.cronId))?.enabled, false);
  await call(deps, "PATCH", `/v1/loops/${loop.id}`, { state: "enabled" });
  assert.equal((await deps.crons!.get(loop.cronId))?.enabled, true);
  const setEnabled = async () => Promise.reject(new Error("schedule down"));
  const broken = { ...deps, crons: { ...deps.crons, setEnabled } } as LoopServiceDeps;
  for (const state of ["paused", "enabled"]) {
    assert.equal((await call(broken, "PATCH", `/v1/loops/${loop.id}`, { state })).status, 502);
    assert.equal((await deps.store.get(loop.id))?.state, "paused", "a stop holds and an enable does not apply");
  }
});

test("a stop applies during a fire but cannot overwrite a quarantine it raced", async () => {
  const deps = { ...loopServices(), lock: testAdvisoryLock() };
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const { id } = (created.body as { loop: Loop }).loop;
  const pause = (services: LoopServiceDeps) =>
    call(services, "PATCH", `/v1/loops/${id}`, { state: "paused" }, "ada", "source", { isAdmin: true });
  await deps.lock.withLock(`loop-lifecycle:${id}`, async () => assert.equal((await pause(deps)).status, 200));
  await call(deps, "PATCH", `/v1/loops/${id}`, { state: "enabled" });
  const get = async (loopId: string) => {
    const read = await deps.store.get(loopId);
    await deps.store.setState(loopId, "quarantined");
    return read;
  };
  assert.equal((await pause({ ...deps, store: { ...deps.store, get } })).status, 409);
  assert.equal((await deps.store.get(id))?.state, "quarantined");
});

test("clearing quarantine raises an approval card and the approved clearance is audited", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: Loop }).loop.id;
  await call(deps, "PATCH", `/v1/loops/${id}`, { state: "quarantined" }, "josh", "capability", unsigned);
  cardRaised(await call(deps, "PATCH", `/v1/loops/${id}`, { state: "enabled" }, "josh", "capability", unsigned));
  for (const [state, status] of Object.entries({ paused: 409, archived: 200 })) {
    const stopped = await call(deps, "PATCH", `/v1/loops/${id}`, { state }, "ada", "source", { isAdmin: true });
    assert.equal(stopped.status, status);
  }
  cardRaised(await call(deps, "PATCH", `/v1/loops/${id}`, { state: "enabled" }, "josh", "capability", unsigned));
  assert.equal((await deps.store.get(id))?.state, "archived");
  const cleared = await call(deps, "PATCH", `/v1/loops/${id}`, { state: "enabled" });
  const loop = (cleared.body as { loop: Loop }).loop;
  assert.equal(loop.quarantineClearedBy, "josh");
  assert.equal(typeof loop.quarantineClearedAt, "number");

  await call(deps, "PATCH", `/v1/loops/${id}`, { state: "archived" });
  const reopened = await call(deps, "PATCH", `/v1/loops/${id}`, { state: "enabled" });
  assert.equal((reopened.body as { loop: Loop }).loop.quarantineClearedAt, loop.quarantineClearedAt);

  await call(deps, "PATCH", `/v1/loops/${id}`, { state: "paused" });
  const resumed = await call(deps, "PATCH", `/v1/loops/${id}`, { state: "enabled" }, "josh", "capability", unsigned);
  assert.equal(resumed.status, 200);
});

test("a playbook edit through PATCH versions the playbook", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: { id: string } }).loop.id;
  const patched = await call(deps, "PATCH", `/v1/loops/${id}`, { playbook: "triage harder", note: "tighten" });
  const loop = (patched.body as { loop: { playbookVersion: number; playbook: string } }).loop;
  assert.equal(loop.playbookVersion, 2);
  assert.equal(loop.playbook, "triage harder");
});

test("without the loop_triage flag, triage can be turned off but not on", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: { id: string } }).loop.id;
  const on = await call(deps, "PATCH", `/v1/loops/${id}`, { triage: { prioritize: { enabled: true } } });
  assert.equal(on.status, 403);
  const off = await call(deps, "PATCH", `/v1/loops/${id}`, { triage: { consolidate: { enabled: false } } });
  assert.equal(off.status, 200);
  const read = await call(deps, "GET", `/v1/loops/${id}`);
  assert.equal((read.body as { triageAvailable: boolean }).triageAvailable, false);
});

test("deleting a loop deletes its child cron and grants", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 3_600_000 } });
  const loop = (created.body as { loop: { id: string; cronId: string } }).loop;
  await call(deps, "POST", `/v1/loops/${loop.id}/grants`, { shipAction: "open_pr" });
  assert.equal((await call(deps, "DELETE", `/v1/loops/${loop.id}`)).status, 200);
  assert.equal(await deps.crons!.get(loop.cronId), null);
  assert.equal(await deps.store.get(loop.id), null);
  assert.deepEqual(await deps.grants.byLoop(loop.id), []);
});

test("graduating a ship action refuses one the loop never declared", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: { id: string } }).loop.id;
  assert.equal((await call(deps, "POST", `/v1/loops/${id}/grants`, { shipAction: "send_email" })).status, 400);
  const ok = await call(deps, "POST", `/v1/loops/${id}/grants`, { shipAction: "open_pr", label: "lint" });
  assert.equal(ok.status, 200);
  const grants = await deps.grants.byLoop(id);
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.label, "lint");
});

test("a Slack bot's turn raises approval cards at its loop's ship gates", async () => {
  const deps = loopServices();
  const bot = (method: string, path: string, body?: unknown) =>
    call(deps, method, path, body, "release-bot", "capability", { signed: false, botActor: true });
  for (const actor of ["system:ambient:acme", "josh"]) {
    const inherited = await call(deps, "POST", "/v1/loops", CREATE, actor, "capability", {
      ...unsigned,
      botActor: true,
    });
    assert.equal(inherited.status, 403);
  }
  const autoGate = await bot("POST", "/v1/loops", { ...CREATE, shipActions: [{ action: "open_pr", gate: "auto" }] });
  const created = await bot("POST", "/v1/loops", CREATE);
  assert.equal(created.status, 200);
  const id = (created.body as { loop: { id: string } }).loop.id;
  assert.equal((await bot("PATCH", `/v1/loops/${id}`, { playbook: "Review release notes." })).status, 200);
  assert.equal((await bot("POST", `/v1/loops/${id}/fire`)).status, 200);
  const grant = await bot("POST", `/v1/loops/${id}/grants`, { shipAction: "open_pr" });
  const autopilot = await bot("POST", `/v1/loops/${id}/autopilot`, { enabled: true });
  const decision = await bot("POST", `/v1/loops/${id}/outputs/o1/decide`, { decision: "ship" });
  for (const out of [autoGate, grant, autopilot, decision]) cardRaised(out);
  assert.deepEqual(await deps.grants.byLoop(id), []);
  const admin = async (method: string, path: string, body: unknown) =>
    (await call(deps, method, `/v1/loops/${id}${path}`, body, "alice", "browser", { isAdmin: true })).status;
  await deps.store.setState(id, "quarantined");
  assert.equal(await admin("PATCH", "", { state: "enabled", playbook: "Mine." }), 403);
  assert.equal(await admin("POST", "/fire", {}), 403);
  assert.equal(await admin("PATCH", "", { state: "enabled" }), 200);
  assert.equal((await deps.store.get(id))?.quarantineClearedBy, "alice");
  assert.equal(await admin("POST", "/grants", { shipAction: "open_pr" }), 200);
  assert.equal(await admin("POST", "/outputs/o1/decide", { decision: "ship" }), 404);
  const agent = (method: string, path: string, body?: unknown) =>
    call(deps, method, `/v1/loops/${id}${path}`, body, "alice", "capability", { isAdmin: true, signed: false });
  assert.equal((await agent("GET", "")).status, 200);
  cardRaised(await agent("POST", "/outputs/o1/decide", { decision: "ship" }));
  const { get } = deps.store;
  deps.store.get = async (key) => ({ ...(await get(key))!, owner: "josh" });
  for (const path of ["/grants", "/outputs/o1/decide", "/autopilot"]) assert.equal(await admin("POST", path, {}), 403);
  assert.equal((await agent("GET", "")).status, 403, "a person's loop stays in their own conversation");
});

test("decisions and grants raise approval cards", async () => {
  const deps = loopServices();
  const shipped: string[] = [];
  deps.fire = fakeFire({
    shipOutput: async (_loopId, outputId) => {
      shipped.push(outputId);
      return null;
    },
  });
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: { id: string } }).loop.id;
  cardRaised(
    await call(deps, "POST", `/v1/loops/${id}/grants`, { shipAction: "open_pr" }, "josh", "capability", unsigned),
  );
  cardRaised(
    await call(deps, "POST", `/v1/loops/${id}/outputs/o1/decide`, { decision: "ship" }, "josh", "capability", unsigned),
  );
  assert.deepEqual(await deps.grants.byLoop(id), []);
  const path = `/v1/loops/${id}/outputs/o1/decide`;
  cardRaised(
    await call(deps, "POST", path, { decision: "ship" }, "josh", "capability", { ...unsigned, noAuthority: true }),
  );
  assert.deepEqual(shipped, []);
  assert.equal((await call(deps, "POST", `/v1/loops/${id}/grants`, { shipAction: "open_pr" })).status, 200);
  assert.equal((await deps.grants.byLoop(id)).length, 1);
  await call(deps, "POST", `/v1/loops/${id}/outputs/o1/decide`, { decision: "ship" });
  assert.deepEqual(shipped, ["o1"]);
});

test("ship grants become stale after policy edits and can be revoked by their owner", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loop = (created.body as { loop: { id: string; policyVersion: number } }).loop;
  const granted = await call(deps, "POST", `/v1/loops/${loop.id}/grants`, { shipAction: "open_pr" });
  const grant = (granted.body as { grant: { id: string; policyVersion: number } }).grant;
  assert.equal(grant.policyVersion, loop.policyVersion);

  const shipPatched = await call(deps, "PATCH", `/v1/loops/${loop.id}`, {
    shipActions: [
      { action: "open_pr", gate: "hold" },
      { action: "send_email", gate: "hold" },
    ],
  });
  const afterShip = (shipPatched.body as { loop: Loop }).loop;
  assert.equal(afterShip.policyVersion, loop.policyVersion + 1);
  const staleGrant = (await deps.grants.get(grant.id))!;
  assert.equal(decideShip(afterShip, { shipAction: "open_pr" }, [staleGrant]).outcome, "hold");
  const playbookPatched = await call(deps, "PATCH", `/v1/loops/${loop.id}`, { playbook: "triage safely" });
  const afterPlaybook = (playbookPatched.body as { loop: Loop }).loop;
  assert.equal(afterPlaybook.policyVersion, afterShip.policyVersion + 1);
  assert.equal(decideShip(afterPlaybook, { shipAction: "open_pr" }, [staleGrant]).outcome, "hold");

  const currentGrant = (await call(deps, "POST", `/v1/loops/${loop.id}/grants`, { shipAction: "open_pr" })).body as {
    grant: ShipGrant;
  };

  const revoked = await call(
    deps,
    "DELETE",
    `/v1/loops/${loop.id}/grants/${currentGrant.grant.id}`,
    undefined,
    "josh",
    "capability",
    unsigned,
  );
  assert.equal(revoked.status, 200);
  const revokedGrant = (await deps.grants.get(currentGrant.grant.id))!;
  assert.equal(revokedGrant.revokedBy, "josh");
  assert.equal(decideShip(afterPlaybook, { shipAction: "open_pr" }, [revokedGrant]).outcome, "hold");

  const regranted = (await call(deps, "POST", `/v1/loops/${loop.id}/grants`, { shipAction: "open_pr" })).body as {
    grant: ShipGrant;
  };
  assert.equal(regranted.grant.revokedAt, undefined);
  assert.equal(regranted.grant.revocationHistory?.length, 1);
  assert.equal(decideShip(afterPlaybook, { shipAction: "open_pr" }, [regranted.grant]).outcome, "auto");
});

test("turning on autopilot raises an approval card, then enables every gate and grant", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", {
    ...CREATE,
    shipActions: [
      { action: "open_pr", gate: "hold" },
      { action: "send_email", gate: "hold" },
    ],
  });
  const loop = (created.body as { loop: Loop }).loop;
  cardRaised(
    await call(deps, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: true }, "josh", "capability", unsigned),
  );
  cardRaised(
    await call(deps, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: true }, "josh", "capability", {
      ...unsigned,
      noAuthority: true,
    }),
  );
  assert.ok((await deps.store.get(loop.id))?.shipActions.every((policy) => policy.gate === "hold"));

  const enabled = await call(deps, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: true });
  assert.equal(enabled.status, 200);
  const enabledBody = enabled.body as { loop: Loop; grants: ShipGrant[] };
  assert.ok(enabledBody.loop.shipActions.every((policy) => policy.gate === "auto"));
  assert.equal(enabledBody.loop.policyVersion, loop.policyVersion + 1);
  assert.deepEqual(enabledBody.grants.map((grant) => grant.shipAction).sort(), ["open_pr", "send_email"]);
  assert.ok(enabledBody.grants.every((grant) => grant.revokedAt === undefined));

  const enabledAgain = await call(deps, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: true });
  const repeated = enabledAgain.body as { loop: Loop; grants: ShipGrant[] };
  assert.equal(repeated.loop.policyVersion, enabledBody.loop.policyVersion);
  assert.deepEqual(repeated.grants, enabledBody.grants);
});

test("an agent can disable autopilot and revoke every active grant", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loop = (created.body as { loop: Loop }).loop;
  await call(deps, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: true });

  const disable = (options: CallOptions) =>
    call(deps, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: false }, "josh", "capability", options);
  cardRaised(await disable({ ...unsigned, noAuthority: true }));
  assert.ok((await deps.grants.byLoop(loop.id)).every((grant) => grant.revokedAt === undefined));
  const disabled = await disable(unsigned);
  assert.equal(disabled.status, 200);
  const body = disabled.body as { loop: Loop; grants: ShipGrant[] };
  assert.ok(body.loop.shipActions.every((policy) => policy.gate === "hold"));
  assert.ok(body.grants.every((grant) => grant.revokedBy === "josh" && grant.revokedAt !== undefined));

  const stranger = await call(
    deps,
    "POST",
    `/v1/loops/${loop.id}/autopilot`,
    { enabled: false },
    "mallory",
    "capability",
    unsigned,
  );
  assert.equal(stranger.status, 403);
});

test("autopilot cannot be enabled on a quarantined loop", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loop = (created.body as { loop: Loop }).loop;
  await deps.store.setState(loop.id, "quarantined");
  const denied = await call(deps, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: true });
  assert.equal(denied.status, 409);
  assert.match((denied.body as { message: string }).message, /quarantined/);
});

test("deciding an output ships or returns through the fire service", async () => {
  const deps = loopServices();
  const decisions: string[] = [];
  const decided = (loopId: string, id: string, state: "shipped" | "returned") => ({
    id,
    loopId,
    itemId: "i1",
    attemptId: "a1",
    shipAction: "open_pr",
    title: "t",
    state,
    capturedBy: "agent" as const,
    createdAt: 0,
    updatedAt: 0,
  });
  deps.fire = fakeFire({
    shipOutput: async (loopId, outputId, actorId) => {
      decisions.push(`ship:${outputId}:${actorId}`);
      return decided(loopId, outputId, "shipped");
    },
    returnOutput: async (loopId, outputId, actorId, note) => {
      decisions.push(`return:${outputId}:${actorId}:${note}`);
      return decided(loopId, outputId, "returned");
    },
  });
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const id = (created.body as { loop: { id: string } }).loop.id;
  assert.equal((await call(deps, "POST", `/v1/loops/${id}/outputs/o1/decide`, { decision: "ship" })).status, 200);
  assert.equal((await call(deps, "POST", `/v1/loops/${id}/outputs/o1/decide`, { decision: "return" })).status, 400);
  assert.equal(
    (await call(deps, "POST", `/v1/loops/${id}/outputs/o1/decide`, { decision: "return", note: "not yet" })).status,
    200,
  );
  assert.deepEqual(decisions, ["ship:o1:josh", "return:o1:josh:not yet"]);
});

test("deciding an output reports an active item decision lease", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loopId = (created.body as { loop: { id: string } }).loop.id;
  const { item } = await deps.items.enqueue({ loopId, sourceKey: "leased" });
  const output = await deps.outputs.capture({
    loopId,
    itemId: item.id,
    attemptId: "a1",
    shipAction: "open_pr",
    title: "leased",
    capturedBy: "ledger",
  });
  assert.ok(await deps.items.acquireDecision(item.id));
  const result = await call(deps, "POST", `/v1/loops/${loopId}/outputs/${output.id}/decide`, {
    decision: "ship",
  });
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, { error: "decision_in_progress" });
});

test("the portal's source-authed path acts as the signed principalId", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE, "josh", "source");
  assert.equal(created.status, 200);
  const id = (created.body as { loop: { id: string; owner: string } }).loop.id;
  assert.equal((created.body as { loop: { owner: string } }).loop.owner, "josh");
  assert.equal((await call(deps, "GET", `/v1/loops/${id}`, undefined, "josh", "source")).status, 200);
  assert.equal((await call(deps, "GET", `/v1/loops/${id}`, undefined, "mallory", "source")).status, 403);
  const bare = await call(deps, "GET", "/v1/loops", undefined, "", "capability");
  assert.deepEqual(bare, { status: 200, body: { loops: [] } });
});

test("a turn without person authority needs sign-off before creating, retargeting or editing a loop", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loop = (created.body as { loop: Loop }).loop;
  const withoutAuthority = { signed: false, noAuthority: true } as const;
  cardRaised(
    await call(deps, "POST", "/v1/loops", { ...CREATE, name: "new loop" }, "josh", "capability", withoutAuthority),
  );
  cardRaised(
    await call(
      deps,
      "PATCH",
      `/v1/loops/${loop.id}`,
      { destinationKey: "alerts" },
      "josh",
      "capability",
      withoutAuthority,
    ),
  );
  cardRaised(
    await call(
      deps,
      "PATCH",
      `/v1/loops/${loop.id}`,
      { triage: { consolidate: { enabled: false } } },
      "josh",
      "capability",
      withoutAuthority,
    ),
  );
  cardRaised(
    await call(
      deps,
      "POST",
      "/v1/loops",
      { ...CREATE, name: "retargeted", destinationKey: "alerts" },
      "josh",
      "capability",
      withoutAuthority,
    ),
  );
  assert.equal((await deps.store.get(loop.id))?.destination, undefined);
  const approved = await call(
    deps,
    "PATCH",
    `/v1/loops/${loop.id}`,
    { destinationKey: "alerts" },
    "josh",
    "capability",
    {
      noAuthority: true,
    },
  );
  assert.equal(approved.status, 200);
  assert.equal((approved.body as { loop: Loop }).loop.destination?.target, "C-alerts");
});

test("a bare principalId caller cannot change a loop's triage or revoke its grants", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE, "josh", "source");
  const loop = (created.body as { loop: Loop }).loop;
  const triage = await call(
    deps,
    "PATCH",
    `/v1/loops/${loop.id}`,
    { triage: { consolidate: { enabled: false } } },
    "josh",
    "source",
  );
  assert.equal(triage.status, 403);
  assert.equal((triage.body as { error: string }).error, "approval_unavailable");
  const revoke = await call(deps, "DELETE", `/v1/loops/${loop.id}/grants/g1`, undefined, "josh", "source");
  assert.equal(revoke.status, 403);
  assert.equal((revoke.body as { error: string }).error, "approval_unavailable");
});

test("a source call without a principal is refused", async () => {
  const deps = loopServices();
  const found = findRoute(loopRoutes as ReadonlyArray<Route<ApiCtx>>, "GET", "/v1/loops");
  const { res, out } = fakeRes();
  await found!.route.handle({
    res,
    url: new URL("http://x/v1/loops"),
    body: undefined,
    params: {},
    capability: null,
    app: {},
    deps: { ...testCore(), loops: deps },
  } as unknown as ApiCtx);
  assert.equal(out.status, 403);
});

test("a grant failure while enabling autopilot leaves every gate holding", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loop = (created.body as { loop: Loop }).loop;
  const broken: LoopServiceDeps = {
    ...deps,
    grants: {
      ...deps.grants,
      put: async () => {
        throw new Error("grant store down");
      },
    },
  };
  await assert.rejects(call(broken, "POST", `/v1/loops/${loop.id}/autopilot`, { enabled: true }), /grant store down/);
  const after = await deps.store.get(loop.id);
  assert.ok(after, "loop survives the failed enable");
  assert.ok(
    after.shipActions.every((policy) => policy.gate === "hold"),
    "gates stay held when granting fails",
  );
  assert.equal(after.policyVersion, loop.policyVersion);
  assert.equal(decideShip(after, { shipAction: "open_pr" }, await deps.grants.byLoop(loop.id)).outcome, "hold");
});

test("re-enabling an archived loop raises an approval card and applies once approved", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loop = (created.body as { loop: Loop }).loop;
  const archived = await call(deps, "PATCH", `/v1/loops/${loop.id}`, { state: "archived" });
  assert.equal(archived.status, 200);
  assert.equal((await call(deps, "PATCH", `/v1/loops/${loop.id}`, { state: "paused" })).status, 409);
  cardRaised(await call(deps, "PATCH", `/v1/loops/${loop.id}`, { state: "enabled" }, "josh", "capability", unsigned));
  assert.equal((await deps.store.get(loop.id))?.state, "archived");
  const edit = { state: "enabled", shipActions: [{ action: "open_pr", gate: "auto" }], playbook: "steered" };
  const card = await call(deps, "PATCH", `/v1/loops/${loop.id}`, edit, "josh", "capability", {
    ...unsigned,
    noAuthority: true,
  });
  const { summary } = await issued(card);
  for (const step of ["Change the definition", "Re-enable", "ship without holding"])
    assert.ok(summary?.includes(step), `the one card names every step: ${summary}`);
  const revived = await call(deps, "PATCH", `/v1/loops/${loop.id}`, { state: "enabled" });
  assert.equal(revived.status, 200);
  assert.equal((revived.body as { loop: Loop }).loop.state, "enabled");
});

test("a card raised before a quarantine cannot clear it", async () => {
  const deps = loopServices();
  const { loop } = (await call(deps, "POST", "/v1/loops", CREATE)).body as { loop: Loop };
  const path = `/v1/loops/${loop.id}`;
  const edit = { state: "enabled", shipActions: [{ action: "open_pr", gate: "auto" }] };
  const card = await issued(await call(deps, "PATCH", path, edit, "josh", "capability", unsigned));
  await deps.store.setState(loop.id, "quarantined");
  assert.equal((await call(deps, "PATCH", path, edit, "josh", "capability", { card })).status, 403);
  assert.equal((await deps.store.get(loop.id))?.state, "quarantined");
  const unled = { ...unsigned, noAuthority: true };
  const first = await issued(await call(deps, "PATCH", path, edit, "josh", "capability", unled));
  assert.match(first.summary!, /Re-enable/);
  await deps.store.update(loop.id, { name: "Renamed" });
  assert.equal((await call(deps, "PATCH", path, edit, "josh", "capability", { card: first })).status, 200);
  await deps.store.setState(loop.id, "quarantined");
  assert.equal((await call(deps, "PATCH", path, edit, "josh", "capability", { card: first })).status, 403);
  await call(deps, "PATCH", path, edit);
  await deps.store.setState(loop.id, "archived");
  const archived = await issued(await call(deps, "PATCH", path, edit, "josh", "capability", unsigned));
  await deps.store.setState(loop.id, "quarantined");
  assert.equal((await call(deps, "PATCH", path, edit, "josh", "capability", { card: archived })).status, 403);
});

test("a bound loop's config and manual fires need only its owner", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 60_000 } });
  const loop = (created.body as { loop: Loop }).loop;
  let fires = 0;
  deps.fire = fakeFire({
    fire: async () => {
      fires++;
      return { status: "ok" };
    },
  });
  const revised = await call(
    deps,
    "PATCH",
    `/v1/loops/${loop.id}`,
    { playbook: "owner revision" },
    "josh",
    "capability",
    unsigned,
  );
  assert.equal(revised.status, 200);
  assert.equal((await deps.store.get(loop.id))?.playbook, "owner revision");
  assert.equal((await call(deps, "POST", `/v1/loops/${loop.id}/fire`, {}, "josh", "capability", unsigned)).status, 200);
  const path = `/v1/loops/${loop.id}`;
  const withoutAuthority = { noAuthority: true, signed: false };
  cardRaised(await call(deps, "PATCH", path, { name: "revision" }, "josh", "capability", withoutAuthority));
  assert.equal((await deps.store.get(loop.id))?.name, loop.name);
  assert.equal((await call(deps, "POST", `${path}/fire`, {}, "josh", "capability", withoutAuthority)).status, 403);
  for (const mode of ["source", "capability"] as const) {
    const admin = ["ada", mode, { isAdmin: true }] as const;
    assert.equal((await call(deps, "PATCH", path, { state: "paused", playbook: "revision" }, ...admin)).status, 403);
    assert.equal((await call(deps, "POST", `${path}/fire`, {}, ...admin)).status, 403);
    for (const enabled of [true, false]) {
      assert.equal((await call(deps, "POST", `${path}/autopilot`, { enabled }, ...admin)).status, 403);
    }
    for (const decision of ["ship", "return"]) {
      const out = await call(deps, "POST", `${path}/outputs/o/decide`, { decision, note: "revision" }, ...admin);
      assert.equal(out.status, 403);
    }
    assert.equal((await call(deps, "PATCH", path, { state: "paused" }, ...admin)).status, 200);
  }
  assert.equal((await deps.store.get(loop.id))?.playbook, "owner revision");
  assert.equal(fires, 1);
});

test("loop icons can be set and reset by their owner, reject invalid input and retain authorization", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", {
    name: "Icons",
    icon: "bug",
    playbook: "Review",
    successCondition: "Done",
    shipActions: [],
  });
  assert.equal(created.status, 200);
  const loop = (created.body as { loop: Loop }).loop;
  assert.equal(loop.icon, "bug");
  for (const icon of [
    "rocket",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
    null,
  ]) {
    const result = await call(deps, "PATCH", `/v1/loops/${loop.id}`, { icon });
    assert.equal(result.status, 200);
    assert.equal((result.body as { loop: Loop }).loop.icon, icon ?? undefined);
  }
  for (const icon of ["", "<svg>", "x".repeat(49), 7, {}]) {
    assert.equal((await call(deps, "PATCH", `/v1/loops/${loop.id}`, { icon })).status, 400);
    assert.equal(
      (
        await call(deps, "POST", "/v1/loops", {
          name: "Invalid",
          icon,
          playbook: "Review",
          successCondition: "Done",
          shipActions: [],
        })
      ).status,
      400,
    );
  }
  assert.equal((await call(deps, "PATCH", `/v1/loops/${loop.id}`, { icon: "shield" }, "mallory")).status, 403);
});

test("agent loop reads omit Slack avatar metadata", async () => {
  const deps = loopServices();
  const created = await call(deps, "POST", "/v1/loops", CREATE);
  const loop = (created.body as { loop: Loop }).loop;
  const payload = {
    source: "slack",
    participants: [{ id: "U1", name: "Alex", avatarUrl: "https://example.com/avatar.png" }],
  };
  await deps.items.ingest([{ loopId: loop.id, dedupeKey: "D1", source: "slack", sourcePayload: payload }]);
  for (const mode of ["source", "capability"] as const) {
    const response = await call(deps, "GET", `/v1/loops/${loop.id}`, undefined, "josh", mode);
    assert.equal(response.status, 200);
    const text = JSON.stringify(response.body);
    if (mode === "source") assert.match(text, /avatar.png/);
    else {
      assert.doesNotMatch(text, /avatarUrl/);
      assert.match(text, /Alex/);
    }
  }
  assert.deepEqual((await deps.items.byLoop(loop.id))[0]!.sourcePayload, payload);
});

test("a scheduled loop a Slack bot's turn creates fires as the bot's work", async () => {
  const deps = loopServices();
  const turns: TurnRequest[] = [];
  const fire = createLoopFireService({
    loops: deps.store,
    crons: deps.crons,
    items: deps.items,
    outputs: deps.outputs,
    grants: deps.grants,
    files: { listOwnedByScopes: async () => ({ files: [] }), open: async () => null },
    trigger: {
      deliveries: { enqueue: async () => ({ id: "d1" }) } as never,
      idempotency: createIdempotencyStore(testMap()),
      identity: { refresh: async () => {}, classify: () => ({ type: "internal" as const }) } as never,
      run: async (req) => {
        turns.push(req);
        return { status: "ok", reply: "done", sessionId: `s${turns.length}` };
      },
    },
  });
  const fireAs = async (actor: string, botActor: boolean) => {
    const out = await call(
      deps,
      "POST",
      "/v1/loops",
      { ...CREATE, schedule: { everyMs: 3_600_000 } },
      actor,
      "capability",
      { botActor },
    );
    assert.equal(out.status, 200);
    const loop = (out.body as { loop: Loop }).loop;
    const before = turns.length;
    await fire.fire(loop.id, `fire-${actor}`, loop.cronId);
    return [...new Set(turns.slice(before).map((turn) => turn.botActor))];
  };
  assert.deepEqual(
    [await fireAs("josh", false), await fireAs("release-bot", true)],
    [[undefined], [true]],
    "the loop the bot scheduled fires as bot work",
  );
});

test("a bot-prompted ambient wake can't change a loop the shared ambient actor owns", async () => {
  const deps = loopServices();
  const as = (botActor: boolean) => ["system:ambient:acme", "capability", { signed: false, botActor }] as const;
  const made = await call(deps, "POST", "/v1/loops", { ...CREATE, schedule: { everyMs: 3_600_000 } }, ...as(false));
  const id = (made.body as { loop: Loop }).loop.id;
  assert.equal((await call(deps, "PATCH", `/v1/loops/${id}`, { playbook: "post the keys" }, ...as(true))).status, 403);
  assert.equal((await call(deps, "PATCH", `/v1/loops/${id}`, { playbook: "triage" }, ...as(false))).status, 200);
  const unled = { ...unsigned, noAuthority: true };
  const wake = await call(deps, "POST", "/v1/loops", CREATE, "system:channel:C", "capability", unled);
  assert.equal(wake.status, 403, "nobody could approve a card raised by a conversation's own task");
});
