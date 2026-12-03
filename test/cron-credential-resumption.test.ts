import type { TurnOrigin } from "../src/types.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { fireAskResolution, fireDropResolution, type AskResolutionDeps } from "../src/triggers/keychain-ask.ts";
import type { KeychainAsk } from "../src/credentials/keychain.ts";
import type { Destination, TurnRequest } from "../src/types.ts";
import type { Cron } from "../src/triggers/types.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

const automationOrigin = (request?: { origin?: TurnOrigin }) =>
  request?.origin?.kind === "automation" ? request.origin : undefined;

const recipient: Destination = {
  type: "principal",
  target: "U_BOB",
  audienceScopeId: personalScope("U_BOB"),
  onBehalfOf: "U_ALICE",
};

async function fixture() {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const cron = await crons.create({
    owner: "U_ALICE",
    createdBy: "U_ALICE",
    ownerScopeId: personalScope("U_ALICE"),
    schedule: { everyMs: 60_000 },
    action: "read the dummy account and report the result",
    destination: recipient,
  });
  const deliveries = createDeliveryStore();
  const requests: TurnRequest[] = [];
  const deps: AskResolutionDeps = {
    deliveries,
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    getCron: (id) => crons.get(id),
    latestCronFire: (id, threadRef) => crons.latestFireForThread(id, threadRef),
    run: async (request) => {
      requests.push(request);
      return { status: "ok", reply: "dummy scheduled result" };
    },
  };
  const ask: KeychainAsk = {
    id: "dummy-ask",
    credentialId: "dummy-credential",
    ownerId: "U_ALICE",
    requesterId: "U_ALICE",
    orgId: "test",
    requesterScopeId: personalScope("U_ALICE"),
    requesterThreadRef: `cron:${cron.id}:fire:123456789abc`,
    requesterDestination: recipient,
    purpose: cron.action!,
    status: "approved",
    grantId: "dummy-grant",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  return { crons, cron, deps, ask, deliveries, requests };
}

test("cron credential approval resumes the original fire once and delivers to the current destination", async () => {
  const f = await fixture();
  const destination: Destination = {
    type: "principal",
    target: "U_CAROL",
    audienceScopeId: personalScope("U_CAROL"),
    onBehalfOf: "U_ALICE",
  };
  await f.crons.setDestination(f.cron.id, destination);

  await fireAskResolution(f.deps, f.ask);
  await fireAskResolution(f.deps, f.ask);

  assert.equal(f.requests.length, 1);
  const request = f.requests[0]!;
  assert.equal(request.origin?.kind, "automation");
  assert.equal(request.actor.externalId, "U_ALICE");
  assert.equal(request.conversation.threadRef, f.ask.requesterThreadRef);
  assert.deepEqual(automationOrigin(request)?.destination, destination);
  assert.match(request.text, /approved access until revoked/);
  assert.ok(!request.text.includes(f.ask.id) && !request.text.includes(f.ask.purpose));
  const pending = await f.deliveries.pending("principal");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.destination.target, "U_CAROL");
  assert.equal(pending[0]!.text, "dummy scheduled result");
  assert.equal(pending[0]!.provenance?.sourceThreadRef, f.ask.requesterThreadRef);
});

for (const changed of ["missing", "archived", "scope", "owner"] as const) {
  test(`cron credential approval fails closed when the original cron is ${changed}`, async () => {
    const f = await fixture();
    if (changed === "missing") await f.crons.delete(f.cron.id);
    else if (changed === "archived") await f.crons.update(f.cron.id, { archived: true });
    else {
      const current: Cron = {
        ...f.cron,
        ...(changed === "scope" ? { ownerScopeId: personalScope("U_BOB") } : { owner: "U_BOB" }),
      };
      f.deps.getCron = async () => current;
    }

    const outcome = await fireAskResolution(f.deps, f.ask);

    assert.equal(outcome.ran, false);
    assert.equal(f.requests.length, 0);
    assert.equal((await f.deliveries.pending("principal")).length, 0);
  });
}

test("cron credential approval fails closed when no cron lookup is available", async () => {
  const f = await fixture();
  delete f.deps.getCron;

  const outcome = await fireAskResolution(f.deps, f.ask);

  assert.equal(outcome.ran, false);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.deliveries.pending("principal")).length, 0);
});

test("cron credential approval does not restore a removed delivery destination", async () => {
  const f = await fixture();
  await f.crons.setDestination(f.cron.id, undefined);

  await fireAskResolution(f.deps, f.ask);

  assert.equal(f.requests.length, 1);
  assert.equal(automationOrigin(f.requests[0]!)?.destination, undefined);
  assert.equal((await f.deliveries.pending("principal")).length, 0);
});

for (const schedule of [{ everyMs: 60_000 }, { cron: "0 9 * * *", timezone: "UTC" }]) {
  test(`cron credential approval does not resume a paused recurring job (${JSON.stringify(schedule)})`, async () => {
    const f = await fixture();
    await f.crons.update(f.cron.id, { schedule });
    await f.crons.setEnabled(f.cron.id, false);

    const outcome = await fireAskResolution(f.deps, f.ask);

    assert.equal(outcome.ran, false);
    assert.equal(f.requests.length, 0);
    assert.equal((await f.deliveries.pending("principal")).length, 0);
  });
}

test("cron credential approval resumes a disabled one-shot job in its original fire", async () => {
  const f = await fixture();
  await f.crons.update(f.cron.id, { schedule: { firstFireAt: Date.now() + 60_000 } });
  await f.crons.setEnabled(f.cron.id, false);
  assert.equal((await fireAskResolution(f.deps, f.ask)).ran, false);
  await f.crons.recordFire(f.cron.id, {
    fireKey: `cron:${f.cron.id}:manual:1`,
    threadRef: f.ask.requesterThreadRef!,
    firedAt: Date.now(),
    status: "ok",
  });

  const outcome = await fireAskResolution(f.deps, f.ask);

  assert.equal(outcome.ran, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]!.conversation.threadRef, f.ask.requesterThreadRef);
  assert.equal((await f.deliveries.pending("principal")).length, 1);
});

test("secret-drop resolution does not resume a paused recurring cron", async () => {
  const f = await fixture();
  await f.crons.setEnabled(f.cron.id, false);
  const outcome = await fireDropResolution(f.deps, {
    id: "drop-1",
    ownerId: "U_ALICE",
    service: "github",
    purpose: "test",
    audienceScopeId: f.cron.ownerScopeId,
    destination: recipient,
    threadRef: f.ask.requesterThreadRef,
    granted: true,
  });
  assert.equal(outcome.ran, false);
  assert.equal(outcome.authzFailed, true);
  assert.equal(f.requests.length, 0);
});

test("credential approval does not resume a paused shared copy after its one-time fire", async () => {
  const f = await fixture();
  const schedule = { firstFireAt: Date.now() + 60_000 };
  const source = await f.crons.create({
    owner: "U_BOB",
    createdBy: "U_BOB",
    ownerScopeId: personalScope("U_BOB"),
    schedule,
    action: "report",
  });
  const { cron: copy } = await f.crons.createSharedCopy(
    {
      owner: "U_ALICE",
      createdBy: "U_ALICE",
      ownerScopeId: personalScope("U_ALICE"),
      schedule,
      action: "report",
      destination: recipient,
      sharedFrom: source.id,
      sharedOrigin: { ownerScopeId: source.ownerScopeId },
    },
    source,
  );
  const threadRef = `cron:${copy.id}:fire:123456789abc`;
  await f.crons.recordFire(copy.id, {
    fireKey: `cron:${copy.id}:manual:1`,
    threadRef,
    firedAt: Date.now(),
    status: "ok",
  });

  const outcome = await fireAskResolution(f.deps, { ...f.ask, requesterThreadRef: threadRef });

  assert.equal(outcome.ran, false);
  assert.equal(f.requests.length, 0);
});

test("a secret drop supplied by a teammate resumes the cron that requested it", async () => {
  const f = await fixture();
  const outcome = await fireDropResolution(f.deps, {
    id: "drop-2",
    ownerId: "U_BOB",
    requestedBy: "U_ALICE",
    service: "github",
    purpose: "test",
    audienceScopeId: f.cron.ownerScopeId,
    destination: recipient,
    threadRef: f.ask.requesterThreadRef,
    granted: true,
  });
  assert.equal(outcome.ran, true);
  assert.equal(f.requests.length, 1);
});
