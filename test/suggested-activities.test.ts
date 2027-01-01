import assert from "node:assert/strict";
import test from "node:test";
import { createSuggestedActivityService, type SuggestedActivityProfile } from "../src/suggestions/activities.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createScheduler } from "../src/cron/scheduler.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { scopeId, type TurnRequest, personalScope } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";

const activities = ["app", "brief", "deck", "hire", "plan"].map((id) => ({
  id,
  title: `Build my ${id}`,
  prompt: "Help me with this project. ".repeat(40).trim(),
  icon: "🛠️",
}));

function fixture(used = true) {
  let time = Date.now();
  let output = JSON.stringify(activities);
  const store = testMap<SuggestedActivityProfile>();
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const deliveries = createMemoryDeliveryStore();
  const calls: TurnRequest[] = [];
  const settled: Promise<void>[] = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    now: () => time,
    crons,
    deliveries,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    idempotency: createIdempotencyStore(testMap()),
    run: async (request) => {
      calls.push(request);
      const scope = scopeId("personal", request.actor.externalId);
      const session = await sessions.getOrCreateByThread(
        request.conversation.threadRef,
        "dm",
        scope,
        undefined,
        "cron",
      );
      await sessions.append({ sessionId: session.id }, { kind: "AgentMessage", text: output });
      return { status: "ok", reply: output, sessionId: session.id };
    },
  });
  const deps = {
    store,
    sessions: used ? { ...sessions, personHasAuthoredTurns: async () => true } : sessions,
    crons,
    enabled: true,
    now: () => time,
    scheduler: {
      notifyChanged: (id: string) => scheduler.notifyChanged(id),
      runNow: async (...args: Parameters<typeof scheduler.runNow>) => {
        const result = await scheduler.runNow(...args);
        if (result.started) settled.push(result.settled);
        return result;
      },
    },
  };
  return {
    deps,
    service: createSuggestedActivityService(deps),
    calls,
    crons,
    sessions,
    store,
    deliveries,
    settle: () => Promise.all(settled),
    advance: (ms: number) => {
      time += ms;
    },
    output: (value: string) => {
      output = value;
    },
  };
}

test("normal personal cron produces durable suggestions without a notification destination", async () => {
  const f = fixture();
  const initial = await f.service.get(tenant, "alice", [], { timezone: "America/Los_Angeles" });
  assert.equal(initial.pending, true);
  await f.settle();
  const cron = (await f.crons.list())[0]!;
  assert.equal(cron.owner, "alice");
  assert.equal(cron.ownerScopeId, personalScope("alice"));
  assert.equal(cron.destination, undefined);
  assert.equal(cron.schedule.timezone, "America/Los_Angeles");
  assert.match(cron.schedule.cron!, /^\d+ 2 \* \* \*$/);
  assert.equal(f.calls[0]?.readOnly, undefined);
  assert.equal(f.calls[0]?.actor.externalId, "alice");
  assert.equal(f.calls[0]?.origin?.kind, "automation");
  assert.match(f.calls[0]!.text, /past conversations and unfinished work/);
  assert.deepEqual(await f.service.get(tenant, "alice", []), { activities, pending: false });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.deliveries.pending("slack"), []);
  const restarted = createSuggestedActivityService(f.deps);
  assert.deepEqual(await restarted.get(tenant, "alice", []), { activities, pending: false });
});

test("someone who has not sent QM a message gets the seeds and no generation job until they do", async () => {
  const f = fixture(false);
  const person = `newcomer-${Date.now()}`;
  const dm = await f.sessions.getOrCreateByThread(`web:${person}:first`, "dm", scopeId("personal", person));
  await f.sessions.append({ sessionId: dm.id }, { kind: "AgentMessage", text: "A delivery for you" });
  assert.deepEqual(await f.service.get(tenant, person, activities), { activities, pending: false });
  assert.deepEqual(await f.crons.list(), []);
  assert.equal(await f.store.get(person), null);
  await f.sessions.append({ sessionId: dm.id }, { kind: "UserMessage", text: "hi", author: person });
  assert.equal((await f.service.get(tenant, person, activities)).pending, true);
  await f.settle();
  const cron = (await f.crons.list())[0]!;
  assert.equal(cron.owner, person);
  assert.ok(cron.action!.includes('[{"id":"app","title":"Build my app"}'));
  assert.ok(!cron.action!.includes("Help me with this project."));
  const speaker = `speaker-${Date.now()}`;
  const channel = await f.sessions.getOrCreateByThread(`slack:C1:${speaker}`, "channel", scopeId("channel", "C1"));
  await f.sessions.addParticipant(channel.id, speaker);
  assert.equal((await f.service.get(tenant, speaker, activities)).pending, false);
  await f.sessions.append({ sessionId: channel.id }, { kind: "UserMessage", text: "hey", author: speaker });
  assert.equal((await f.service.get(tenant, speaker, activities)).pending, true);
});

test("concurrent enrollment shares one cron and one first run", async () => {
  const f = fixture();
  await Promise.all([
    f.service.get(tenant, "alice", []),
    createSuggestedActivityService(f.deps).get(tenant, "alice", []),
  ]);
  await f.settle();
  assert.equal((await f.crons.list()).length, 1);
  assert.equal(f.calls.length, 1);
});

test("each principal has an independent cron and unavailable or invalid results use seeds", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  f.output("not valid JSON");
  await f.service.get(tenant, "bob", []);
  await f.settle();
  assert.equal((await f.crons.list()).length, 2);
  assert.deepEqual(await f.service.get(tenant, "bob", activities), { activities, pending: false });
  const alice = (await f.store.get("alice"))!;
  const fire = (await f.crons.listFires(alice.cronId!)).runs[0]!;
  await f.sessions.deleteSession(fire.sessionId!);
  assert.deepEqual(await f.service.get(tenant, "alice", []), { activities: [], pending: false });
});

test("opening a new session refreshes stale suggestions; fresh ones are served as-is", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  f.advance(60 * 60_000);
  assert.deepEqual(await f.service.get(tenant, "alice", []), { activities, pending: false });
  assert.equal(f.calls.length, 1);
  f.advance(4 * 60 * 60_000);
  assert.deepEqual(await f.service.get(tenant, "alice", []), { activities, pending: true });
  await f.settle();
  assert.equal(f.calls.length, 2);
});

test("the nightly fire skips when no new session was opened since the last refresh (polls do not count) or the feature is off", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  const cron = (await f.crons.list())[0]!;
  assert.equal(await f.service.skipFire(cron), "no new sessions opened since the last refresh");
  f.advance(60_000);
  await f.service.get(tenant, "alice", [], { poll: true });
  assert.equal(await f.service.skipFire(cron), "no new sessions opened since the last refresh");
  f.advance(60_000);
  await f.service.get(tenant, "alice", []);
  assert.equal(await f.service.skipFire(cron), undefined);
  assert.equal(
    await createSuggestedActivityService({ ...f.deps, enabled: false }).skipFire(cron),
    "suggested activities are turned off",
  );
  assert.equal(await f.service.skipFire({ ...cron, id: "someone-elses" }), undefined);
});

test("invalid first results retry after cooldown without creating another cron", async () => {
  const f = fixture();
  f.output("invalid");
  await f.service.get(tenant, "alice", []);
  await f.settle();
  assert.equal((await f.service.get(tenant, "alice", [])).pending, false);
  assert.equal(f.calls.length, 1);
  f.advance(4 * 60 * 60_000);
  f.output(JSON.stringify(activities));
  assert.equal((await f.service.get(tenant, "alice", [])).pending, true);
  await f.settle();
  assert.equal(f.calls.length, 2);
  assert.equal((await f.crons.list()).length, 1);
  assert.deepEqual((await f.service.get(tenant, "alice", [])).activities, activities);
});

test("guidance updates managed task text while preserving user edits", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  const id = (await f.crons.list())[0]!.id;
  await createSuggestedActivityService({ ...f.deps, context: "Acme team guidance" }).get(tenant, "alice", []);
  assert.match((await f.crons.get(id))!.action!, /Acme team guidance/);
  await f.crons.update(id, { action: "My custom research task" });
  await createSuggestedActivityService({ ...f.deps, context: "Changed guidance" }).get(tenant, "alice", []);
  assert.equal((await f.crons.get(id))!.action, "My custom research task");
});

test("a task edited and later reverted to the standard instructions is managed again", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  const id = (await f.crons.list())[0]!.id;
  const standard = (await f.crons.get(id))!.action!;
  await f.crons.update(id, { action: "My custom research task" });
  const service = createSuggestedActivityService({ ...f.deps, context: "Changed guidance" });
  await service.get(tenant, "alice", []);
  assert.equal((await f.crons.get(id))!.action, "My custom research task");
  await f.crons.update(id, { action: standard.replace("No special deployment context.", "Older guidance") });
  await service.get(tenant, "alice", []);
  assert.match((await f.crons.get(id))!.action!, /Changed guidance/);
  await service.dismiss("alice", "brief");
  const action = (await f.crons.get(id))!.action!;
  assert.ok(action.includes(JSON.stringify(["Build my brief"])));
  assert.equal((await f.store.get("alice"))!.managedAction, action);
});

test("old valid results are returned while a newer refresh is running", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  const id = (await f.crons.list())[0]!.id;
  await f.crons.beginFire(id, {
    fireKey: "new-fire",
    threadRef: "new-thread",
    firedAt: Date.now() + 1000,
    status: "running",
  });
  assert.deepEqual(await f.service.get(tenant, "alice", []), { activities, pending: true });
});

test("the newest valid run wins over older ones", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  const newer = activities.map((activity) => ({ ...activity, title: `${activity.title} today` }));
  f.output(JSON.stringify(newer));
  f.advance(5);
  await f.deps.scheduler.runNow((await f.crons.list())[0]!.id);
  await f.settle();
  assert.deepEqual(await f.service.get(tenant, "alice", []), { activities: newer, pending: false });
});

test("fire results cannot point at another personal scope or an unrelated thread", async () => {
  for (const foreignScope of [true, false]) {
    const f = fixture();
    f.output("invalid");
    await f.service.get(tenant, "alice", []);
    await f.settle();
    const cron = (await f.crons.list())[0]!;
    const original = (await f.crons.listFires(cron.id)).runs[0]!;
    const scope = scopeId("personal", foreignScope ? "bob" : "alice");
    const session = await f.sessions.getOrCreateByThread("other-thread", "dm", scope, undefined, "cron");
    const writer = { sessionId: session.id };
    await f.sessions.append(writer, { kind: "AgentMessage", text: JSON.stringify(activities) });
    await f.crons.recordFire(cron.id, {
      ...original,
      firedAt: original.firedAt + 1000,
      status: "ok",
      sessionId: session.id,
      threadRef: foreignScope ? session.threadRef : "unrelated-fire-thread",
    });
    assert.deepEqual(await f.service.get(tenant, "alice", []), { activities: [], pending: false });
  }
});

test("dismissed suggestions stay hidden across restarts, leave the reserve, and reach the next run's task", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  assert.equal(await f.service.dismiss("alice", "brief"), true);
  assert.equal(await f.service.dismiss("alice", "missing"), false);
  assert.equal(await f.service.dismiss("bob", "brief"), false);
  const remaining = activities.filter((activity) => activity.id !== "brief");
  assert.deepEqual(await createSuggestedActivityService(f.deps).get(tenant, "alice", []), {
    activities: remaining,
    pending: false,
  });
  assert.deepEqual((await f.service.get(tenant, "bob", [])).activities, []);
  const cron = (await f.crons.list()).find((candidate) => candidate.owner === "alice")!;
  assert.ok(cron.action!.includes(JSON.stringify(["Build my brief"])));
  await f.crons.update(cron.id, { action: "My custom research task" });
  await f.service.dismiss("alice", "deck");
  assert.equal((await f.crons.get(cron.id))!.action, "My custom research task");
});

test("dismissed fallback seeds are hidden too", async () => {
  const f = fixture();
  f.output("invalid");
  await f.service.get(tenant, "alice", activities);
  await f.settle();
  assert.equal(await f.service.dismiss("alice", "app"), true);
  assert.deepEqual((await f.service.get(tenant, "alice", activities)).activities, activities.slice(1));
});

test("a refresh runs once per batch of dismissals and never while a run is in flight", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  const cron = (await f.crons.list())[0]!;
  f.advance(60_000);
  assert.equal((await f.service.get(tenant, "alice", [], { poll: true, refresh: true })).pending, false);
  await f.service.dismiss("alice", "app");
  f.advance(1_000);
  await f.service.dismiss("alice", "brief");
  f.advance(1_000);
  const fresh = activities.map((activity) => ({ ...activity, id: `${activity.id}-next` }));
  f.output(JSON.stringify(fresh));
  const results = await Promise.all([
    f.service.get(tenant, "alice", [], { poll: true, refresh: true }),
    f.service.get(tenant, "alice", [], { poll: true, refresh: true }),
  ]);
  assert.deepEqual(
    results.map((result) => result.pending || result.activities[0]?.id === "app-next"),
    [true, true],
  );
  await f.settle();
  assert.equal(f.calls.length, 2);
  f.advance(1_000);
  assert.deepEqual(await f.service.get(tenant, "alice", [], { poll: true, refresh: true }), {
    activities: fresh,
    pending: false,
  });
  await f.service.dismiss("alice", "app-next");
  f.advance(1_000);
  await f.crons.beginFire(cron.id, { fireKey: "in-flight", threadRef: "in-flight", firedAt: 0, status: "running" });
  assert.equal((await f.service.get(tenant, "alice", [], { poll: true, refresh: true })).pending, true);
  await f.settle();
  assert.equal(f.calls.length, 2);
});

test("a slow dismissal refresh cannot duplicate a fire that finished after it read the history", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  f.advance(1_000);
  await f.service.dismiss("alice", "app");
  const slow = createSuggestedActivityService({
    ...f.deps,
    crons: {
      ...f.crons,
      async listFires(...args) {
        const history = await f.crons.listFires(...args);
        await f.service.get(tenant, "alice", []);
        await f.settle();
        return history;
      },
    },
  });
  assert.equal((await slow.get(tenant, "alice", [])).pending, true);
  await f.settle();
  assert.equal(f.calls.length, 2);
  assert.equal((await f.service.get(tenant, "alice", [], { poll: true })).pending, false);
});

test("a task edited to ask for three suggestions still has its results served", async () => {
  const f = fixture();
  f.output(JSON.stringify(activities.slice(0, 3)));
  await f.service.get(tenant, "alice", []);
  await f.settle();
  assert.deepEqual(await f.service.get(tenant, "alice", []), { activities: activities.slice(0, 3), pending: false });
  f.advance(5_000);
  f.output(JSON.stringify(activities.slice(0, 2)));
  await f.deps.scheduler.runNow((await f.crons.list())[0]!.id);
  await f.settle();
  assert.deepEqual((await f.service.get(tenant, "alice", [])).activities, activities.slice(0, 3));
});

test("opening a new chat after dismissals that never sent a refresh starts the run; plain polls do not", async () => {
  const f = fixture();
  await f.service.get(tenant, "alice", []);
  await f.settle();
  f.advance(1_000);
  await f.service.dismiss("alice", "app");
  f.advance(1_000);
  assert.equal((await f.service.get(tenant, "alice", [], { poll: true })).pending, false);
  assert.equal((await f.service.get(tenant, "alice", [])).pending, true);
  await f.settle();
  assert.equal(f.calls.length, 2);
});
