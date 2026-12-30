import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { MERGE_REQUEST, upFrontMerges, type Kickoff } from "./support/up-front-merges.ts";
import { PARENT_INTERRUPT } from "../src/sessions/session-syscalls.ts";

const TIERS = ["needs-human", "low-risk"] as const;
const MERGED = { live: 200, wake: 200, watch: "merged" } as const;
const SUBMITS = ["live", "wake", "watch"] as const;
const automation = { origin: { kind: "automation" as const } };

test("an up-front merge request approves the PR it opened once, and nothing else does", async (t) => {
  const { world, kickoff } = await upFrontMerges(t);
  const thanked = await kickoff(MERGE_REQUEST);
  await thanked.say("thanks");
  world.judged = 0;
  assert.equal(await thanked.watch(), "merged");
  assert.equal(world.judged, 2, "enrollment already judged the request, so only the later message and change remain");
  assert.match(await thanked.watch(), /already/, "one request merges once");
  for (const tier of TIERS)
    for (const submit of ["live", "wake"] as const)
      assert.equal(await (await kickoff(MERGE_REQUEST, tier))[submit]("thanks"), 200);
  const unasked = "Build it and open a PR";
  assert.equal(await (await kickoff(unasked)).wake(), 403);
  assert.match(await (await kickoff(unasked)).watch(), /did not authorize/);
  for (const submit of SUBMITS)
    assert.equal(await (await kickoff(unasked, "low-risk"))[submit]("thanks"), MERGED[submit]);
  const standing = await kickoff(unasked, "low-risk");
  await standing.say("thanks");
  assert.match(await standing.watch(), /new instructions/, "only an up-front request reads past a later message");
  const unclear = await kickoff("Build it and maybe merge", "low-risk");
  assert.match(await unclear.watch(), /needs clarification/, "an unclear request is not treated as no request");
  world.drafted = true;
  const draft = await kickoff(MERGE_REQUEST, "low-risk");
  await draft.say("hold off");
  assert.equal(await draft.live("thanks"), 409, "a PR that got no watch is still tied to its request");
  world.drafted = false;
  world.lost = true;
  for (const tier of TIERS)
    assert.equal(await (await kickoff(MERGE_REQUEST, tier)).live("thanks"), 403, "a PR whose link was lost asks");
  const racing = await kickoff(MERGE_REQUEST, "low-risk");
  await racing.say("hold off");
  world.lost = false;
  assert.notEqual(await racing.live("thanks"), 200, "a link saved during the check does not read as no request");
});

test("a later hold, a wider change or an unreadable answer stops an up-front merge", async (t) => {
  const { world, kickoff } = await upFrontMerges(t);
  for (const tier of TIERS) {
    const held = await kickoff(MERGE_REQUEST, tier);
    await held.queue("hold off for now");
    assert.match(await held.watch(), /asked to hold/, "a queued withdrawal holds");
    const busy = await kickoff(MERGE_REQUEST, tier);
    const turn = await busy.start("thanks");
    assert.match(await busy.watch(), /another personal turn is running/);
    await turn.finish();
    world.readable = false;
    assert.match(await busy.watch(), /could not read/);
    world.readable = true;
    world.within = "true";
    assert.match(await busy.watch(), /could not read the scope comparison from test/);
    world.within = true;
    world.queued = true;
    assert.equal(await busy.watch(), "merged", "a passing hold does not cost the approval; the merge queue takes it");
    world.queued = false;
    world.within = false;
    const wider = await kickoff(MERGE_REQUEST, tier);
    assert.match(await wider.watch(), /adds billing/, "work beyond the request returns to the person");
    for (const submit of ["live", "wake"] as const)
      assert.equal(await (await kickoff(MERGE_REQUEST, tier))[submit]("thanks"), 403);
    world.within = true;
    assert.match(await wider.watch(), /adds billing/, "for good");
    for (const submit of ["live", "wake"] as const) {
      const kicked = await kickoff(MERGE_REQUEST, tier);
      await kicked.say("hold off");
      assert.equal(await kicked[submit]("thanks"), 409);
    }
  }
});

test("a person's Stop withdraws an up-front merge only when it hit that work", async (t) => {
  const { built, kickoff, stop, stopQueued, worked } = await upFrontMerges(t);
  const halts: Record<string, (kicked: Kickoff) => Promise<unknown>> = {
    "the request": ({ run }) => stop(run),
    "its helper": async ({ run, delegate }) => stop((await delegate(run)).run),
    "a queued helper the Stop deleted": async ({ run, delegate }) => stopQueued((await delegate(run)).run),
    "a scheduled check of it": async ({ queue, watchLineage }) =>
      stopQueued(
        (await queue("Check", { ...automation, continuesRunId: await watchLineage() }, "cron:check:fire:1")).run,
      ),
    "a background wake of its helper": async ({ run, queue, delegate }) => {
      const { threadRef, runId } = await worked(delegate(run));
      await stopQueued((await queue("Job done", { ...automation, continuesRunId: runId }, threadRef)).run);
    },
  };
  const spares: Record<string, (kicked: Kickoff) => Promise<unknown>> = {
    "other work in a reused helper": async ({ run, start, delegate }) => {
      const { threadRef } = await worked(delegate(run));
      const other = await start("research something else");
      await other.finish();
      await stopQueued((await delegate(other.run, threadRef)).run);
      await stop((await delegate(other.run, threadRef)).run);
    },
    "an unrelated automation and its helper": async ({ run, queue, delegate }) => {
      const { threadRef } = await worked(delegate(run));
      await stopQueued((await queue("Issue filed", automation, threadRef)).run);
      const { run: fired } = await queue("Issue filed", automation);
      await stopQueued((await delegate(fired)).run);
      await built.runs.withdraw(fired.id);
    },
    "a helper of overheard chatter": async ({ start, delegate }) => {
      const other = await start("lunch?", { origin: { kind: "ambient" } });
      await other.finish();
      await stopQueued((await delegate(other.run)).run);
    },
    "a helper its parent agent interrupted": async ({ run, delegate }) => {
      const { run: helper } = await delegate(run);
      await built.signals.send(helper.id, { kind: "abort", reason: PARENT_INTERRUPT, scope: "run" });
    },
  };
  for (const tier of TIERS)
    for (const submit of SUBMITS) {
      const attempt = async (act: (kicked: Kickoff) => Promise<unknown>) => {
        const kicked = await kickoff(MERGE_REQUEST, tier);
        await act(kicked);
        return kicked[submit]("thanks");
      };
      for (const [what, act] of Object.entries(halts))
        assert.notEqual(await attempt(act), MERGED[submit], `stopping ${what} holds`);
      for (const [what, act] of Object.entries(spares))
        assert.equal(await attempt(act), MERGED[submit], `stopping ${what} does not`);
    }
});

test("an earlier message can carry the merge request, however far back", async (t) => {
  const { world, kickoff, stop, stopQueued } = await upFrontMerges(t);
  const queries = t.mock.method(pg.Client.prototype, "query");
  const later = (tier: (typeof TIERS)[number], asked: string, more = 0) =>
    kickoff("Use the second option", tier, asked, ...Array(more).fill("Use blue"));
  await later("needs-human", MERGE_REQUEST);
  assert.equal(world.enrolled, true, "enrollment reads the earlier messages the merge will read");
  for (const tier of TIERS) {
    const long = (asked: string) => later(tier, asked, 120);
    assert.equal(await (await long(MERGE_REQUEST)).live("thanks"), 200);
    const held = await long(MERGE_REQUEST);
    await held.say("hold off");
    assert.equal(await held.live("thanks"), 409, "a later hold counts");
    const halted = await long(MERGE_REQUEST);
    await stop(halted.past[0]!);
    assert.equal(await halted.live("thanks"), 403, "and so does a Stop on that work");
    const between = await long(MERGE_REQUEST);
    await stopQueued((await between.delegate(between.past[9]!)).run);
    assert.equal(await between.live("thanks"), 403, "or on work done since");
    const old = await long(MERGE_REQUEST);
    world.aged = old.past[0]!.id;
    assert.equal(await old.live("thanks"), 403, "a request older than the Stop records holds");
    world.aged = undefined;
    world.tooLong = 100;
    assert.equal(await (await long(MERGE_REQUEST)).live("thanks"), 403, "a chat too long to read holds");
    world.tooLong = Infinity;
    const none = await (await long("Build it and open a PR")).live("thanks");
    assert.equal(none, tier === "low-risk" ? 200 : 403, "no request anywhere changes nothing");
  }
  for (const submit of SUBMITS) {
    const chat = await later("low-risk", MERGE_REQUEST);
    await stop(chat.run);
    assert.notEqual(await chat[submit]("thanks"), MERGED[submit], "stopping the chat holds");
    const helped = await later("low-risk", MERGE_REQUEST);
    await stopQueued((await helped.delegate(helped.before!)).run);
    assert.notEqual(await helped[submit]("thanks"), MERGED[submit], "so does stopping its helper");
    const reads = [];
    for (const more of [0, 6]) {
      const asked = await later("low-risk", MERGE_REQUEST, more);
      queries.mock.resetCalls();
      assert.equal(await asked[submit]("thanks"), MERGED[submit]);
      reads.push(queries.mock.calls.filter(({ arguments: [q] }) => JSON.stringify(q).includes("WITH stops AS")).length);
    }
    assert.ok(reads[0]);
    assert.equal(reads[0], reads[1], "earlier messages add no Stop queries");
  }
});

test("a message or Stop that arrives during submission is seen before the write", async (t) => {
  const { world, kickoff, stop, stopQueued, forgetSignals } = await upFrontMerges(t);
  for (const submit of SUBMITS)
    for (const tier of TIERS) {
      const late = await kickoff("Use the second option", tier, MERGE_REQUEST);
      const helper = (await late.delegate(late.before!)).run;
      world.reviewing = () => stopQueued(helper);
      assert.notEqual(await late[submit]("thanks"), MERGED[submit], "a Stop during the last check");
      world.reviewing = undefined;
      const last = await kickoff("Use the second option", tier, MERGE_REQUEST);
      const working = (await last.delegate(last.before!)).run;
      world.claiming = async () => {
        world.claiming = undefined;
        await stopQueued(working);
      };
      assert.notEqual(await last[submit]("thanks"), MERGED[submit], "or inside the claim");
    }
  const talking = await kickoff(MERGE_REQUEST);
  world.claiming = () => talking.say("thanks");
  assert.match(await talking.watch(), /another message arrived/, "a message stops the write");
  world.claiming = undefined;
  assert.equal(await talking.watch(), "merged", "and does not use up the approval");
  const halted = await kickoff(MERGE_REQUEST);
  world.claiming = () => stop(halted.run);
  assert.match(await halted.watch(), /stopped by user/);
  world.claiming = undefined;
  await forgetSignals(halted.run);
  assert.match(await halted.watch(), /stopped by user/, "the Stop is remembered");
  const ended = await kickoff("Use the second option", "low-risk", MERGE_REQUEST);
  await stop(ended.run);
  assert.match(await ended.watch(), /stopped after this merge was asked for/);
  await forgetSignals(ended.run);
  assert.notEqual(await ended.watch(), "merged", "and so is one after an earlier request");
});
