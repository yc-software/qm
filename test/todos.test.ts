import assert from "node:assert/strict";
import test from "node:test";
import { createTodoService, type TodoProfile } from "../src/suggestions/todos.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createScheduler } from "../src/cron/scheduler.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { personalScope, scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";

const todos = ["deck", "invoice", "review"].map((id) => ({
  id,
  title: `Send the ${id}`,
  prompt: `Someone asked for the ${id} in #general.`,
  icon: "📌",
  source: "#general in Slack",
}));

function fixture() {
  let time = Date.now();
  let output = JSON.stringify(todos);
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const settled: Promise<void>[] = [];
  const scheduler = createScheduler({
    ...singleProcessDeps(),
    now: () => time,
    crons,
    deliveries: createMemoryDeliveryStore(),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    idempotency: createIdempotencyStore(testMap()),
    run: async (request) => {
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
    store: testMap<TodoProfile>(),
    sessions,
    crons,
    now: () => time,
    scheduler: {
      notifyChanged: (id: string) => scheduler.notifyChanged(id),
      runNow: async (id: string) => {
        const result = await scheduler.runNow(id);
        if (result.started) settled.push(result.settled);
        return result;
      },
    },
  };
  return {
    deps,
    service: createTodoService(deps),
    crons,
    settle: () => Promise.all(settled),
    advance: (ms: number) => void (time += ms),
    output: (value: string) => void (output = value),
  };
}

test("opening To-dos sets up one nightly job, serves its list, and refreshes once it goes stale", async () => {
  const f = fixture();
  assert.deepEqual(await f.service.get("alice", "America/New_York"), { todos: [], pending: true });
  await f.settle();
  const [cron] = await f.crons.list();
  assert.equal(cron!.ownerScopeId, personalScope("alice"));
  assert.equal(cron!.schedule.timezone, "America/New_York");
  assert.equal(typeof (await f.service.skipFire(cron!)), "string");
  f.advance(60_000);
  assert.deepEqual(await createTodoService(f.deps).get("alice"), { todos, pending: false });
  assert.equal(await f.service.skipFire(cron!), undefined);
  f.output("not json");
  f.advance(5 * 60 * 60_000);
  assert.deepEqual(await f.service.get("alice"), { todos, pending: true });
  await f.settle();
  assert.equal((await f.crons.list()).length, 1);
  assert.deepEqual((await f.service.get("alice")).todos, todos);
});

test("looking at someone's to-dos shows the last list without setting up, refreshing or counting as a visit", async () => {
  const f = fixture();
  assert.deepEqual(await f.service.peek("alice"), { todos: [], pending: false });
  assert.deepEqual([await f.crons.list(), await f.deps.store.get("alice")], [[], null]);
  await f.service.get("alice");
  await f.settle();
  await f.service.close("alice", "deck", "done");
  f.advance(5 * 60 * 60_000);
  const before = [await f.crons.list(), await f.deps.store.get("alice")];
  assert.deepEqual(await f.service.peek("alice"), { todos: todos.slice(1), pending: false });
  assert.deepEqual([await f.crons.list(), await f.deps.store.get("alice")], before);
});

test("an unedited nightly job picks up the current task when To-dos is opened", async () => {
  const f = fixture();
  await f.service.get("alice");
  await f.settle();
  const { id, action } = (await f.crons.list())[0]!;
  await f.crons.update(id, { action: "An older task" });
  await f.deps.store.merge("alice", { managedAction: "An older task" });
  await f.service.get("alice");
  assert.equal((await f.crons.get(id))!.action, action);
});

test("done and dismissed to-dos stay hidden and reach the next run's task, only for their owner", async () => {
  const f = fixture();
  await f.service.get("alice");
  await f.settle();
  assert.equal(await f.service.close("alice", "deck", "done"), true);
  assert.equal(await f.service.close("alice", "invoice", "dismissed"), true);
  assert.equal(await f.service.close("alice", "missing", "done"), false);
  assert.equal(await f.service.close("bob", "review", "done"), false);
  assert.deepEqual((await f.service.get("alice")).todos, [todos[2]]);
  const cron = (await f.crons.list()).find((candidate) => candidate.owner === "alice")!;
  assert.ok(
    cron.action!.includes(
      JSON.stringify([
        { title: "Send the deck", status: "done" },
        { title: "Send the invoice", status: "dismissed" },
      ]),
    ),
  );
  await f.crons.update(cron.id, { action: "My own task" });
  await f.service.close("alice", "review", "done");
  assert.equal((await f.crons.get(cron.id))!.action, "My own task");
});
