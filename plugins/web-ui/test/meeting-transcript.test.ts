import assert from "node:assert/strict";
import { test } from "node:test";
import { tidyMeetingTranscript, type MeetingLine } from "../src/meeting-transcript.ts";

const line = (seq: number, speaker: MeetingLine["speaker"], text: string): MeetingLine => ({
  seq,
  speaker,
  text,
  at: seq * 1_000,
});

test("tidies capture artifacts, repeated phrases and mic echoes without changing the recording", () => {
  const raw = Object.freeze([
    Object.freeze(line(1, "me", "- Um, did you† see† the latest mockup?")),
    line(2, "others", "We can send you the revised mockup tomorrow."),
    { ...line(3, "others", "I can check the calendar later as well."), at: 40_000 },
    line(4, "me", "We can send you the revised mockup tomorrow. I can review it. I can review it. I can review it."),
    line(5, "me", "That's the file we should use."),
    line(6, "others", "That's the file we should use."),
    line(7, "others", "That's fine. We can send you the revised mockup tomorrow morning"),
    line(8, "me", "We can send you the revised mockup tomorrow morning. I will reserve some time."),
  ]);
  assert.deepEqual(tidyMeetingTranscript(raw), [
    line(1, "me", "did you see the latest mockup?"),
    raw[1],
    raw[2],
    line(4, "me", "I can review it."),
    raw[5],
    raw[6],
    line(8, "me", "I will reserve some time."),
  ]);
  assert.equal(raw[0]!.text, "- Um, did you† see† the latest mockup?");
});

test("keeps short reactions, ordinary emphasis, distant repeats and real apostrophes", () => {
  const raw = [
    line(1, "others", "Good morning."),
    line(2, "me", "Good morning. These are James’ notes, Jess’ edits, and Chris’ sketches. It’s very, very useful."),
    line(3, "others", "We can send you the revised mockup tomorrow."),
    line(4, "me", "You said “We can send you the revised mockup tomorrow.” Did I hear that right?"),
    line(5, "me", "We should stop? We should stop! The suffix is “um”, not “us”."),
    line(27, "me", "We can send you the revised mockup tomorrow."),
  ];
  assert.deepEqual(tidyMeetingTranscript(raw), raw);
});
