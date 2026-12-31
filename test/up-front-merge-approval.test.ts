import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { MERGE_REQUEST, upFrontMerges, type Kickoff } from "./support/up-front-merges.ts";
import { testTenant } from "./support/test-tenant.ts";
import { createGoalRecord } from "../src/agent/goal.ts";
import type { Run } from "../src/runs/run-store.ts";
import { PARENT_INTERRUPT } from "../src/sessions/session-syscalls.ts";

const TIERS = ["needs-human", "low-risk"] as const;
const MERGED = { live: 200, wake: 200, watch: "merged" } as const;
const SUBMITS = ["live", "wake", "watch"] as const;
const automation = { origin: { kind: "automation" as const } };

test("an up-front merge request approves the PR it opened once, and nothing else does", async (t) => {
  const { world, kickoff } = await upFrontMerges(t);
  const thanked = await kickoff(MERGE_REQUEST);
  world.judged = 0;
  assert.match(
    await thanked.watch("", "monitor"),
    /only the scheduled check itself/,
    "a wake in the check's own thread",
  );
  assert.equal(await thanked.watch(), "merged");
  assert.equal(world.judged, 1, "enrollment already judged the request, so only the change remains");
  assert.match(await thanked.watch(), /already/, "one request merges once");
  const turnedAway = await kickoff(MERGE_REQUEST);
  world.turnedAway = true;
  assert.match(await turnedAway.watch(), /Watch changed/);
  world.turnedAway = false;
  assert.equal(await turnedAway.live("thanks"), 200, "a check turned away before the merge keeps the approval");
  for (const tier of TIERS)
    for (const submit of ["live", "wake"] as const)
      assert.equal(await (await kickoff(MERGE_REQUEST, tier))[submit]("thanks"), 200);
  const unasked = "Build it and open a PR";
  assert.equal(await (await kickoff(unasked)).wake(), 403);
  assert.match(await (await kickoff(unasked)).watch(), /did not authorize/);
  for (const submit of SUBMITS)
    assert.equal(await (await kickoff(unasked, "low-risk"))[submit]("thanks"), MERGED[submit]);
  for (const asked of [unasked, MERGE_REQUEST]) {
    const later = await kickoff(asked, "low-risk");
    await later.say("thanks");
    world.judged = 0;
    assert.match(await later.watch(), /new instructions/, "a scheduled check returns to the person after any message");
    assert.equal(world.judged, 0, "without asking the judge");
    assert.equal(await later.live("thanks"), 200);
  }
  const unclear = await kickoff("Build it and maybe merge", "low-risk");
  assert.match(await unclear.watch(), /needs clarification/, "an unclear request is not treated as no request");
  world.drafted = true;
  const draft = await kickoff(MERGE_REQUEST, "low-risk");
  await draft.say("hold off");
  assert.equal(await draft.live("thanks"), 409, "a PR that got no watch is still tied to its request");
  world.drafted = false;
  for (const woken of ["job", "helper", "secret"] as const) {
    world.woken = woken;
    assert.equal(await (await kickoff(MERGE_REQUEST)).live("thanks"), 200);
    const background = await kickoff(MERGE_REQUEST, "low-risk");
    await background.say("hold off");
    assert.equal(await background.live("thanks"), 409, `so is one opened by a background ${woken}`);
  }
  world.steered = true;
  for (const woken of [false, "job"] as const) {
    world.woken = woken;
    assert.equal(await (await kickoff(MERGE_REQUEST, "low-risk")).live("thanks"), 403, "work two chats asked for asks");
  }
  world.steered = false;
  world.woken = "both";
  assert.equal(await (await kickoff(MERGE_REQUEST, "low-risk")).live("thanks"), 403, "two possible requests ask");
  world.woken = "stranger";
  assert.equal(
    await (await kickoff(MERGE_REQUEST)).live("thanks"),
    403,
    "someone else's work elsewhere borrows nothing",
  );
  world.woken = false;
  world.late = true;
  const late = await kickoff(MERGE_REQUEST, "low-risk");
  await late.say("hold off");
  assert.equal(await late.live("thanks"), 409, "a PR opened by a command that outlived its turn keeps its request");
  world.late = false;
  world.lost = true;
  for (const tier of TIERS)
    assert.equal(await (await kickoff(MERGE_REQUEST, tier)).live("thanks"), 403, "a PR whose link was lost asks");
  const racing = await kickoff(MERGE_REQUEST, "low-risk");
  await racing.say("hold off");
  world.lost = false;
  assert.notEqual(await racing.live("thanks"), 200, "a link saved during the check does not read as no request");
});

test("GitLab merge requests keep their request, holds and lost links too", async (t) => {
  const { world, kickoff } = await upFrontMerges(t);
  world.onGitLab = true;
  assert.equal(await (await kickoff(MERGE_REQUEST)).live("thanks"), 200);
  for (const tier of TIERS) {
    const held = await kickoff(MERGE_REQUEST, tier);
    await held.say("hold off");
    assert.equal(await held.live("thanks"), 409);
    world.lost = true;
    assert.equal(await (await kickoff(MERGE_REQUEST, tier)).live("thanks"), 403, "a lost link asks");
    world.lost = false;
  }
  world.forked = true;
  for (const lost of [false, true]) {
    world.lost = lost;
    const forked = await kickoff(MERGE_REQUEST, "low-risk");
    await forked.say("hold off");
    assert.equal(await forked.live("thanks"), lost ? 403 : 409, "a hold counts for one opened from a fork");
  }
  world.lost = world.forked = false;
  world.within = false;
  assert.match(await (await kickoff(MERGE_REQUEST)).watch(), /adds billing/);
});

test("a later hold, a wider change or an unreadable answer stops an up-front merge", async (t) => {
  const { world, kickoff } = await upFrontMerges(t);
  for (const tier of TIERS) {
    const held = await kickoff(MERGE_REQUEST, tier);
    await held.queue("hold off for now");
    assert.match(await held.watch(), /asked to hold/, "a queued withdrawal holds");
    const busy = await kickoff(MERGE_REQUEST, tier);
    await busy.queue("thanks");
    assert.equal(await busy.watch(), "merged", "a harmless queued message does not");
    const passing = await kickoff(MERGE_REQUEST, tier);
    world.readable = false;
    assert.match(await passing.watch(), /could not read/);
    world.readable = true;
    world.within = "true";
    assert.match(await passing.watch(), /could not read the scope comparison from test/);
    world.within = true;
    world.queued = true;
    assert.equal(
      await passing.watch(),
      "merged",
      "a passing hold does not cost the approval; the merge queue takes it",
    );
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

test("a person's Stop anywhere in the conversation withdraws an up-front merge", async (t) => {
  const { built, kickoff, stop, stopQueued, worked } = await upFrontMerges(t);
  const halts: Record<string, (kicked: Kickoff) => Promise<unknown>> = {
    "the request": ({ run }) => stop(run),
    "its helper": async ({ run, delegate }) => stop((await delegate(run)).run),
    "its goal, by cancelling it": async ({ start, sessionId }) => {
      const turn = await start("keep going");
      await built.sessions.setGoal({ sessionId }, createGoalRecord({ objective: "ship" }));
      const cancelling = built.app.cancelSessionGoal(testTenant, sessionId, "U1");
      while (!(await built.signals.pending(turn.run.id)).length) await new Promise((r) => setTimeout(r, 5));
      await turn.finish();
      assert.partialDeepStrictEqual(await cancelling, { cancelled: true });
    },
    "its goal, by cancelling it between turns": async ({ sessionId }) => {
      await built.sessions.setGoal({ sessionId }, createGoalRecord({ objective: "ship" }));
      assert.partialDeepStrictEqual(await built.app.cancelSessionGoal(testTenant, sessionId, "U1"), {
        cancelled: true,
      });
    },
    "a queued helper the Stop deleted": async ({ run, delegate }) => stopQueued((await delegate(run)).run),
    "a scheduled check of it": async ({ queue, watchId }) => {
      const { continuesRunId } = (await built.crons.get(watchId))!;
      await stopQueued((await queue("Check", { ...automation, continuesRunId }, `cron:${watchId}:fire:1`)).run);
    },
    "a background wake of its helper": async ({ run, queue, delegate }) => {
      const { threadRef, runId } = await worked(delegate(run));
      await stopQueued((await queue("Job done", { ...automation, continuesRunId: runId }, threadRef)).run);
    },
    "a busy conversation it messaged": async ({ run, start }) => {
      const busy = await start("Something else", {}, randomUUID());
      await steer(busy.run, { delegatingRunId: run.id, spawned: true });
      await stop(busy.run);
    },
    "a wake in this chat credited to other work": async ({ queue }) => {
      const other = (await queue("Something else", {}, randomUUID())).run;
      await stopQueued((await queue("Job done", { ...automation, continuesRunId: other.id })).run);
    },
    "work it asked another conversation for": async ({ run, queue }) =>
      stopQueued((await queue("Do this", { ...automation, delegatingRunId: run.id }, randomUUID())).run),
  };
  const steer = (run: Run, link: object) =>
    built.signals.send(run.id, { kind: "steer", text: "Also this", request: { ...run.request, ...link } as never });
  const spares: Record<string, (kicked: Kickoff) => Promise<unknown>> = {
    "another conversation": async ({ queue }) =>
      stopQueued((await queue("research something else", {}, randomUUID())).run),
    "a conversation whose message only claims the link": async ({ run, start }) => {
      const busy = await start("Something else", {}, randomUUID());
      await steer(busy.run, { delegatingRunId: run.id });
      await stop(busy.run);
    },
    "an unrelated scheduled task": async ({ queue }) =>
      stopQueued((await queue("Issue filed", automation, `cron:${randomUUID()}:fire:1`)).run),
    "unrelated automation in a helper's chat": async ({ run, queue, delegate }) => {
      const { threadRef } = await worked(delegate(run));
      await stopQueued((await queue("Issue filed", automation, threadRef)).run);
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

test("a low-risk merge from another conversation honours the one that opened the PR", async (t) => {
  const { world, kickoff, stop, expire } = await upFrontMerges(t);
  for (const asked of [MERGE_REQUEST, "Build it and open a PR"])
    assert.equal(await (await kickoff(asked, "low-risk")).elsewhere(), 200);
  const held = await kickoff(MERGE_REQUEST, "low-risk");
  await held.say("hold off");
  assert.notEqual(await held.elsewhere(), 200, "a hold given there");
  const watched = await kickoff(MERGE_REQUEST, "low-risk");
  await watched.watchFrom("hold off");
  assert.match(await watched.watch(), /new instructions/, "a hold given where the watch runs");
  const halted = await kickoff(MERGE_REQUEST, "low-risk");
  await stop(halted.run);
  assert.notEqual(await halted.elsewhere(), 200, "a Stop pressed there");
  world.lost = true;
  const lost = await kickoff(MERGE_REQUEST, "low-risk");
  assert.notEqual(await lost.elsewhere(), 200, "a link lost there");
  await expire();
  for (const kept of [held, lost]) assert.notEqual(await kept.elsewhere(), 200, "and after old records are cleaned up");
});

test("full autonomy watches its PR without reading the chat for a merge request", async (t) => {
  const { world, kickoff } = await upFrontMerges(t);
  world.autonomous = true;
  world.tooLong = 1;
  await kickoff("Use the second option", "low-risk", MERGE_REQUEST, "Use blue");
  assert.equal(world.enrolled, undefined, "the watch decides from the instructions alone, as it did before");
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
    world.tooLong = 60;
    const none = await (await long("Build it and open a PR")).live("thanks");
    assert.equal(none, tier === "low-risk" ? 200 : 403, "a long chat is read a part at a time");
    const spanning = await long(MERGE_REQUEST);
    assert.equal(await spanning.live("thanks"), 403, "a request too far back to read with all that followed holds");
    const recent = [...Array(80).fill("Use red"), MERGE_REQUEST, ...Array(30).fill("Use blue")];
    world.tooLong = 40;
    const near = await kickoff("Use the second option", tier, ...recent);
    assert.equal(await near.live("thanks"), 200, "older messages never push out a request that fits");
    world.tooLong = Infinity;
  }
  for (const more of [24, 60, 260]) {
    const described = ["The page lists every office", MERGE_REQUEST, ...Array(more).fill("Use blue")];
    assert.equal(await (await kickoff("Use the second option", "needs-human", ...described)).live("thanks"), 200);
    assert.match(
      world.compared!,
      /lists every office/,
      "the change is compared with work described before the request",
    );
  }
  const limits = ["Keep it to one page", ...Array(130).fill("Noted"), MERGE_REQUEST, "Use blue"];
  assert.equal(await (await kickoff("Use the second option", "needs-human", ...limits)).live("thanks"), 200);
  assert.match(world.compared!, /Keep it to one page/, "however far before it that work was described");
  assert.match(world.compared!, /<revisions>\n.*\n\+1\n<\/revisions>\n<work>/, "the plain patch comes first");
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
      reads.push(queries.mock.calls.filter(({ arguments: [q] }) => JSON.stringify(q).includes("work-stopped:")).length);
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
  const talking = await kickoff(MERGE_REQUEST, "low-risk");
  const during = (said: string) => async () => {
    world.claiming = undefined;
    await talking.queue(said);
  };
  world.claiming = during("thanks");
  assert.equal(await talking.live("thanks"), 200, "a harmless message is read and the merge goes on");
  const strict = await kickoff(MERGE_REQUEST);
  world.claiming = async () => {
    world.claiming = undefined;
    await strict.say("thanks");
  };
  assert.match(await strict.watch(), /new instructions/, "but a scheduled check returns to the person");
  assert.equal(await strict.live("thanks"), 200, "and leaves the approval for the live chat");
  const widened = await kickoff(MERGE_REQUEST, "low-risk");
  world.claiming = async () => {
    world.claiming = undefined;
    world.within = false;
    await widened.queue("Use blue");
  };
  assert.equal(await widened.live("thanks"), 403, "one that changes the work is checked against it");
  world.within = true;
  const halted = await kickoff(MERGE_REQUEST);
  world.claiming = () => stop(halted.run);
  assert.match(await halted.watch(), /stopped by user/);
  world.claiming = undefined;
  await forgetSignals(halted.run);
  assert.match(await halted.watch(), /stopped by user/, "the Stop is remembered");
  const ended = await kickoff("Use the second option", "low-risk", MERGE_REQUEST);
  await stop(ended.run);
  assert.match(await ended.watch(), /stopped by user/);
  await forgetSignals(ended.run);
  assert.notEqual(await ended.watch(), "merged", "and so is one after an earlier request");
});
