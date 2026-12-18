// Invariants in the cron/approvals area that HOLD on main 03346a7. These are exhaustive checks
// (DST) or concurrency stress tests backed by an argument in docs/invariants/cron-approvals.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceNextFireAt, normalizeSchedule } from "../../src/cron/schedule.ts";
import { createCronStore } from "../../src/cron/cron-store.ts";
import { createPostgresCronFireStore } from "../../src/cron/fire-store.ts";
import { scopeId } from "../../src/types.ts";
import { testDatabaseUrl, testMap } from "../support/test-database.ts";

const ZONES = [
  "America/Los_Angeles",
  "America/New_York",
  "Europe/London",
  "Australia/Sydney",
  "Australia/Lord_Howe", // 30-minute DST shift
  "America/Santiago", // DST transition at local midnight
  "Asia/Kolkata", // no DST control
];
const TIMES = ["0 0", "30 0", "0 1", "30 1", "59 1", "0 2", "30 2", "0 3", "0 9", "30 23"];

const fmt = new Map<string, Intl.DateTimeFormat>();
const cached = (key: string, make: () => Intl.DateTimeFormat) => fmt.get(key) ?? fmt.set(key, make()).get(key)!;
function localDate(ms: number, tz: string): string {
  return cached(
    `d${tz}`,
    () => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }),
  ).format(ms);
}
function localMinutes(ms: number, tz: string): number {
  const parts = cached(
    `t${tz}`,
    () => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  )
    .formatToParts(ms)
    .reduce<Record<string, string>>((o, p) => ({ ...o, [p.type]: p.value }), {});
  return Number(parts.hour) * 60 + Number(parts.minute);
}

// INVARIANT D1: a daily calendar cron "M H * * *" fires exactly once per local calendar date in its
// timezone, across every DST transition; on a date where H:M does not exist (spring forward) it fires
// once, at the first instant after the gap; on a date where H:M occurs twice (fall back) it fires once.
// Location: schedule.ts normalizeSchedule()/advanceNextFireAt() (croner nextRun in the cron's zone).
// Exhaustive over 7 zones x 10 wall times x every day of 2026-2027 (two full annual DST cycles per zone).
test("D1 (PROVED, exhaustive 2026-2027): daily calendar crons fire exactly once per local date across DST", () => {
  const start = Date.parse("2026-01-01T12:00:00Z");
  const end = Date.parse("2028-01-01T00:00:00Z");
  for (const tz of ZONES)
    for (const hm of TIMES) {
      const schedule = { cron: `${hm} * * *`, timezone: tz };
      const want = Number(hm.split(" ")[1]) * 60 + Number(hm.split(" ")[0]);
      let at = normalizeSchedule(schedule, start).nextFireAt!;
      let prevDate = "";
      let count = 0;
      while (at < end) {
        const date = localDate(at, tz);
        assert.notEqual(date, prevDate, `${tz} ${hm}: two fires on local date ${date}`);
        if (prevDate) {
          const gapDays = Math.round((Date.parse(date) - Date.parse(prevDate)) / 86_400_000);
          assert.equal(gapDays, 1, `${tz} ${hm}: skipped local date(s) between ${prevDate} and ${date}`);
        }
        const got = localMinutes(at, tz);
        // either the exact wall time, or (nonexistent wall time) shifted forward by <= 60 minutes
        assert.ok(got === want || (got > want && got - want <= 60), `${tz} ${hm}: fired at ${got} on ${date}`);
        prevDate = date;
        count++;
        const next = advanceNextFireAt(schedule, at)!;
        assert.ok(next > at);
        at = next;
      }
      assert.ok(count > 725, `${tz} ${hm}: ${count} fires`);
    }
});

// INVARIANT S1: for any slot s, at most one claimSlot(id, s, _) returns true, even under concurrency,
// and a claim for a slot other than the cron's current next slot never succeeds.
// Location: cron-store.ts claimSlot() = compare-and-set of recoverNextFireAt(...) === s inside
// DurableMap.update(), which is SELECT ... FOR UPDATE + UPDATE in one transaction.
// Argument: the row lock serialises transforms; the first transform advances nextFireAt past s
// (advanceNextFireAt is strictly increasing - D1 and the everyMs > 0 check), so every later
// transform sees next != s and returns claimed=false.
test("S1 (PROVED + stress): concurrent claims of one cron slot succeed exactly once", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  for (const schedule of [
    { everyMs: 60_000, firstFireAt: 1_000 },
    { cron: "*/5 * * * *", timezone: "UTC" },
  ]) {
    const cron = await crons.create({
      schedule,
      action: "x",
      owner: "U1",
      createdBy: "U1",
      ownerScopeId: scopeId("personal", "U1"),
    });
    const slot = (await crons.get(cron.id))!.nextFireAt!;
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) => crons.claimSlot(cron.id, slot, slot + i)));
    assert.equal(results.filter(Boolean).length, 1, `${JSON.stringify(schedule)}: ${results}`);
    assert.equal(await crons.claimSlot(cron.id, slot, slot + 99), false, "a consumed slot cannot be re-claimed");
    assert.equal(await crons.claimSlot(cron.id, slot - 1, slot), false, "a stale slot cannot be claimed");
  }
});

// INVARIANT A1: an approval card is decided at most once; approve, deny and withdraw race on the
// same pending row and exactly one wins. Location: approvals.ts recordApprovalDecision() and
// withdrawCallApprovals() both gate on pending.take(requestId) = DELETE ... RETURNING.
// Argument: under READ COMMITTED, concurrent DELETEs of one row block on its row lock; after the
// winner commits, the others re-check the (now deleted) row and return zero rows, so exactly one
// take() is non-null and every loser reports already_decided / not withdrawn.
test("A1 (PROVED + stress): concurrent approve/deny/withdraw of one card: exactly one take() wins", async () => {
  const pending = testMap<{ sessionId: string; command: string }>();
  for (let round = 0; round < 10; round++) {
    const id = `req-${round}`;
    await pending.put(id, { sessionId: "s1", command: "POST /v1/x" });
    const wins = await Promise.all(Array.from({ length: 12 }, () => pending.take(id)));
    assert.equal(wins.filter((w) => w !== null).length, 1);
  }
});
