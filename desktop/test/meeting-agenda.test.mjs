import assert from "node:assert/strict";
import { test } from "node:test";
import { agendaDays, pastMeetings, trayTitle } from "../meeting-agenda.mjs";

const timeZone = "America/Los_Angeles";
const at = (day, hour, minute = 0) =>
  Date.parse(`2026-12-0${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00-08:00`);
const now = at(3, 23, 36);
const events = [
  { id: "a", title: "Quarterly planning with the design team", start: at(4, 9, 30), end: at(4, 9, 45) },
  { id: "b", title: "Coffee chat", start: at(4, 11, 30), end: at(4, 12) },
  { id: "c", title: "Lunch", start: at(4, 12), end: at(4, 12, 15) },
  { id: "d", title: "Saturday thing", start: at(5, 10), end: at(5, 11) },
];

test("the menu bar shows recording time, the meeting under way, a countdown, or when you are free", () => {
  assert.equal(trayTitle({ events, now, timeZone }), "Free until 9:30am");
  assert.equal(trayTitle({ events, now: at(4, 9, 16), timeZone }), "Quarterly planning with… in 14m");
  assert.equal(trayTitle({ events, now: at(4, 11, 40), timeZone }), "Coffee chat · 20m left");
  assert.equal(trayTitle({ events: [], now, timeZone }), "");
  assert.equal(trayTitle({ events, now, timeZone, recording: { startedAt: now - 3_725_000 } }), "Recording · 62:05");
});

test("the menu lists today's and tomorrow's meetings by day with compact times", () => {
  assert.deepEqual(
    agendaDays(events, now, timeZone).map((day) => [day.label, day.events.map((e) => e.when)]),
    [["Tomorrow", ["9:30 – 9:45am", "11:30am – 12pm", "12 – 12:15pm"]]],
  );
  assert.deepEqual(
    agendaDays(events, at(4, 9, 40), timeZone).map((day) => [day.label, day.events.map((e) => e.id)]),
    [
      ["Today", ["a", "b", "c"]],
      ["Tomorrow", ["d"]],
    ],
  );
});

test("past notes are the most recently active meeting sessions from the session list, pinned ones included", () => {
  const page = {
    pinned: [{ id: "p", meetingId: "mp", createdAt: 3 }],
    sessions: [
      { id: "chat", createdAt: 9 },
      { id: "old", meetingId: "mo", createdAt: 1 },
      { id: "new", meetingId: "mn", createdAt: 2, lastActivityAt: 5 },
      { id: "gone", meetingId: "mg", createdAt: 7, archived: true },
    ],
  };
  assert.deepEqual(
    pastMeetings(page, 2).map((s) => s.id),
    ["new", "p"],
  );
});
