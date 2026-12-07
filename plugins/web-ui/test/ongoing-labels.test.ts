import { test } from "node:test";
import assert from "node:assert/strict";
import { cronGroup, cronState, jobStatus, sortedCrons, watchStatus, watchTitle } from "../src/ongoing-labels.ts";

const min = 60_000;

test("a cron says when it runs next and what its last run did", () => {
  const now = Date.now();
  const soon = cronState(
    { id: "c", nextFireAt: now + 10 * min, lastFire: { firedAt: now - 3 * min, status: "silent" } },
    now,
  );
  assert.equal(soon.status, "runs in 10m");
  assert.equal(soon.alert, undefined);
  assert.match(soon.hint, / · Last ran 3m ago, nothing to report$/);
  assert.equal(cronState({ id: "c", nextFireAt: now - min }, now).status, "due now");
  assert.equal(cronState({ id: "c" }, now).status, "paused");
  assert.match(cronState({ id: "c", nextFireAt: now + 3 * 60 * min }, now).status, /^runs \S/);
  const running = cronState(
    { id: "c", nextFireAt: now + 15 * min, lastFire: { firedAt: now, status: "running" } },
    now,
  );
  assert.deepEqual([running.status, running.running], ["running now", true]);
  const failed = cronState(
    { id: "c", nextFireAt: now + 5 * min, lastFire: { firedAt: now - min, status: "failed" } },
    now,
  );
  assert.deepEqual([failed.alert, failed.status], ["last run failed", "runs in 5m"]);
});

test("several crons fold into the soonest run, a running one, and a count of failures", () => {
  const now = Date.now();
  const later = { id: "a", title: "Digest", nextFireAt: now + 40 * min };
  const sooner = { id: "b", title: "Monitor", nextFireAt: now + 4 * min };
  const broken = {
    id: "c",
    title: "Alarm",
    nextFireAt: now + 9 * min,
    lastFire: { firedAt: now - min, status: "failed" },
  };
  assert.deepEqual(cronGroup([later, sooner, broken], now), {
    detail: "next: Monitor",
    status: "runs in 4m",
    alert: "1 failed",
    running: false,
  });
  const firing = { id: "d", title: "Sync", nextFireAt: now + 30 * min, lastFire: { firedAt: now, status: "running" } };
  assert.deepEqual(cronGroup([later, firing], now), { detail: "Sync", status: "running now", running: true });
  assert.deepEqual(
    sortedCrons([later, sooner, firing]).map((c) => c.id),
    ["d", "b", "a"],
  );
});

test("a watch names what wakes it and a job says how long it has run", () => {
  const now = Date.now();
  assert.equal(watchTitle({ pattern: "CI finished" }), "Watching for “CI finished”");
  assert.equal(watchTitle({}), "Watching for new output");
  assert.equal(watchStatus({ expiresAt: now + 42 * min }, now), "42m left");
  assert.equal(
    watchStatus({ expiresAt: now + 42 * min, lastFiredAt: now - 3 * min }, now),
    "last woke 3m ago · 42m left",
  );
  const job = { startedAt: now - 4 * min, expiresAt: now + 56 * min };
  assert.equal(jobStatus(job, undefined, now), "running 4m · 56m left");
  assert.equal(jobStatus(job, { state: "exited", exitCode: 0 }, now), "exited (0)");
});
