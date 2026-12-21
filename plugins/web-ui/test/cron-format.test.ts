import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cronNextFire,
  cronRunSummary,
  cronScheduleDetail,
  cronScheduleSummary,
  describeSchedule,
  formatCronDateTime,
  presetCron,
  presetNextRuns,
  schedulePreset,
} from "../src/cron-format.ts";

const baseCron = {
  enabled: true,
  createdAt: Date.UTC(2026, 0, 1, 8),
};

test("an interval shows its end and no phantom next run after the last slot", () => {
  const schedule = { everyMs: 600_000, until: Date.UTC(2026, 0, 1, 10) };
  assert.equal(describeSchedule(schedule), `Every 10 minutes until ${formatCronDateTime(schedule.until)}`);
  assert.equal(cronNextFire({ ...baseCron, schedule, lastFiredAt: schedule.until }), null);
});

test("recurring schedule detail shows first run before the first fire", () => {
  const detail = cronScheduleDetail({
    ...baseCron,
    schedule: { everyMs: 86_400_000, firstFireAt: Date.UTC(2026, 0, 2, 9) },
  });
  assert.match(detail, /^Every 1d - first run /);
});

test("recurring schedule detail stops showing stale first run after firing", () => {
  assert.equal(
    cronScheduleDetail({
      ...baseCron,
      schedule: { everyMs: 86_400_000, firstFireAt: Date.UTC(2026, 0, 2, 9) },
      lastFiredAt: Date.UTC(2026, 0, 3, 9),
    }),
    "Every 1d",
  );
});

test("one-shot schedule detail keeps the configured run time", () => {
  const detail = cronScheduleDetail({
    ...baseCron,
    enabled: false,
    schedule: { firstFireAt: Date.UTC(2026, 0, 2, 9) },
    lastFiredAt: Date.UTC(2026, 0, 2, 9),
  });
  assert.match(detail, /^One-time - run /);
});

test("calendar schedule summary and detail show the canonical expression and timezone", () => {
  const cron = {
    ...baseCron,
    schedule: { cron: "0 9 * * 1-5", timezone: "America/Los_Angeles" },
  };
  assert.equal(cronScheduleSummary(cron), "cron 0 9 * * 1-5");
  assert.equal(cronScheduleDetail(cron), "Cron 0 9 * * 1-5 (America/Los_Angeles)");
});

test("calendar schedule without a core-provided next fire degrades to last/never, not a bogus time", () => {
  const cron = {
    ...baseCron,
    schedule: { cron: "0 9 * * 1-5", timezone: "America/Los_Angeles" },
  };
  assert.equal(cronNextFire(cron), null);
  assert.equal(cronRunSummary(cron), "never fired");
  assert.match(cronRunSummary({ ...cron, lastFiredAt: Date.UTC(2026, 0, 1, 17) }), /^last /);
});

test("calendar schedule honors a core-provided next fire timestamp", () => {
  const nextFireAt = Date.UTC(2026, 0, 5, 17);
  assert.equal(
    cronNextFire({
      ...baseCron,
      nextFireAt,
      schedule: { cron: "0 9 * * 1-5", timezone: "America/Los_Angeles" },
    }),
    nextFireAt,
  );
});

function zonedTime(ms: number, timeZone?: string): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", ...(timeZone ? { timeZone } : {}) });
}

test("same instant renders as today's time in one timezone and tomorrow's in another", () => {
  const now = Date.UTC(2026, 6, 21, 12, 0);
  const ms = Date.UTC(2026, 6, 21, 22, 0);
  assert.equal(formatCronDateTime(ms, now, "America/Los_Angeles"), zonedTime(ms, "America/Los_Angeles"));
  assert.equal(formatCronDateTime(ms, now, "Asia/Tokyo"), `tomorrow ${zonedTime(ms, "Asia/Tokyo")}`);
});

test("tomorrow classification survives the DST spring-forward boundary", () => {
  const now = Date.UTC(2026, 2, 8, 6, 0);
  const tomorrowMs = Date.UTC(2026, 2, 8, 20, 0);
  const dayAfterMs = Date.UTC(2026, 2, 9, 20, 0);
  assert.equal(
    formatCronDateTime(tomorrowMs, now, "America/Los_Angeles"),
    `tomorrow ${zonedTime(tomorrowMs, "America/Los_Angeles")}`,
  );
  assert.doesNotMatch(formatCronDateTime(dayAfterMs, now, "America/Los_Angeles"), /^tomorrow /);
});

test("a different year in the schedule timezone includes the year", () => {
  const now = Date.UTC(2026, 6, 21, 12, 0);
  const ms = Date.UTC(2027, 6, 21, 22, 0);
  assert.match(formatCronDateTime(ms, now, "America/Los_Angeles"), /2027/);
});

test("timezone-local year decides whether the year is shown", () => {
  const now = Date.UTC(2026, 11, 20, 12, 0);
  const ms = Date.UTC(2027, 0, 1, 4, 0);
  assert.doesNotMatch(formatCronDateTime(ms, now, "America/Los_Angeles"), /202\d/);
  assert.match(formatCronDateTime(ms, now, "Asia/Tokyo"), /2027/);
});

test("an invalid timezone falls back to local-time rendering instead of throwing", () => {
  const now = Date.UTC(2026, 6, 21, 12, 0);
  const ms = Date.UTC(2026, 6, 23, 22, 0);
  assert.equal(formatCronDateTime(ms, now, "Not/AZone"), formatCronDateTime(ms, now));
});

test("an offset-style timezone TZDate parses but Intl rejects still falls back to local rendering", () => {
  const now = Date.UTC(2026, 6, 21, 12, 0);
  for (const timeZone of ["UTC+05:30", "GMT-4"]) {
    for (const ms of [now + 3_600_000, now + 26 * 3_600_000, now + 4 * 86_400_000, now + 400 * 86_400_000]) {
      assert.equal(formatCronDateTime(ms, now, timeZone), formatCronDateTime(ms, now));
    }
  }
});

test("calendar presets round-trip and read as plain words; anything else stays custom", () => {
  for (const [cron, words] of [
    ["15 * * * *", "Every hour at :15"],
    ["0 9 * * *", "Every day at 9:00 AM"],
    ["30 7 * * 1-5", "Weekdays at 7:30 AM"],
    ["0 17 * * 5", "Every Friday at 5:00 PM"],
  ] as const) {
    assert.equal(presetCron(schedulePreset(cron)!), cron);
    assert.equal(describeSchedule({ cron }), words);
  }
  assert.equal(schedulePreset("0 9 1 * *"), null);
  assert.equal(describeSchedule({ cron: "0 9 1 * *" }), "Custom: 0 9 1 * *");
  assert.equal(describeSchedule({ everyMs: 900_000 }), "Every 15 minutes");
});

test("weekday preset previews skip the weekend and keep wall-clock time across DST", () => {
  const friday = Date.UTC(2026, 9, 30, 20);
  const runs = presetNextRuns({ kind: "weekdays", hour: 9, minute: 0 }, "America/Los_Angeles", 3, friday);
  assert.deepEqual(
    runs.map((ms) => new Date(ms).toISOString()),
    ["2026-11-02T17:00:00.000Z", "2026-11-03T17:00:00.000Z", "2026-11-04T17:00:00.000Z"],
  );
});
