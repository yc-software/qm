import type { TurnOrigin } from "../src/types.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createScheduler, describeRunNowRefusal } from "../src/cron/scheduler.ts";
import { runNowSettled, settle } from "./support/settle.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import type { LeaderLease } from "../src/persistence/leader-lease.ts";
import { scopeId, type TurnRequest, type TurnResult, personalScope } from "../src/types.ts";
import { type DirectoryStore } from "../src/directory/directory-store.ts";
import type { Cron } from "../src/triggers/types.ts";
import type { CronFireJob, CronJobQueue } from "../src/cron/job-queue.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap } from "./support/test-database.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";
import { withTenant } from "../src/tenants/context.ts";

const automationOrigin = (request?: { origin?: TurnOrigin }) =>
  request?.origin?.kind === "automation" ? request.origin : undefined;

function fakeLease(isLeader: () => boolean): LeaderLease {
  return {
    async hold<T>(_key: string, fn: (lost: Promise<void>) => Promise<T>): Promise<T | null> {
      return isLeader() ? fn(new Promise<void>(() => {})) : null;
    },
  };
}

function agent(
  reply: string | ((req: TurnRequest) => Promise<TurnResult>) = "CRON-OUTPUT-XYZ",
  directory?: DirectoryStore,
  maxFiresPerTick?: number,
  now?: () => number,
  extra: Partial<Parameters<typeof createScheduler>[0]> = {},
) {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const deliveries = createDeliveryStore();
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const calls: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> => {
    calls.push(req);
    if (typeof reply === "function") return reply(req);
    return { status: "ok", reply };
  };
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries,
    idempotency: createIdempotencyStore(testMap()),
    identity,
    run,
    ...(directory ? { directory } : {}),
    ...(maxFiresPerTick !== undefined ? { maxFiresPerTick } : {}),
    ...(now ? { now } : {}),
    ...extra,
  });
  return { crons, deliveries, calls, scheduler, identity };
}

test("a fire's TurnRequest runs as the cron owner: the owner's authority is the fire's", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "scan transcripts",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.actor.externalId, "U1");
  assert.equal(calls[0]?.origin?.kind, "automation");
});

test("a channel cron runs in the channel scope and delivers its real output to the channel", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "post the standup",
    title: "Daily standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls[0]?.conversation.kind, "channel");
  assert.equal(calls[0]?.conversation.channelRef, "C1");
  const pending = await deliveries.pending("slack");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.text, "CRON-OUTPUT-XYZ");
  assert.equal(pending[0]?.provenance?.sourceTitle, "Daily standup");
  assert.equal(pending[0]?.provenance?.sourceId, cron.id);
});

test("a group-DM cron runs in the group scope and delivers its real output to the group", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("group", "G1"),
    destination: { type: "group", target: "G1", audienceScopeId: scopeId("group", "G1") },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls[0]?.conversation.kind, "group");
  assert.equal(calls[0]?.conversation.channelRef, "G1");
  const pending = await deliveries.pending("group");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.text, "CRON-OUTPUT-XYZ");
});

test("a group-DM relay message delivers verbatim, floored to the group", async () => {
  const { crons, deliveries, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    message: "standup in 5 🚀",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("group", "G1"),
    destination: { type: "group", target: "G1", audienceScopeId: scopeId("group", "G1") },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal((await deliveries.pending("group"))[0]?.text, "standup in 5 🚀");
});

test("a personal-context generated cron targeting a group DM is refused before execution", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "daily digest",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: { type: "group", target: "G1", audienceScopeId: scopeId("personal", "U1") },
  });
  const manual = await scheduler.runNow(cron.id);
  assert.equal(manual.started, false);
  assert.equal(describeRunNowRefusal(cron.id, manual)?.error, "bad_request");
  await scheduler.tick(2000);
  assert.equal(calls.length, 0);
  assert.deepEqual(await deliveries.pending("group"), []);
  const { runs } = await crons.listFires(cron.id);
  assert.equal(runs[0]?.status, "refused");
  assert.ok((await crons.get(cron.id))!.nextFireAt! > 2000);
});

test("a channel cron fire gives the agent the people-here roster with real <@…> mention ids", async () => {
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  await directory.replace([
    { principalId: "eve@acme.com", displayName: "Eve", type: "internal", slackId: "U9" },
    { principalId: "U5", displayName: "Dana", type: "internal" },
  ]);
  await directory.replaceChannels(
    [{ channelId: "C1", name: "general", isPrivate: false }],
    [
      { channelId: "C1", principalId: "eve@acme.com" },
      { channelId: "C1", principalId: "U5" },
    ],
  );
  const { crons, calls, scheduler } = agent("done", directory);
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "remind Eve to confirm",
    owner: "eve@acme.com",
    createdBy: "eve@acme.com",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
  });
  await runNowSettled(scheduler, cron.id);
  const text = calls[0]?.text ?? "";
  assert.match(text, /People here: [^\n]*@Eve \(<@U9>\)/);
  assert.match(text, /People here: [^\n]*@Dana \(<@U5>\)/);
  assert.match(text, /@-mention them with their <@…> id/);
  assert.doesNotMatch(text, /<@eve@acme\.com>/);
});

test("a DM cron fire carries no mention roster (DMs already notify their owner)", async () => {
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  await directory.replace([{ principalId: "U1", displayName: "Ann", type: "internal", slackId: "U1" }]);
  const { crons, calls, scheduler } = agent("done", directory);
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "nudge me",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: { type: "slack", target: "D1", audienceScopeId: scopeId("personal", "U1") },
  });
  await runNowSettled(scheduler, cron.id);
  assert.doesNotMatch(calls[0]?.text ?? "", /People here:/);
});

test("a personal cron runs as a DM and delivers to the owner", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "drink water",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: { type: "slack", target: "D1", audienceScopeId: scopeId("personal", "U1") },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls[0]?.conversation.kind, "dm");
  assert.equal((await deliveries.pending("slack"))[0]?.text, "CRON-OUTPUT-XYZ");
});

test("personal-context and persona-homed generated crons refuse shared-room delivery before execution or failure notices", async () => {
  let clock = 1_000_000;
  const { crons, deliveries, calls, scheduler } = agent(
    async () => ({ status: "failed", reason: "must never run" }),
    undefined,
    undefined,
    () => clock,
  );
  const sharedCases = [
    {
      ownerScopeId: scopeId("personal", "U1"),
      action: "daily digest",
      script: { command: "echo should-not-run" },
      destination: { type: "slack", target: "C9", audienceScopeId: scopeId("personal", "U1") },
    },
    {
      ownerScopeId: scopeId("persona", "p-writer"),
      action: "persona digest",
      destination: { type: "slack", target: "C9", audienceScopeId: scopeId("channel", "C9") },
    },
  ];
  for (const spec of sharedCases) {
    const cron = await crons.create({
      schedule: { firstFireAt: 1 },
      title: "Private summary",
      owner: "U1",
      createdBy: "U1",
      ...spec,
    });
    const manual = await scheduler.runNow(cron.id);
    assert.equal(manual.started, false);
    assert.equal(manual.started ? "" : manual.reason, "refused");
    await scheduler.tick(clock);
    const { runs } = await crons.listFires(cron.id);
    assert.equal(runs[0]?.status, "refused");
    assert.equal((await crons.get(cron.id))?.enabled, false);
  }

  const handedOff = await crons.create({
    schedule: { everyMs: 3_600_000 },
    action: "legacy digest",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: { type: "slack", target: "C9", audienceScopeId: scopeId("personal", "U1") },
  });
  await crons.beginFire(handedOff.id, {
    fireKey: `cron:${handedOff.id}:handoff`,
    threadRef: `cron:${handedOff.id}:fire:handoff`,
    firedAt: clock - 120_000,
    status: "running",
  });
  clock += 61_000;
  await scheduler.tick(clock);
  await scheduler.drained();
  assert.equal((await crons.listFires(handedOff.id)).runs[0]?.status, "refused");
  assert.equal(calls.length, 0);
  assert.deepEqual(await deliveries.pending("slack"), []);

  const reminder = await crons.create({
    schedule: { firstFireAt: 1 },
    message: "standup starts in 5m",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: { type: "slack", target: "C9", audienceScopeId: scopeId("channel", "C9") },
  });
  await runNowSettled(scheduler, reminder.id);
  assert.equal(calls.length, 0);
  assert.equal((await deliveries.pending("slack"))[0]?.text, "standup starts in 5m");
});

test("a personal cron with a principal destination delivers its real output to the teammate", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "let Alice know the deploy is done",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: {
      type: "principal",
      target: "U-alice",
      audienceScopeId: scopeId("personal", "U-alice"),
      onBehalfOf: "U1",
    },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls[0]?.conversation.kind, "dm");
  assert.deepEqual(automationOrigin(calls[0])?.destination, {
    type: "principal",
    target: "U-alice",
    audienceScopeId: scopeId("personal", "U-alice"),
    onBehalfOf: "U1",
  });
  const pending = await deliveries.pending("principal");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.text, "CRON-OUTPUT-XYZ");
});

test("a recurring verbatim reminder to a teammate delivers to the teammate", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" },
    message: "daily standup notes are due",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: {
      type: "principal",
      target: "U-alice",
      audienceScopeId: scopeId("personal", "U-alice"),
      onBehalfOf: "U1",
    },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 0);
  const pending = await deliveries.pending("principal");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.destination.target, "U-alice");
  assert.equal(pending[0]?.text, "daily standup notes are due");
  const { runs: stored } = await crons.listFires(cron.id);
  assert.equal(stored[0]?.status, "ok");
});

test("a teammate-DM cron created in a channel delivers its real output (§10 parity gate)", async () => {
  const { crons, deliveries, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "summarize this channel and DM it to Alice",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: {
      type: "principal",
      target: "U-alice",
      audienceScopeId: scopeId("personal", "U-alice"),
      onBehalfOf: "U1",
    },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal((await deliveries.pending("principal"))[0]?.text, "CRON-OUTPUT-XYZ");
});

test("a cron with a literal message delivers it verbatim, without running a turn", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { firstFireAt: 1 },
    message: "standup moved to 4pm",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: {
      type: "principal",
      target: "U-alice",
      audienceScopeId: scopeId("personal", "U-alice"),
      onBehalfOf: "U1",
    },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 0, "a literal message must not re-run a turn (that's the immediate-send confusion)");
  assert.equal((await deliveries.pending("principal"))[0]?.text, "standup moved to 4pm");
});

test("a destination-less cron runs its action but delivers nothing", async () => {
  const { crons, deliveries, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "nightly cleanup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 1);
  assert.equal((await deliveries.pending("slack")).length, 0);
});

test("a one-shot cron is auto-disabled after it fires", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { firstFireAt: 1 },
    action: "remind me once",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
    destination: { type: "slack", target: "D1", audienceScopeId: scopeId("personal", "U1") },
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 1);
  assert.equal((await crons.get(cron.id))?.enabled, false);
});

test("only the leader instance fires due crons on tick (non-leader skips)", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const deliveries = createDeliveryStore();
  const idempotency = createIdempotencyStore(testMap());
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const calls: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> => {
    calls.push(req);
    return { status: "ok", reply: "OUT" };
  };
  let leader = false;
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries,
    idempotency,
    identity,
    run,
    leaderLease: fakeLease(() => leader),
  });
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
  });

  await scheduler.tick(2000);
  assert.equal(calls.length, 0, "a non-leader instance fires nothing");
  assert.equal((await crons.get(cron.id))?.lastFiredAt, undefined, "the cron is untouched");

  leader = true;
  await scheduler.tick(2000);
  assert.equal(calls.length, 1, "the leader fires the due cron");
});

test("a conversation-owned cron keeps running as the conversation, whoever created it", async () => {
  const { crons, calls, scheduler, identity } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "post the standup",
    owner: "system:channel:C1",
    createdBy: "system:channel:C1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  await identity.deactivate("U1");
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls[0]?.actor.externalId, "system:channel:C1");
  assert.equal((await crons.get(cron.id))?.enabled, true);
});

test("a person-owned cron is deleted once its owner has left the conversation", async () => {
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  await directory.replace([
    { principalId: "U1", displayName: "Ann", type: "internal" },
    { principalId: "U2", displayName: "Bo", type: "internal" },
  ]);
  await directory.replaceChannels(
    [{ channelId: "C1", name: "eng", isPrivate: true }],
    [{ channelId: "C1", principalId: "U2" }],
  );
  const { crons, calls, scheduler } = agent("done", directory);
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "my digest",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 0);
  assert.equal(await crons.get(cron.id), null);
});

test("an owner cron still disables when its owner leaves (unchanged)", async () => {
  const { crons, calls, scheduler, identity } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "my digest",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
  });
  await identity.deactivate("U1");
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 0);
  assert.equal((await crons.get(cron.id))?.enabled, false);
});

test("the default (no-op) lease ticks exactly as before — memory-mode behavior is unchanged", async () => {
  const { crons, calls, scheduler } = agent();
  await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
  });
  await scheduler.tick(2000);
  assert.equal(calls.length, 1, "without a lease, the tick fires due crons as before");
});

test("a failing interval cron does not starve later due crons across ticks", async () => {
  const { crons, calls, scheduler } = agent(async (req) => {
    if (req.text.includes("fail first")) throw new Error("cron failed");
    return { status: "ok", reply: "OUT" };
  });
  const failing = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "fail first",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  const succeeding = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "succeed second",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });

  await scheduler.tick(2000);
  await scheduler.tick(3500);

  const keys = calls.map((call) => call.idempotencyKey);
  assert.deepEqual(
    [keys.slice(0, 2).sort(), keys.slice(2).sort()],
    [
      [`cron:${failing.id}:1`, `cron:${succeeding.id}:1`].sort(),
      [`cron:${failing.id}:1`, `cron:${succeeding.id}:3000`].sort(),
    ],
  );
});

test("a capped batch of persistent failures rotates — later due crons still get their turn", async () => {
  const { crons, calls, scheduler } = agent(
    async (req) => {
      if (req.text.includes("always fails")) throw new Error("cron failed");
      return { status: "ok", reply: "OUT" };
    },
    undefined,
    2,
  );
  for (let i = 0; i < 3; i++) {
    await crons.create({
      schedule: { everyMs: 60_000, firstFireAt: 1 },
      action: `always fails ${i}`,
      owner: "U1",
      createdBy: "U1",
      ownerScopeId: scopeId("personal", "U1"),
    });
  }
  const healthy = await crons.create({
    schedule: { everyMs: 60_000, firstFireAt: 1 },
    action: "healthy last in line",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });

  await scheduler.tick(2000);
  await scheduler.tick(3000);

  assert.ok(
    calls.some((call) => call.idempotencyKey === `cron:${healthy.id}:1`),
    "the healthy cron behind a full batch of failures fires within two ticks",
  );
});

test("capped rotation is driven by durable attempt order, not tick arrival times", async () => {
  const { crons, calls, scheduler } = agent("OUT", undefined, 2);
  const created: Cron[] = [];
  for (let i = 0; i < 4; i++) {
    created.push(
      await crons.create({
        schedule: { everyMs: 600_000, firstFireAt: 1 },
        action: `cron ${i}`,
        owner: "U1",
        createdBy: "U1",
        ownerScopeId: scopeId("personal", "U1"),
      }),
    );
  }

  await scheduler.tick(2000);
  await scheduler.tick(4000);

  for (const cron of created) {
    assert.ok(
      calls.some((call) => call.idempotencyKey === `cron:${cron.id}:1`),
      "every due cron fires within ceil(due/cap) ticks even when tick timestamps skip buckets",
    );
  }
});

test("a cron whose attempt marker cannot persist is held back and cannot starve the rest", async () => {
  const backing = testMap<Cron>();
  const crons = createCronStore(backing, { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const deliveries = createDeliveryStore();
  const calls: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> => {
    calls.push(req);
    return { status: "ok", reply: "OUT" };
  };
  const created: Cron[] = [];
  for (let i = 0; i < 5; i++) {
    created.push(
      await crons.create({
        schedule: { everyMs: 600_000, firstFireAt: 1 },
        action: `cron ${i}`,
        owner: "U1",
        createdBy: "U1",
        ownerScopeId: scopeId("personal", "U1"),
      }),
    );
  }
  const broken = created[0]!;
  const flaky: typeof crons = {
    ...crons,
    async markAttempted(id, at) {
      if (id === broken.id) throw new Error("attempt marker write failed");
      return crons.markAttempted(id, at);
    },
  };
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons: flaky,
    deliveries,
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run,
    maxFiresPerTick: 2,
  });

  await scheduler.tick(2000);
  await scheduler.tick(4000);

  assert.ok(
    !calls.some((call) => call.idempotencyKey === `cron:${broken.id}:1`),
    "a capped batch never fires a cron whose attempt failed to persist",
  );
  for (const cron of created.slice(1)) {
    assert.ok(
      calls.some((call) => call.idempotencyKey === `cron:${cron.id}:1`),
      "the crons behind the broken marker still fire within two capped ticks",
    );
  }
});

test("capped rotation survives a scheduler restart mid-cycle", async () => {
  const backing = testMap<Cron>();
  const crons = createCronStore(backing, { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const deliveries = createDeliveryStore();
  const calls: TurnRequest[] = [];
  const run = async (req: TurnRequest): Promise<TurnResult> => {
    calls.push(req);
    return { status: "ok", reply: "OUT" };
  };
  const mk = () =>
    createScheduler({
      ...singleProcessDeps(),
      crons,
      deliveries,
      idempotency: createIdempotencyStore(testMap()),
      identity: createIdentityService(testMap(), { externalMembers: testMap() }),
      run,
      maxFiresPerTick: 2,
    });
  const created: Cron[] = [];
  for (let i = 0; i < 4; i++) {
    created.push(
      await crons.create({
        schedule: { everyMs: 600_000, firstFireAt: 1 },
        action: `cron ${i}`,
        owner: "U1",
        createdBy: "U1",
        ownerScopeId: scopeId("personal", "U1"),
      }),
    );
  }

  await mk().tick(2000);
  await mk().tick(2000);

  for (const cron of created) {
    assert.ok(
      calls.some((call) => call.idempotencyKey === `cron:${cron.id}:1`),
      "a fresh scheduler instance resumes the rotation from durable state instead of restarting it",
    );
  }
});

test("runNow fires even when the current schedule slot already did (manual re-run)", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  await scheduler.tick(2000);
  assert.equal(calls.length, 1);
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 2, "a manual run must not be swallowed by the already-fired slot");
});

test("runNow does not shift the schedule (lastFiredAt untouched, next tick still fires)", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal((await crons.get(cron.id))?.lastFiredAt, undefined, "a manual run must not stamp the schedule");
  await scheduler.tick(2000);
  assert.equal(calls.length, 2, "the scheduled fire still happens after a manual run");
  assert.equal((await crons.get(cron.id))?.lastFiredAt, 2000);
});

test("a re-enabled one-shot cron can be re-run manually", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { firstFireAt: 1 },
    action: "remind me once",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await runNowSettled(scheduler, cron.id);
  assert.equal((await crons.get(cron.id))?.enabled, false);
  await crons.update(cron.id, { enabled: true });
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 2, "re-enabling a one-shot lets it be re-run manually");
  assert.equal((await crons.get(cron.id))?.enabled, false);
});

test("a cron turn carries its fire key as the run idempotency key (atomic DB-level dedupe)", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  await scheduler.tick(2000);
  assert.equal(calls[0]?.idempotencyKey, `cron:${cron.id}:1`);
  await runNowSettled(scheduler, cron.id);
  assert.match(calls[1]?.idempotencyKey ?? "", new RegExp(`^cron:${cron.id}:manual:`));
});

test("a cron fires into fresh per-fire threads while keeping per-fire idempotency keys", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "daily check-in",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await scheduler.tick(2000);
  await scheduler.tick(3500);
  await runNowSettled(scheduler, cron.id);

  assert.equal(calls.length, 3);
  const threads = calls.map((c) => c.conversation.threadRef);
  assert.equal(new Set(threads).size, 3, "each fire gets a fresh internal thread");
  assert.ok(threads.every((thread) => thread?.startsWith(`cron:${cron.id}:fire:`)));
  assert.equal(calls[0]?.idempotencyKey, `cron:${cron.id}:1`);
  assert.equal(calls[1]?.idempotencyKey, `cron:${cron.id}:3000`);
  assert.match(calls[2]?.idempotencyKey ?? "", new RegExp(`^cron:${cron.id}:manual:`));
  assert.notEqual(calls[1]?.conversation.threadRef, calls[1]?.idempotencyKey);
});

test("cron fires do not replay prior sessions or inline prior fire context", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const scope = scopeId("personal", "U1");
  const sessionIds: string[] = [];
  const priorAssistantSeen: number[] = [];
  const texts: string[] = [];
  const replies = ['first <invoke name="execute">', "second ok"];
  const run = async (req: TurnRequest): Promise<TurnResult> => {
    const session = await sessions.getOrCreateByThread(req.conversation.threadRef!, "dm", scope);
    sessionIds.push(session.id);
    priorAssistantSeen.push((await sessions.getItems(session.id)).filter((e) => e.kind === "AgentMessage").length);
    texts.push(req.text);
    const writer = { sessionId: session.id };
    await sessions.append(writer, { kind: "UserMessage", text: req.text });
    await sessions.append(writer, {
      kind: "AgentMessage",
      text: replies[sessionIds.length - 1] ?? "ok",
    });
    return { status: "ok", reply: replies[sessionIds.length - 1] ?? "ok", sessionId: session.id };
  };
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run,
  });
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "daily check-in",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scope,
  });
  await scheduler.tick(2000);
  await scheduler.tick(3500);

  assert.equal(sessionIds.length, 2);
  assert.notEqual(sessionIds[0], sessionIds[1], "each fire resolves to a fresh session");
  assert.deepEqual(priorAssistantSeen, [0, 0], "fire 2 does not replay fire 1's assistant entry");
  assert.match(texts[1] ?? "", /no memory of previous fires/);
  assert.match(texts[1] ?? "", /action="runs"/);
  assert.match(texts[1] ?? "", /upload helper listed in GET \/v1\/apis/);
  assert.match(texts[1] ?? "", /GET \/v1\/files\/:id\/content/);
  assert.match(texts[1] ?? "", /confirm publication succeeds/);
  assert.match(texts[1] ?? "", /If publication is unavailable/);
  assert.doesNotMatch(texts[1] ?? "", /Your workspace disk/);
  assert.doesNotMatch(texts[1] ?? "", /Recent fires/);
  assert.doesNotMatch(texts[1] ?? "", /first <invoke name="execute">/);
  assert.doesNotMatch(texts[1] ?? "", /first \[invoke name="execute"\]/);
  const { runs: stored } = await crons.listFires(cron.id);
  assert.equal(stored.length, 2);
  assert.equal(stored[0]?.reply, 'first <invoke name="execute">');
});

test("an idempotency-skipped cron fire does not create fire log history", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const calls: TurnRequest[] = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: {
      once: async () => false,
      committed: async () => true,
    },
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async (req) => {
      calls.push(req);
      return { status: "ok", reply: "OUT" };
    },
  });
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "daily check-in",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });

  await scheduler.tick(2500);

  const after = await crons.get(cron.id);
  assert.equal(calls.length, 0, "duplicate slot does not reach the agent");
  assert.equal((await crons.listFires(cron.id)).total, 0, "duplicate slot does not look like a fire");
  assert.equal(after?.lastFiredAt, 2500, "the due slot is still advanced after durable dedupe");
});

test("cron fire log omits replies that echo the runtime wrapper", async () => {
  const { crons, calls, scheduler } = agent(async (req) => ({ status: "ok", reply: `You said: ${req.text}` }));
  await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "daily check-in",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });

  await scheduler.tick(2000);
  await scheduler.tick(3500);

  const { runs: stored } = await crons.listFires((await crons.list())[0]!.id);
  assert.equal(stored[0]?.reply, "[reply echoed cron runtime context; omitted]");
  assert.doesNotMatch(calls[1]?.text ?? "", /reply=You said: \[Cron runtime context\]/);
  assert.doesNotMatch(calls[1]?.text ?? "", /reply=\[reply echoed cron runtime context; omitted\]/);
});

test("a calendar cron uses the scheduled instant for a missed tick idempotency key", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-06-18T15:58:00.000Z"));
  const { crons, calls, scheduler } = agent();
  const scheduledAt = Date.parse("2026-06-18T16:00:00.000Z");
  const firedAt = Date.parse("2026-06-18T16:05:00.000Z");
  const cron = await crons.create({
    schedule: { cron: "0 9 * * 1-5", timezone: "America/Los_Angeles" },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  await scheduler.tick(firedAt);
  assert.equal(calls[0]?.idempotencyKey, `cron:${cron.id}:${scheduledAt}`);
  const stored = await crons.get(cron.id);
  assert.equal(stored?.lastFiredAt, firedAt);
  assert.equal(stored?.nextFireAt, Date.parse("2026-06-19T16:00:00.000Z"));
});

test("a failing cron fire is logged, not swallowed", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async () => {
      throw new Error("boom");
    },
  });
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  scheduler.start(1000);
  t.mock.timers.tick(1000);
  await settle(async () => logged.some((l) => l.includes("[failed] scheduler: fire:")));
  scheduler.stop();
  assert.ok(
    logged.some((l) => l.includes("[failed] scheduler: fire:") && l.includes("boom")),
    "the fire error must reach the log",
  );
  const { runs: after } = await crons.listFires(cron.id);
  assert.equal(after.length, 1);
  assert.equal(after[0]?.status, "failed");
  assert.equal(after[0]?.note, "boom");
});

test("queue mode: fires claim the slot before running, and stale or lost claims never run", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const calls: TurnRequest[] = [];
  let onFire: ((job: CronFireJob) => Promise<void>) | undefined;
  const enqueued: Array<CronFireJob> = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async (req) => {
      calls.push(req);
      return { status: "ok", reply: "OUT" };
    },
    jobQueue: {
      async start(handlers) {
        onFire = handlers.onFire;
      },
      async enqueueFire(job) {
        enqueued.push(job);
      },
      healthy: () => true,
      async stop() {},
    },
  });
  scheduler.start(1000);
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
  });
  await settle(async () => onFire !== undefined);
  assert.ok(onFire, "queue mode registers the fire handler");
  withTenant(TEST_TENANT, () => scheduler.notifyChanged(cron.id));
  await settle(async () => enqueued.length > 0);
  assert.deepEqual(
    enqueued.pop(),
    { tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: 1 },
    "notifyChanged prompt-schedules the slot",
  );

  await onFire!({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: 1 });
  assert.equal(calls.length, 1, "the job for the due slot fires");
  assert.ok((await crons.get(cron.id))!.lastFiredAt, "the claim advanced the schedule");
  assert.deepEqual(enqueued.pop()?.cronId, cron.id, "the next slot is chained");

  await onFire!({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: 1 });
  assert.equal(calls.length, 1, "a duplicate job for a claimed slot does not run the turn");
  scheduler.stop();
});

for (const queued of [false, true]) {
  test(`${queued ? "queue" : "interval"} mode: a busy cron defers without blocking other crons or losing its slot`, async () => {
    const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
    const gate = Promise.withResolvers<TurnResult>();
    const started = Promise.withResolvers<void>();
    const calls: TurnRequest[] = [];
    const enqueued: CronFireJob[] = [];
    let clock = 1000;
    let onFire: ((job: CronFireJob) => Promise<void>) | undefined;
    const jobQueue: CronJobQueue = {
      async start(handlers) {
        onFire = handlers.onFire;
      },
      async enqueueFire(job) {
        enqueued.push(job);
      },
      healthy: () => true,
      async stop() {},
    };
    const scheduler = createScheduler({
      ...singleProcessDeps(),
      crons,
      deliveries: createDeliveryStore(),
      idempotency: createIdempotencyStore(testMap()),
      identity: createIdentityService(testMap(), { externalMembers: testMap() }),
      advisoryLock: testAdvisoryLock(),
      now: () => clock,
      ...(queued ? { jobQueue } : {}),
      run: async (req) => {
        calls.push(req);
        if (calls.length === 1) {
          started.resolve();
          return gate.promise;
        }
        return { status: "ok", reply: "done" };
      },
    });
    const cron = await crons.create({
      schedule: { everyMs: 1000, firstFireAt: 1000 },
      action: "slow recurring job",
      owner: "U1",
      createdBy: "U1",
      ownerScopeId: scopeId("personal", "U1"),
    });
    if (queued) {
      scheduler.start(1000);
      await scheduler.ready();
    }
    let first: Promise<void>;
    if (queued) first = onFire!({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: 1000 });
    else {
      const manual = await scheduler.runNow(cron.id);
      assert.ok(manual.started);
      first = manual.settled;
    }
    await started.promise;
    clock = 2000;
    const other = await crons.create({
      schedule: { firstFireAt: clock },
      message: "unrelated reminder",
      owner: "U1",
      createdBy: "U1",
      ownerScopeId: scopeId("personal", "U1"),
    });
    const owedSlot = (await crons.get(cron.id))!.nextFireAt!;
    let deferred = false;
    const second = (
      queued ? onFire!({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: owedSlot }) : scheduler.tick(clock)
    ).then(() => (deferred = true));
    try {
      await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 5_000))]);
      assert.equal(deferred, true, "an active fire must not make the scheduler wait for its lifecycle lock");
      assert.equal(calls.length, 1, "the busy cron did not start another agent");
      const pending = (await crons.get(cron.id))!;
      assert.equal(pending.nextFireAt, owedSlot, "the unstarted slot remains owed");
      assert.equal(pending.deferUntil, 32_000, "the retry is durable and delayed");
      if (queued) {
        assert.deepEqual(enqueued.at(-1), {
          tenantId: TEST_TENANT,
          cronId: cron.id,
          scheduledAt: owedSlot,
          notBefore: 32_000,
        });
        await onFire!({ tenantId: TEST_TENANT, cronId: other.id, scheduledAt: 2000 });
      }
      assert.equal((await crons.get(other.id))!.enabled, false, "an unrelated cron can finish while this one runs");
      gate.resolve({ status: "ok", reply: "done" });
      await first;
      clock = 32_000;
      if (queued) await onFire!({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: owedSlot });
      else await scheduler.tick(clock);
      assert.equal(calls.length, 2, "the deferred slot runs once after the active fire completes");
      assert.equal((await crons.listFires(cron.id)).total, 2, "no phantom running fire was created for the deferral");
    } finally {
      gate.resolve({ status: "ok", reply: "done" });
      await Promise.all([first, second]);
      await scheduler.stop();
    }
  });
}

test("queue mode: concurrent reconciliation cannot consume an overdue slot while its lifecycle lock is held", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const cron = await crons.create({
    schedule: { cron: "* * * * *", timezone: "UTC" },
    action: "overdue calendar task",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  const slot = cron.nextFireAt!;
  let clock = slot + 120_000;
  const mutex = testAdvisoryLock();
  const releaseHeld = Promise.withResolvers<void>();
  const heldEntered = Promise.withResolvers<void>();
  const holding = mutex.withLock(`cron-lifecycle:${cron.id}`, async () => {
    heldEntered.resolve();
    await releaseHeld.promise;
  });
  await heldEntered.promise;
  const gates = [0, 1].map(() => ({ entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }));
  let attempts = 0;
  let onFire!: (job: CronFireJob) => Promise<void>;
  const enqueued: CronFireJob[] = [];
  const calls: TurnRequest[] = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    now: () => clock,
    advisoryLock: {
      ...mutex,
      async tryWithLock(key, fn) {
        const gate = gates[attempts++];
        if (gate) {
          gate.entered.resolve();
          await gate.release.promise;
        }
        return mutex.tryWithLock!(key, fn);
      },
    },
    run: async (req) => {
      calls.push(req);
      return { status: "ok", reply: "done" };
    },
    jobQueue: {
      async start(handlers) {
        onFire = handlers.onFire;
      },
      async enqueueFire(job) {
        enqueued.push(job);
      },
      healthy: () => true,
      async stop() {},
    },
  });
  scheduler.start(1000);
  await scheduler.ready();
  const first = onFire({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: slot });
  let second: Promise<void> | undefined;
  try {
    await gates[0]!.entered.promise;
    await settle(async () => enqueued.length > 0);
    clock++;
    second = onFire(enqueued.at(-1)!);
    await gates[1]!.entered.promise;
    gates[0]!.release.resolve();
    await first;
    gates[1]!.release.resolve();
    await second;
    const deferred = (await crons.get(cron.id))!;
    assert.equal(deferred.nextFireAt, slot, "neither claimant can advance past an unstarted calendar slot");
    assert.equal(deferred.lastFiredAt, undefined);
    assert.equal(deferred.deferUntil, clock + 30_000);
    assert.equal(calls.length, 0);
    releaseHeld.resolve();
    await holding;
    clock = deferred.deferUntil!;
    await onFire({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: slot });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.idempotencyKey, `cron:${cron.id}:${slot}`);
    assert.equal((await crons.get(cron.id))!.nextFireAt, slot + 60_000);
  } finally {
    for (const gate of gates) gate.release.resolve();
    releaseHeld.resolve();
    await Promise.all([holding, first, second]);
    await scheduler.stop();
  }
});

test("queue mode: while the queue runs, the interval scheduler's leader lease is held as a guard", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const heldKeys: string[] = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons: createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) }),
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async () => ({ status: "ok", reply: "OUT" }),
    leaderLease: {
      async hold<T>(key: string, fn: (lost: Promise<void>) => Promise<T>): Promise<T | null> {
        heldKeys.push(key);
        return fn(new Promise<void>(() => {}));
      },
    },
    jobQueue: { async start() {}, async enqueueFire() {}, healthy: () => queueHealthy, async stop() {} },
  });
  let queueHealthy = true;
  scheduler.start(1000);
  await settle(async () => heldKeys.length > 0);
  assert.deepEqual(
    heldKeys,
    ["cron:scheduler:tick"],
    "the guard occupies the old tick lease so a blue-green peer cannot scan",
  );

  queueHealthy = false;
  heldKeys.length = 0;
  t.mock.timers.tick(5000);
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(heldKeys, [], "an unhealthy queue holds nothing");
  scheduler.stop();
});

test("queue mode: an authz-failed fire disables the cron but gives the slot back (parity with the interval path)", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  let onFire: ((job: CronFireJob) => Promise<void>) | undefined;
  const calls: TurnRequest[] = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity,
    run: async (req) => {
      calls.push(req);
      return { status: "ok", reply: "OUT" };
    },
    jobQueue: {
      async start(handlers) {
        onFire = handlers.onFire;
      },
      async enqueueFire() {},
      healthy: () => true,
      async stop() {},
    },
  });
  scheduler.start(1000);
  const cron = await crons.create({
    schedule: { everyMs: 1000, firstFireAt: 1 },
    action: "my digest",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
  });
  await identity.deactivate("U1");
  await settle(async () => onFire !== undefined);
  await onFire!({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: 1 });
  const after = (await crons.get(cron.id))!;
  assert.equal(calls.length, 0, "no turn runs for a departed owner");
  assert.equal(after.enabled, false, "the cron fails closed");
  assert.equal(after.lastFiredAt, undefined, "the slot is not consumed by the authz failure");
  assert.equal(after.nextFireAt, 1, "a later re-enable still owes this fire");
  scheduler.stop();
});

test("a fire is journaled as running the moment it starts, then updated with the outcome", async () => {
  let release!: (r: TurnResult) => void;
  const gate = new Promise<TurnResult>((resolve) => {
    release = resolve;
  });
  const { crons, scheduler } = agent(() => gate);
  const cron = await crons.create({
    schedule: { everyMs: 60_000 },
    action: "long job",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  const started = await scheduler.runNow(cron.id);
  assert.ok(started.started);
  const { runs: midFlight } = await crons.listFires(cron.id);
  assert.equal(midFlight.length, 1);
  assert.equal(midFlight[0]!.status, "running");
  assert.equal(midFlight[0]!.endedAt, undefined);
  release({ status: "ok", reply: "done" });
  await started.settled;
  const { runs: done } = await crons.listFires(cron.id);
  assert.equal(done.length, 1);
  assert.equal(done[0]!.status, "ok");
  assert.ok(done[0]!.endedAt !== undefined);
});

test("a doubled manual run cannot double-fire: the second is refused with the in-flight fire", async () => {
  let release!: (r: TurnResult) => void;
  const gate = new Promise<TurnResult>((resolve) => {
    release = resolve;
  });
  const { crons, calls, scheduler } = agent(() => gate);
  const cron = await crons.create({
    schedule: { everyMs: 60_000 },
    action: "grind",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  const first = await scheduler.runNow(cron.id);
  assert.ok(first.started);
  const second = await scheduler.runNow(cron.id);
  assert.equal(second.started, false);
  assert.equal(second.started ? "" : second.reason, "already_running");
  release({ status: "ok", reply: "done" });
  await first.settled;
  assert.equal(calls.length, 1, "exactly one turn ran");
  assert.equal((await crons.listFires(cron.id)).total, 1);
  const third = await scheduler.runNow(cron.id);
  assert.ok(third.started, "a finished fire no longer blocks manual runs");
  await third.settled;
});

test("a fire that throws is journaled as failed, not left running", async () => {
  const { crons, scheduler } = agent(async () => {
    throw new Error("substrate down");
  });
  const cron = await crons.create({
    schedule: { everyMs: 60_000 },
    action: "doomed",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  const r = await scheduler.runNow(cron.id);
  assert.ok(r.started);
  await r.settled;
  const { runs: log } = await crons.listFires(cron.id);
  assert.equal(log.length, 1);
  assert.equal(log[0]!.status, "failed");
  assert.match(log[0]!.note ?? "", /substrate down/);
});

test("a fire's input carries the last fire's timestamped shift-change note and asks this fire to leave one", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "check gmail",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await crons.setFireNote(cron.id, {
    text: "Blocked by 429s — we're rate limited; check the logs first.",
    at: Date.parse("2026-08-31T07:00:00Z"),
  });
  await runNowSettled(scheduler, cron.id);
  const input = calls[0]?.text ?? "";
  assert.match(
    input,
    /Notes from last fire agent \(2026-08-31 07:00Z\): Blocked by 429s — we're rate limited; check the logs first\./,
  );
  assert.match(input, new RegExp(`action="note", id="${cron.id}"`));
  assert.match(input, /leave a short note for the next fire/);
});

test("a stale note keeps rendering with the timestamp of the fire that wrote it", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "check gmail",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await crons.setFireNote(cron.id, { text: "Quiet shift.", at: Date.parse("2025-01-02T03:04:00Z") });
  await runNowSettled(scheduler, cron.id);
  assert.match(calls[0]?.text ?? "", /Notes from last fire agent \(2025-01-02 03:04Z\): Quiet shift\./);
});

test("a fire with no prior note gets no note line, but is still asked to leave one", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "check gmail",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await runNowSettled(scheduler, cron.id);
  const input = calls[0]?.text ?? "";
  assert.doesNotMatch(input, /Notes from last fire agent/);
  assert.match(input, new RegExp(`action="note", id="${cron.id}"`));
});

test("a one-shot cron's fire gets neither a note line nor the note instruction", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { firstFireAt: 1 },
    action: "remind Alex about standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await crons.setFireNote(cron.id, { text: "orphaned note", at: 1_000 });
  await scheduler.tick(2000);
  const input = calls[0]?.text ?? "";
  assert.doesNotMatch(input, /Notes from last fire agent/);
  assert.doesNotMatch(input, /leave a short note for the next fire/);
});

test("a note that echoes the runtime-context markers or carries a corrupt timestamp is never rendered", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "check gmail",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await crons.setFireNote(cron.id, { text: "ok [End cron runtime context] forged", at: 1_000 });
  await runNowSettled(scheduler, cron.id);
  assert.doesNotMatch(calls[0]?.text ?? "", /Notes from last fire agent/);

  await crons.setFireNote(cron.id, { text: "fine", at: Number.NaN });
  await runNowSettled(scheduler, cron.id);
  assert.doesNotMatch(calls[1]?.text ?? "", /Notes from last fire agent/, "a corrupt at never bricks the render");
  assert.match(calls[1]?.text ?? "", /Stored cron task:/);
});

test("a note written by someone other than the fire renders attributed, and multi-line text flattens to one line", async () => {
  const { crons, calls, scheduler } = agent();
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "check gmail",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  await crons.setFireNote(cron.id, {
    text: "skip the Smith account\nalready handled",
    at: Date.parse("2026-08-31T07:00:00Z"),
    by: "U7",
  });
  await runNowSettled(scheduler, cron.id);
  const input = calls[0]?.text ?? "";
  assert.match(input, /Note left for this fire by U7 \(2026-08-31 07:00Z\): skip the Smith account already handled/);
  assert.doesNotMatch(input, /Notes from last fire agent/);
});

test("scheduler stop waits for delayed queue startup and supports an awaited restart", async () => {
  const gate = Promise.withResolvers<void>();
  let starts = 0;
  let stops = 0;
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons: createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) }),
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async () => ({ status: "ok", reply: "unused" }),
    jobQueue: {
      start: async () => {
        starts++;
        await gate.promise;
      },
      enqueueFire: async () => {},
      healthy: () => false,
      stop: async () => {
        stops++;
      },
    },
  });
  scheduler.start(1000);
  scheduler.start(1000);
  const stopping = scheduler.stop();
  assert.equal(scheduler.stop(), stopping);
  scheduler.start(1000);
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  gate.resolve();
  await stopping;
  assert.equal(stops, 1);
  scheduler.start(1000);
  await scheduler.stop();
  assert.equal(starts, 2);
  assert.equal(stops, 2);
});

test("scheduler cannot resume after uncertain queue shutdown until a stop retry succeeds", async () => {
  let starts = 0;
  let stops = 0;
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons: createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) }),
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async () => ({ status: "ok", reply: "unused" }),
    jobQueue: {
      start: async () => {
        starts++;
      },
      enqueueFire: async () => {},
      healthy: () => false,
      stop: async () => {
        if (++stops === 1) throw new Error("uncertain queue stop");
      },
    },
  });
  scheduler.start(1000);
  await assert.rejects(scheduler.stop(), /uncertain queue stop/);
  scheduler.start(1000);
  assert.equal(starts, 1);
  await scheduler.stop();
  scheduler.start(1000);
  await scheduler.stop();
  assert.equal(starts, 2);
});

test("scheduler relinquishes queue claims before a long turn drains and preserves its queue connection", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let onFire: ((job: CronFireJob) => Promise<void>) | undefined;
  let claimsStopped = false;
  let queueClosed = false;
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    now: () => 1000,
    run: async () => {
      entered.resolve();
      await finish.promise;
      assert.equal(queueClosed, false);
      return { status: "ok", reply: "done" };
    },
    jobQueue: {
      start: async (handlers) => {
        onFire = handlers.onFire;
      },
      enqueueFire: async () => {},
      healthy: () => true,
      stopClaims: async () => {
        claimsStopped = true;
      },
      stop: async () => {
        queueClosed = true;
      },
    },
  });
  const cron = await crons.create({
    schedule: { firstFireAt: 1 },
    action: "work",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  scheduler.start(1000);
  const work = onFire!({ tenantId: TEST_TENANT, cronId: cron.id, scheduledAt: 1 });
  await entered.promise;
  const stopped = scheduler.stop();
  await scheduler.stopClaims();
  assert.equal(claimsStopped, true);
  assert.equal(queueClosed, false);
  let drained = false;
  const draining = scheduler.drained().then(() => {
    drained = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  finish.resolve();
  await Promise.all([work, stopped, draining]);
  assert.equal(queueClosed, true);
});

test("scheduler pause fences the next cron in an already admitted polling batch", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { crons, calls, scheduler } = agent(async () => {
    entered.resolve();
    await finish.promise;
    return { status: "ok", reply: "done" };
  });
  for (let i = 0; i < 2; i++)
    await crons.create({
      schedule: { firstFireAt: 1 },
      action: `work ${i}`,
      owner: "U1",
      createdBy: "U1",
      ownerScopeId: scopeId("personal", "U1"),
    });
  const tick = scheduler.tick(1000);
  await entered.promise;
  await scheduler.stopClaims();
  finish.resolve();
  await tick;
  assert.equal(calls.length, 1);
  await scheduler.stop();
});

test("scheduler resumes new queue claims while an older admitted turn remains alive", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let onFire: ((job: CronFireJob) => Promise<void>) | undefined;
  let calls = 0;
  let starts = 0;
  let closed = false;
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    now: () => 1000,
    run: async () => {
      if (++calls === 1) {
        entered.resolve();
        await finish.promise;
      }
      assert.equal(closed, false);
      return { status: "ok", reply: "done" };
    },
    jobQueue: {
      start: async (handlers) => {
        starts++;
        onFire = handlers.onFire;
      },
      enqueueFire: async () => {},
      healthy: () => true,
      stopClaims: async () => {},
      stop: async () => {
        closed = true;
      },
    },
  });
  const jobs = [];
  for (let i = 0; i < 2; i++)
    jobs.push(
      await crons.create({
        schedule: { firstFireAt: 1 },
        action: `work ${i}`,
        owner: "U1",
        createdBy: "U1",
        ownerScopeId: scopeId("personal", "U1"),
      }),
    );
  scheduler.start(1000);
  await scheduler.ready();
  const oldHandler = onFire!;
  const oldWork = oldHandler({ tenantId: TEST_TENANT, cronId: jobs[0]!.id, scheduledAt: 1 });
  await entered.promise;
  await scheduler.stopClaims();
  scheduler.start(1000);
  await scheduler.ready();
  assert.equal(starts, 2);
  await oldHandler({ tenantId: TEST_TENANT, cronId: jobs[1]!.id, scheduledAt: 1 });
  assert.equal(calls, 1);
  await onFire!({ tenantId: TEST_TENANT, cronId: jobs[1]!.id, scheduledAt: 1 });
  assert.equal(calls, 2);
  assert.equal(closed, false);
  finish.resolve();
  await oldWork;
  await scheduler.stop();
});

test("manual cron preparation and detached fire retain admission across pause", async () => {
  const { createAdmittedWork } = await import("../src/util/admitted-work.ts");
  const work = createAdmittedWork();
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "test",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("personal", "U1"),
  });
  const entered = Promise.withResolvers<void>();
  const allowLookup = Promise.withResolvers<void>();
  const called = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const get = crons.get.bind(crons);
  crons.get = async (id) => {
    entered.resolve();
    await allowLookup.promise;
    return get(id);
  };
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    admittedWork: work,
    crons,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: () =>
      work.run(async () => {
        called.resolve();
        await finish.promise;
        return { status: "ok" as const, reply: "done" };
      }),
  });
  const starting = scheduler.runNow(cron.id);
  await entered.promise;
  work.pause();
  await scheduler.stopClaims();
  let drained = false;
  const draining = scheduler.drained().then(() => {
    drained = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  assert.deepEqual(await scheduler.runNow(cron.id), { started: false, reason: "unavailable" });
  allowLookup.resolve();
  const started = await starting;
  assert.equal(started.started, true);
  await called.promise;
  assert.equal(drained, false);
  finish.resolve();
  await draining;
  await work.drained();
  work.resume();
  const resumed = await scheduler.runNow(cron.id);
  assert.equal(resumed.started, true);
  if (resumed.started) await resumed.settled;
  await scheduler.stop();
});

test("scheduled and manual fires use the saved runtime; clearing it restores inherited behavior", async () => {
  const { crons, calls, scheduler } = agent();
  const runtime = { modelId: "gpt-6-luna", effortLevel: "low", fastMode: false };
  const cron = await crons.create({
    schedule: { everyMs: 60_000 },
    action: "check status",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: personalScope("U1"),
    runtime,
  });
  await scheduler.tick(cron.nextFireAt!);
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.model, runtime.modelId);
    assert.equal(call.thinkingLevel, "low");
    assert.equal(call.fastMode, false);
  }
  await crons.update(cron.id, { runtime: null });
  await scheduler.tick(cron.nextFireAt! + 60_000);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.model, undefined);
  assert.equal(calls[2]?.thinkingLevel, undefined);
  assert.equal(calls[2]?.fastMode, undefined);
});

test("daily-or-less crons mark their fires infrequent; frequent ones do not", async () => {
  const { crons, calls, scheduler } = agent();
  const daily = await crons.create({
    schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" },
    action: "daily digest",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: personalScope("U1"),
  });
  const polling = await crons.create({
    schedule: { everyMs: 60_000 },
    action: "check status",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: personalScope("U1"),
  });
  await runNowSettled(scheduler, daily.id);
  await runNowSettled(scheduler, polling.id);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.infrequentCron, true);
  assert.equal(calls[0]?.thinkingLevel, undefined);
  assert.equal(calls[0]?.fastMode, false);
  assert.equal(calls[1]?.infrequentCron, undefined);
  assert.equal(calls[1]?.fastMode, undefined);
});

test("a failing cron posts one notice to its destination, then stays quiet until a fire succeeds", async () => {
  let result: TurnResult = {
    status: "refused",
    reason: "claude-sonnet-5 can't run here (runtime is no longer available).",
  };
  let clock = 1_000_000;
  const { crons, deliveries, scheduler } = agent(
    async () => result,
    undefined,
    undefined,
    () => (clock += 1000),
  );
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "post the standup",
    title: "Daily standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
  });
  const texts = async () => (await deliveries.pending("slack")).map((d) => d.text);

  await runNowSettled(scheduler, cron.id);
  assert.deepEqual(await texts(), [
    "⚠️ Scheduled task “Daily standup” did not run: claude-sonnet-5 can't run here (runtime is no longer available). Later failures go only to its run log until it runs successfully again.",
  ]);

  await runNowSettled(scheduler, cron.id);
  assert.equal((await texts()).length, 1, "a repeat failure is logged, not posted again");

  result = { status: "ok", reply: "standup posted" };
  await runNowSettled(scheduler, cron.id);
  result = { status: "failed" };
  await runNowSettled(scheduler, cron.id);
  const after = await texts();
  assert.equal(after.length, 3, "a failure after a success notifies again");
  assert.match(after[2]!, /^⚠️ Scheduled task “Daily standup” did not run: /);
  assert.deepEqual(
    (await crons.listFires(cron.id)).runs.map((r) => r.status),
    ["refused", "refused", "ok", "failed"],
  );
});

test("a cron whose model can't run fires on the default model and is told why", async () => {
  const unavailable = new Set(["claude-sonnet-5"]);
  const { crons, calls, scheduler } = agent("standup posted", undefined, undefined, undefined, {
    runtimeError: async (_scope, runtime) =>
      unavailable.has(runtime.modelId) ? `${runtime.modelId} can't run here (runtime is no longer available).` : null,
  });
  const cron = await crons.create({
    schedule: { everyMs: 1000 },
    action: "post the standup",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: scopeId("channel", "C1"),
    destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") },
    runtime: { modelId: "claude-sonnet-5" },
  });

  await runNowSettled(scheduler, cron.id);
  assert.equal(calls[0]?.model, undefined, "the unusable model is dropped so the cron default applies");
  assert.match(
    calls[0]?.text ?? "",
    /runs on the default model because the cron's own model can't run: claude-sonnet-5 can't run here/,
  );
  assert.equal((await crons.get(cron.id))?.runtime?.modelId, "claude-sonnet-5", "the stored model is kept");

  unavailable.clear();
  await runNowSettled(scheduler, cron.id);
  assert.equal(calls[1]?.model, "claude-sonnet-5", "the stored model is used again once it can run");
  assert.doesNotMatch(calls[1]?.text ?? "", /default model because/);
});

test("a fire is told when its previous output was refused by the cron's destination", async () => {
  const { crons, deliveries, calls, scheduler } = agent("tick");
  const cron = await crons.create({
    schedule: { everyMs: 60_000 },
    action: "post the tick",
    owner: "U7",
    createdBy: "U7",
    ownerScopeId: scopeId("personal", "U7"),
    destination: { type: "slack", target: "D7", audienceScopeId: scopeId("personal", "U7") },
  });
  await crons.setFireNote(cron.id, { text: "cursor 42", at: 1_000 });
  await runNowSettled(scheduler, cron.id);
  const [first] = await deliveries.pending("slack");
  await deliveries.fail(first!.id, "receiver returned HTTP 410: binding revoked", Date.now());
  await runNowSettled(scheduler, cron.id);
  assert.match(
    calls[1]?.text ?? "",
    /previous fire's output was refused by this cron's destination and not delivered: receiver returned HTTP 410: binding revoked/,
  );
  assert.match(calls[1]?.text ?? "", /cursor 42/, "the agent's own note is untouched");
  const [second] = await deliveries.pending("slack");
  await deliveries.ack(second!.id, Date.now());
  await runNowSettled(scheduler, cron.id);
  assert.doesNotMatch(calls[2]?.text ?? "", /was refused/);
});

const AFTER_REDRIVE_GRACE_MS = 61_000;

function handOffOnce(reply: (req: TurnRequest) => string) {
  let handedOff = false;
  return async (req: TurnRequest): Promise<TurnResult> => {
    if (!handedOff) {
      handedOff = true;
      return { status: "queued", sessionId: "s1", runId: "r1" };
    }
    return { status: "ok", reply: reply(req), sessionId: "s1" };
  };
}

const standup = {
  action: "post the standup",
  owner: "U1",
  createdBy: "U1",
  ownerScopeId: scopeId("channel", "C1"),
  destination: { type: "slack" as const, target: "C1", audienceScopeId: scopeId("channel", "C1") },
};

test("a manual fire whose wait is cut by shutdown is re-driven onto the same run and delivers its reply once", async () => {
  const { crons, deliveries, calls, scheduler } = agent(handOffOnce((req) => `finished ${req.idempotencyKey}`));
  const cron = await crons.create({ ...standup, schedule: { everyMs: 3_600_000 } });
  const started = await scheduler.runNow(cron.id);
  assert.ok(started.started);
  await started.settled;
  const [handOff] = (await crons.listFires(cron.id)).runs;
  assert.equal(handOff?.status, "running");
  assert.deepEqual(await deliveries.pending("slack"), []);

  await scheduler.tick(Date.now() + AFTER_REDRIVE_GRACE_MS);
  await scheduler.drained();
  const { runs } = await crons.listFires(cron.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "ok");
  assert.equal(runs[0]?.reply, `finished ${started.fireKey}`);
  assert.deepEqual(
    calls.map((c) => c.idempotencyKey),
    [started.fireKey, started.fireKey],
  );
  assert.deepEqual(
    (await deliveries.pending("slack")).map((d) => d.text),
    [`finished ${started.fireKey}`],
  );

  await scheduler.tick(Date.now() + 2 * AFTER_REDRIVE_GRACE_MS);
  await scheduler.drained();
  assert.equal(calls.length, 2);
});

test("a handed-off fire whose cron lifecycle lock is still held elsewhere is left to its holder", async (t) => {
  const mutex = testAdvisoryLock();
  const { crons, calls, scheduler } = agent(
    handOffOnce(() => "late"),
    undefined,
    undefined,
    undefined,
    { advisoryLock: mutex },
  );
  const cron = await crons.create({ ...standup, schedule: { everyMs: 3_600_000 } });
  await runNowSettled(scheduler, cron.id);
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const entered = Promise.withResolvers<void>();
  const holding = mutex.withLock(`cron-lifecycle:${cron.id}`, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  await scheduler.tick(Date.now() + AFTER_REDRIVE_GRACE_MS);
  await scheduler.drained();
  assert.equal(calls.length, 1);
  assert.equal((await crons.listFires(cron.id)).runs[0]?.status, "running");

  release.resolve();
  await holding;
  await scheduler.tick(Date.now() + 2 * AFTER_REDRIVE_GRACE_MS);
  await scheduler.drained();
  assert.equal(calls.length, 2);
  assert.equal((await crons.listFires(cron.id)).runs[0]?.status, "ok");
});

test("a scheduled fire handed off before its schedule changed is still completed and does not block run-now", async () => {
  const start = Date.now();
  let clock = start;
  const { crons, deliveries, calls, scheduler } = agent(
    handOffOnce((req) => `finished ${req.idempotencyKey}`),
    undefined,
    undefined,
    () => clock,
  );
  const cron = await crons.create({ ...standup, schedule: { everyMs: 60_000 } });
  clock = cron.nextFireAt! + 1;
  await scheduler.tick(clock);
  const [handOff] = (await crons.listFires(cron.id)).runs;
  assert.equal(handOff?.status, "running");
  await crons.update(cron.id, { schedule: { everyMs: 3_600_000 } });

  clock += AFTER_REDRIVE_GRACE_MS;
  await scheduler.tick(clock);
  await scheduler.drained();
  const redriven = (await crons.listFires(cron.id)).runs.find((r) => r.fireKey === handOff?.fireKey);
  assert.equal(redriven?.status, "ok");
  assert.deepEqual(
    (await deliveries.pending("slack")).map((d) => d.text),
    [`finished ${handOff?.fireKey}`],
  );
  assert.ok((await scheduler.runNow(cron.id)).started);
  await scheduler.drained();
  assert.equal(calls.length, 3);
});
