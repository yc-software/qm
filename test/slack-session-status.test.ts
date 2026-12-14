import assert from "node:assert/strict";
import { test } from "node:test";
import { createNoopLeaderLease } from "../src/persistence/leader-lease.ts";
import { createSessionWork } from "../src/sessions/session-work.ts";
import {
  createSlackSessionStatus,
  registerSessionStatusActions,
  type SlackSessionStatusState,
} from "../src/slack/session-status.ts";
import { createSlackCoreClient, type SlackCoreClientDeps } from "../src/api/slack-core-client.ts";
import { createTurnStream } from "../src/runs/turn-stream.ts";
import type { ProcessRecord } from "../src/processes/process-registry.ts";
import type { Session, WornPersona } from "../src/types.ts";
import type { Monitor } from "../src/triggers/types.ts";
import { isTerminal, type Run } from "../src/runs/run-store.ts";
import { testMap } from "./support/test-database.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ACK = {
  text: "On it.",
  blocks: [
    { type: "section", text: { type: "mrkdwn", text: "On it." } },
    { type: "context", elements: [{ type: "mrkdwn", text: "From Cron Doctor" }] },
  ],
};

function fixture() {
  let at = 1_000;
  let persona: WornPersona | null = null;
  const store = testMap<SlackSessionStatusState>();
  const records = new Map<string, Run>();
  const jobs: ProcessRecord[] = [];
  const watches: Monitor[] = [];
  const children: Session[] = [];
  const purposes = new Map<string, string>();
  const unreturned = new Set<string>();
  const outbox: Array<{ provenance?: { sourceThreadRef: string } }> = [];
  const deleted: string[] = [];
  const runs = {
    get: async (id: string) => records.get(id) ?? null,
    inFlightForThread: async (threadRef: string) =>
      [...records.values()].filter((run) => run.sessionId === threadRef && !isTerminal(run.status)),
    activeForThreads: async (threadRefs: readonly string[]) =>
      new Map(
        [...records.values()]
          .filter((run) => threadRefs.includes(run.sessionId) && !isTerminal(run.status))
          .map((run) => [run.sessionId, run]),
      ),
    pendingReturns: async (_limit?: number, _after?: string, threadRefs: readonly string[] = []) =>
      [...records.values()].filter(
        (run) => unreturned.has(run.id) && isTerminal(run.status) && threadRefs.includes(run.sessionId),
      ),
  };
  const cards: Array<{ method: string; args: Record<string, unknown> }> = [];
  const client = {
    apiCall: async (method: string, args: Record<string, unknown>) => {
      assert.ok(["chat.postMessage", "chat.update", "chat.delete"].includes(method));
      if (method === "chat.delete") {
        deleted.push(String(args.ts));
        return {};
      }
      cards.push({ method, args });
      return { ts: method === "chat.update" ? String(args.ts) : `card.${cards.length}` };
    },
  };
  const work = createSessionWork(
    {
      runs,
      processes: {
        liveByScope: async (scope) =>
          jobs.filter((job) => job.scopeId === scope && job.status === "running" && job.expiresAt > at),
      },
      monitors: { ownedBy: async (scope) => watches.filter((watch) => watch.ownerScopeId === scope) },
      deliveries: {
        pending: async (_type, thread) => outbox.filter((d) => d.provenance?.sourceThreadRef === thread) as never,
      },
      sessions: {
        getByThread: async (threadRef) =>
          threadRef === "ch:C1:1.0" ? ({ id: "canonical-uuid", scopeId: "channel:C1" } as Session) : null,
        childrenOf: async (id) => children.filter((child) => child.parentSessionId === id),
        descendantsOf: async (rootIds) => {
          const found: Array<{ id: string; rootId: string; threadRef: string }> = [];
          const walk = (rootId: string, parentId: string) => {
            for (const child of children.filter((c) => c.parentSessionId === parentId)) {
              found.push({ id: child.id, rootId, threadRef: child.threadRef });
              walk(rootId, child.id);
            }
          };
          for (const rootId of rootIds) walk(rootId, rootId);
          return found;
        },
        latestToolSteps: async (ids) =>
          new Map(
            ids.flatMap((id) => {
              const purpose = purposes.get(id);
              return purpose ? [[id.toLowerCase(), { tool: "execute", at, purpose }]] : [];
            }),
          ),
      },
    },
    () => at,
  );
  const manager = (rows = store, chatWebUrl = "https://qm.example.test/web-ui/") =>
    createSlackSessionStatus(rows, createNoopLeaderLease(), runs, () => at, {
      work,
      chatWebUrl,
      persona: () => persona,
    });
  const status = manager();
  const add = (id: string) => {
    const run = {
      id,
      sessionId: "ch:C1:1.0",
      createdAt: at,
      status: "running",
      leaseExpiresAt: Number.MAX_SAFE_INTEGER,
      deliveryState: { replying: true },
      request: { conversation: { kind: "channel", channelRef: "C1", threadRef: "ch:C1:1.0" }, actor: { id: "U1" } },
    } as Run;
    records.set(id, run);
    return run;
  };
  const background = (sessionRef = "ch:C1:1.0") => {
    const job: ProcessRecord = {
      processId: "p1",
      scopeId: "channel:C1",
      kind: "background",
      command: "secret-command",
      startedAt: at,
      expiresAt: at + 3_600_000,
      status: "running",
      sessionRef,
    };
    jobs.push(job);
    return job;
  };
  const watch = (threadRef = "ch:C1:1.0") => {
    const monitor = {
      id: "m1",
      ownerScopeId: "channel:C1",
      processId: "p1",
      command: "secret-command",
      instructions: "secret-instructions",
      enabled: true,
      expiresAt: at + 3_600_000,
      threadRef,
    } as Monitor;
    watches.push(monitor);
    return monitor;
  };
  const subagent = (id: string, title: string, scope = "channel:C1", parentSessionId = "canonical-uuid") => {
    const child = { id, title, scopeId: scope, threadRef: `sub:${id}`, parentSessionId } as Session;
    children.push(child);
    const run = add(`${id}-run`);
    run.sessionId = child.threadRef;
    return run;
  };
  return {
    store,
    records,
    purposes,
    unreturned,
    outbox,
    deleted,
    work,
    subagent,
    runs,
    cards,
    client,
    manager,
    status,
    ride: status.card(client, "T1:B1", "C1", "1.0"),
    wear: (worn: WornPersona) => {
      persona = worn;
    },
    add,
    background,
    watch,
    start: async (id: string, account = "T1:B1") => {
      await status.start(client, account, id, "C1", "1.0");
      at += 15_000;
      await status.reconcile(client, account);
    },
    reconcile: () => status.reconcile(client, "T1:B1"),
    card: () => cards.at(-1)!.args.blocks as Array<Record<string, unknown>>,
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

test("cards require a reply thread and non-private engagement", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.status.start(f.client, "T1:B1", run.id, "D1");
  run.deliveryState = null;
  await f.start(run.id);
  run.deliveryState = { replying: true };
  run.request.privateSessionMessage = true;
  await f.start(run.id);
  assert.deepEqual(f.cards, []);
  assert.deepEqual(await f.store.all(), []);
});

test("concurrent starts share one card, terminal runs cannot clear active work, and later work gets a fresh card", async () => {
  const f = fixture();
  const old = f.add("old");
  const next = f.add("next");
  await Promise.all([f.start(old.id), f.start(next.id), f.start(old.id)]);
  const posts = () => f.cards.filter((call) => call.method === "chat.postMessage").length;
  assert.equal(posts(), 1);
  old.status = "done";
  await f.reconcile();
  await f.start(old.id);
  assert.equal(posts(), 1);
  next.status = "failed";
  await f.reconcile();
  assert.deepEqual(f.deleted, ["card.1"]);
  assert.deepEqual(await f.store.all(), []);
  const oldCard = f.card()[0]?.task_id;
  f.add("later");
  await f.start("later");
  assert.equal(f.cards.at(-1)?.method, "chat.postMessage");
  assert.notEqual(f.card()[0]?.task_id, oldCard);
});

test("restart preserves card identity and pending or expired-lease work is waiting, not working", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  const restarted = f.manager();
  await restarted.reconcile(f.client, "T1:B1");
  assert.equal(f.cards.length, 1);
  run.leaseExpiresAt = 0;
  await restarted.reconcile(f.client, "T1:B1");
  assert.deepEqual([f.card()[0]?.title, controls(f.card())], ["Queued", CONTROLS]);
  run.status = "pending";
  await restarted.reconcile(f.client, "T1:B1");
  assert.equal(f.cards.length, 2);
  run.status = "running";
  run.leaseExpiresAt = Number.MAX_SAFE_INTEGER;
  await restarted.reconcile(f.client, "T1:B1");
  assert.equal(f.card()[0]?.title, "Thinking it through");
  assert.ok(f.cards.slice(1).every((call) => call.args.ts === "card.1"));
});

test("background lifecycle survives restart, links to the web conversation from the start, and vanishes at the end", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  assert.equal(f.card().length, 2);
  assert.deepEqual(controls(f.card()), CONTROLS);
  const job = f.background();
  run.status = "done";
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Background job");
  const monitor = f.watch();
  await f.manager().reconcile(f.client, "T1:B1");
  assert.equal(f.card()[0]?.title, "Watching for updates");
  assert.deepEqual(controls(f.card()), CONTROLS);
  f.advance(290_000);
  const wake = f.add("wake");
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Thinking it through");
  assert.equal((await f.store.all())[0]?.startedAt, 1_000);
  wake.status = "done";
  job.status = "exited";
  monitor.enabled = false;
  await f.reconcile();
  assert.deepEqual(f.deleted, ["card.1"]);
  assert.deepEqual(await f.store.all(), []);
  assert.equal(f.cards.filter((call) => call.method === "chat.postMessage").length, 1);
  assert.ok(!JSON.stringify(f.cards).includes("secret-"));
});

const STOP = ["Stop", "r1"];
const CONTROLS = [["Open in QM", "https://qm.example.test/web-ui/s/canonical-uuid"], STOP];
const controls = (blocks: Array<Record<string, unknown>>) =>
  (blocks.find((block) => block.type === "actions")?.elements as Array<Record<string, any>> | undefined)?.map(
    (button) => [button.text.text, button.url ?? button.value],
  );
const line = (block: Record<string, unknown> | undefined) =>
  (block?.details as { elements: Array<{ elements: unknown[] }> } | undefined)?.elements[0]?.elements;

test("the card shows the latest step without an emoji and vanishes once the reply has landed", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.status.start(f.client, "T1:B1", run.id, "C1", "1.0");
  assert.deepEqual(f.cards, []);
  f.advance(30_000);
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Thinking it through");
  assert.deepEqual(controls(f.card()), CONTROLS);
  f.purposes.set("r1", "Reading status implementation");
  f.advance(51_000);
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Reading status implementation");
  assert.deepEqual([line(f.card()[0]), controls(f.card())], [[{ type: "text", text: "1m" }], CONTROLS]);
  const posts = f.cards.length;
  await f.reconcile();
  assert.equal(f.cards.length, posts);
  const job = f.background();
  job.purpose = "Waiting on CI";
  run.status = "done";
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Waiting on CI");
  assert.deepEqual([line(f.card()[0]), controls(f.card())], [[{ type: "text", text: "1m" }], CONTROLS]);
  job.status = "exited";
  f.outbox.push({ provenance: { sourceThreadRef: "ch:C1:1.0" } }, { provenance: { sourceThreadRef: "ch:C1:9.0" } });
  const shown = f.cards.length;
  await f.reconcile();
  assert.equal(f.cards.length, shown);
  assert.deepEqual(f.deleted, []);
  f.outbox.splice(0, 1);
  await f.reconcile();
  assert.deepEqual(f.deleted, ["card.1"]);
  assert.deepEqual(await f.store.all(), []);
});

test("a message QM posts carries the card after fifteen quiet seconds and gets its own content back", async () => {
  const f = fixture();
  const run = f.add("r1");
  run.deliveryState = null;
  await f.ride.posted(ACK, "ack.1", run.id);
  f.advance(14_999);
  await f.reconcile();
  assert.equal(f.cards.length, 0);
  f.advance(1);
  await f.reconcile();
  assert.deepEqual(
    f.cards.map((call) => [call.method, call.args.ts, call.args.text]),
    [["chat.update", "ack.1", "On it."]],
  );
  assert.deepEqual([f.card().slice(0, 2), f.card()[2]?.type], [ACK.blocks, "task_card"]);
  await f.ride.posted({ text: "Done." }, "answer.1", run.id);
  assert.deepEqual(f.cards.at(-1)?.args, { channel: "C1", ts: "ack.1", text: "On it.", blocks: ACK.blocks });
  run.status = "done";
  await f.reconcile();
  assert.deepEqual([f.cards.length, f.deleted, await f.store.all()], [2, [], []]);
});

test("a plain-text message shows as a section above the card and returns to plain text", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.ride.posted({ text: "On it." }, "ack.1", run.id);
  f.advance(15_000);
  await f.reconcile();
  assert.deepEqual([f.card()[0], f.card()[1]?.type], [ACK.blocks[0], "task_card"]);
  run.status = "done";
  await f.reconcile();
  assert.deepEqual(f.card(), []);
});

test("with no message the card stands alone under the persona, and a message that follows takes its place", async () => {
  const f = fixture();
  f.wear({ id: "p1", name: "Cron Doctor" });
  const run = f.add("r1");
  await f.start(run.id);
  assert.deepEqual([f.cards[0]?.method, f.cards[0]?.args.username], ["chat.postMessage", "Cron Doctor"]);
  await f.ride.posted(ACK, "ack.1", run.id);
  assert.deepEqual([f.deleted, f.cards.length], [["card.1"], 1]);
  f.advance(15_000);
  await f.reconcile();
  assert.deepEqual(
    [f.cards.at(-1)?.method, f.cards.at(-1)?.args.ts, f.card().map((block) => block.type)],
    ["chat.update", "ack.1", ["section", "context", "task_card", "actions"]],
  );
});

test("the card a persona's own Slack app posts keeps that app's name, whatever started the turn", async () => {
  const f = fixture();
  f.wear({ id: "p1", name: "Cron Doctor" });
  const run = f.add("r1");
  Object.assign(f.client, { personaId: "p1" });
  await f.start(run.id);
  assert.deepEqual([f.cards[0]?.method, f.cards[0]?.args.username], ["chat.postMessage", undefined]);
});

test("a message released before another writer rewrites it is never written to again", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.ride.posted(ACK, "ack.1", run.id);
  f.advance(15_000);
  await f.reconcile();
  await f.ride.release("another.message");
  assert.equal((await f.store.all())[0]?.cardTs, "ack.1");
  await f.ride.release("ack.1");
  assert.deepEqual([f.cards.at(-1)?.method, f.card().length], ["chat.postMessage", 2]);
  run.status = "done";
  await f.reconcile();
  assert.deepEqual([f.cards.filter((call) => call.args.ts === "ack.1").length, f.deleted], [1, ["card.2"]]);
});

test("without a web URL the details line is the plain-text state", async () => {
  const f = fixture();
  await f.start(f.add("r1").id);
  f.advance(60_000);
  await f.manager(f.store, "").reconcile(f.client, "T1:B1");
  assert.deepEqual([line(f.card()[0]), controls(f.card())], [[{ type: "text", text: "Working on it · 1m" }], [STOP]]);
});

test("work that ends before the card is due posts nothing", async () => {
  const f = fixture();
  const quick = f.add("quick");
  quick.sessionId = "ch:C1:2.0";
  await f.status.start(f.client, "T1:B1", quick.id, "C1", "2.0");
  quick.status = "done";
  f.advance(30_000);
  await f.reconcile();
  assert.ok(f.cards.every((call) => call.args.thread_ts !== "2.0"));
  assert.ok((await f.store.all()).every((row) => row.threadTs !== "2.0"));
});

test("running subagents keep one flat card titled with their latest step", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  const child = f.subagent("c1", "Slack status card personality");
  f.purposes.set(child.id, "Reading Slack docs");
  f.subagent("c2", "Elsewhere", "channel:other");
  run.status = "done";
  await f.reconcile();
  assert.equal(f.card().length, 2);
  assert.equal(f.card()[0]?.type, "task_card");
  assert.equal(f.card()[0]?.title, "Reading Slack docs");
  assert.deepEqual(controls(f.card()), CONTROLS);
  f.purposes.set(child.id, "PR checks for the card");
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "PR checks for the card");
  child.status = "done";
  const job = f.background("sub:c1");
  job.purpose = "Waiting on CI";
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Waiting on CI");
  const watch = f.watch("sub:c1");
  watch.purpose = "Watching the deploy";
  job.status = "exited";
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Watching the deploy");
  watch.enabled = false;
  await f.reconcile();
  assert.deepEqual(f.deleted, ["card.1"]);
});

test("a turn that hands work to a subagent and finishes before the card starts still gets a card while that work runs", async () => {
  const f = fixture();
  const run = f.add("r1");
  run.status = "done";
  const child = f.subagent("c1", "Worker");
  child.status = "done";
  const job = f.background("sub:c1");
  job.purpose = "Waiting on CI";
  await f.start(run.id);
  assert.equal(f.card()[0]?.title, "Waiting on CI");
  job.status = "exited";
  await f.reconcile();
  assert.deepEqual(f.deleted, ["card.1"]);
  const quick = f.add("quick");
  quick.status = "done";
  await f.start(quick.id);
  assert.deepEqual(await f.store.all(), []);
});

test("a finished subagent whose result has not reached the parent yet keeps the card working", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  const child = f.subagent("c1", "Worker");
  child.status = "done";
  f.unreturned.add(child.id);
  run.status = "done";
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Wrapping up");
  assert.equal(f.card()[0]?.status, "in_progress");
  f.unreturned.delete(child.id);
  await f.reconcile();
  assert.deepEqual(f.deleted, ["card.1"]);
});

test("a busy grandchild's step titles the card", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  const child = f.subagent("c1", "Coordinator");
  child.status = "done";
  const grandchild = f.subagent("g1", "Worker", "channel:C1", "c1");
  f.purposes.set(grandchild.id, "Running the test suite");
  run.status = "done";
  await f.reconcile();
  assert.equal(f.card().length, 2);
  assert.equal(f.card()[0]?.title, "Running the test suite");
});

test("an unchanged live card costs no store writes or Slack calls per sweep", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  let writes = 0;
  const counted = {
    ...f.store,
    update: (...args: Parameters<typeof f.store.update>) => {
      writes++;
      return f.store.update(...args);
    },
  };
  const status = f.manager(counted);
  const calls = f.cards.length;
  await status.reconcile(f.client, "T1:B1");
  await status.reconcile(f.client, "T1:B1");
  assert.equal(writes, 0);
  assert.equal(f.cards.length, calls);
  f.purposes.set("r1", "Reading files");
  await f.reconcile();
  assert.equal(f.card()[0]?.title, "Reading files");
});

test("unrelated, expired, disabled and private work never keeps a card active", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  f.background("other-thread");
  f.background().scopeId = "channel:other";
  f.background().kind = "dev-server";
  f.background().expiresAt = 0;
  f.watch("other-thread");
  f.watch().ownerScopeId = "channel:other";
  f.watch().enabled = false;
  f.watch().expiresAt = 0;
  f.add("private").request.privateSessionMessage = true;
  f.add("other").sessionId = "other-thread";
  run.status = "done";
  await f.reconcile();
  assert.deepEqual(f.deleted, ["card.1"]);
});

test("transient failures retry the same card after restart; inaccessible threads retire", async () => {
  const f = fixture();
  const run = f.add("r1");
  await f.start(run.id);
  const call = f.client.apiCall;
  f.client.apiCall = async () => {
    throw new Error("timeout");
  };
  run.status = "done";
  await f.reconcile();
  assert.equal((await f.store.all()).length, 1);
  f.client.apiCall = call;
  await f.manager().reconcile(f.client, "T1:B1");
  assert.deepEqual(f.deleted, ["card.1"]);
  assert.deepEqual(await f.store.all(), []);
  f.add("new");
  f.client.apiCall = async () => {
    throw Object.assign(new Error("missing"), { data: { error: "channel_not_found" } });
  };
  await f.start("new");
  assert.deepEqual(await f.store.all(), []);
});

test("delayed insert after lease loss cannot replace a newer card", async () => {
  const f = fixture();
  const old = f.add("old");
  const lost = deferred(),
    blocked = deferred(),
    begun = deferred();
  const first = createSlackSessionStatus(
    {
      ...f.store,
      putIfAbsent: async (id, value) => {
        begun.resolve();
        await blocked.promise;
        return f.store.putIfAbsent(id, value);
      },
    },
    { hold: async (_key, fn) => fn(lost.promise) },
    f.runs,
    f.now,
    { work: f.work },
  );
  const pending = first.start(f.client, "T1:B1", old.id, "C1", "1.0");
  await begun.promise;
  lost.resolve();
  old.status = "done";
  f.add("new");
  await f.start("new");
  const newer = (await f.store.all())[0]!;
  blocked.resolve();
  await pending;
  assert.equal((await f.store.all())[0]?.cardId, newer.cardId);
  assert.equal(f.cards.length, 1);
});

for (const method of ["chat.postMessage", "chat.update"]) {
  test(`late ${method} after lease loss retains its receipt and repairs stale content`, async () => {
    const f = fixture();
    const run = f.add("r1");
    const lost = deferred(),
      blocked = deferred(),
      begun = deferred();
    const first = createSlackSessionStatus(f.store, { hold: async (_key, fn) => fn(lost.promise) }, f.runs, f.now, {
      work: f.work,
    });
    if (method === "chat.update") {
      await f.start(run.id);
      run.status = "done";
    }
    const delayed = {
      apiCall: async (called: string, args: Record<string, unknown>) => {
        begun.resolve();
        await blocked.promise;
        return f.client.apiCall(called, args);
      },
    };
    if (method === "chat.postMessage") {
      await first.start(delayed, "T1:B1", run.id, "C1", "1.0");
      f.advance(30_000);
    }
    const pending = first.reconcile(delayed, "T1:B1");
    await begun.promise;
    lost.resolve();
    if (method === "chat.update") {
      f.add("new");
      await f.start("new");
    } else run.status = "done";
    blocked.resolve();
    await pending;
    await f.reconcile();
    assert.equal(f.cards.filter((call) => call.method === "chat.postMessage").length, 1);
    if (method === "chat.update") assert.equal(f.card()[0]?.title, "Thinking it through");
    else assert.deepEqual(f.deleted, ["card.1"]);
  });
}

test("core engagement is signaled once for local or durable replies, never quiet ambient turns", async () => {
  for (const mode of ["quiet", "local", "remote"]) {
    const stream = createTurnStream();
    let polls = 0,
      engaged = 0;
    const core = createSlackCoreClient({
      runs: {
        watchSession: () => ({ changed: async () => {}, close() {} }),
        get: async () => {
          if (++polls === 1 && mode === "local") stream.begin("r1");
          return {
            id: "r1",
            status: polls < 3 ? "running" : "done",
            deliveryState: mode === "remote" ? { replying: true } : null,
          };
        },
      },
      turnStream: stream,
      app: { getRun: async () => ({ result: { status: "silent" } }) },
    } as unknown as SlackCoreClientDeps);
    await core.waitRun("r1", {
      onReplying: () => {
        engaged++;
      },
    });
    assert.equal(engaged, mode === "quiet" ? 0 : 1);
    stream.end("r1");
  }
});

test("Stop on the card stops the anchored run's work as the person who clicked, and tells only them", async () => {
  const handlers = new Map<string, (args: any) => Promise<void>>();
  const stops: unknown[][] = [];
  const told: unknown[] = [];
  let outcome = { accepted: true, reason: undefined as string | undefined };
  registerSessionStatusActions(
    { action: (id, handler) => handlers.set(id, handler) },
    {
      core: { stopWork: async (...args) => (stops.push(args), outcome) },
      directory: { classifyActor: async (_client, id) => ({ externalId: `${id}@example.com` }) },
    },
  );
  const click = () =>
    handlers.get("session_status_stop")!({
      ack: async () => {},
      action: { action_id: "session_status_stop", value: "r1" },
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "card.1", thread_ts: "1.0" } },
      client: { chat: { postEphemeral: async (args: unknown) => told.push(args) } },
    });
  await click();
  outcome = { accepted: false, reason: "terminal" };
  await click();
  assert.deepEqual(stops, [
    ["r1", { externalId: "U2@example.com" }],
    ["r1", { externalId: "U2@example.com" }],
  ]);
  assert.deepEqual(told, [
    { channel: "C1", user: "U2", thread_ts: "1.0", text: "Stopped." },
    { channel: "C1", user: "U2", thread_ts: "1.0", text: "That work had already finished." },
  ]);
});
