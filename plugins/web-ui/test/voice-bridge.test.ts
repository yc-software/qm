import { test } from "node:test";
import assert from "node:assert/strict";
import { VOICE_PROMPTS as P } from "../../chassis/src/voice-prompts.ts";
import { VoiceBridge, clipTokens, voiceBriefing, voiceResult } from "../src/voice/bridge.ts";

const heard = (text: string, start: number, end: number) => ({
  type: "session.input_transcript.delta",
  delta: text,
  start_ms: start,
  end_ms: end,
});
const said = (text: string, start: number) => ({
  type: "session.output_transcript.delta",
  delta: text,
  start_ms: start,
  end_ms: start + 100,
});
const delegated = (id: string, offset: number) => ({
  type: "session.delegation.created",
  offset_ms: offset,
  delegation: { id, type: "delegation", target: "client" },
});
const submit = (text: string, delegation: string) => ({ kind: "submit", text, delegation });
const steer = (text: string, delegation: string, remark: boolean) => ({ kind: "steer", text, delegation, remark });
const contents = (bridge: VoiceBridge) => bridge.takeOutgoing(true).map((event) => event.content);
const lastContent = (bridge: VoiceBridge) => contents(bridge).at(-1);

test("a delegation silences the filler and waits for the last words", () => {
  const bridge = new VoiceBridge(P);
  assert.deepEqual(bridge.receive(heard("Check my", 0, 400), 0), []);
  assert.deepEqual(bridge.receive(delegated("d1", 900), 1), []);
  const silence = bridge.takeOutgoing(true);
  assert.equal(silence.length, 1);
  assert.equal(silence[0]!.type, "session.thinking.append");
  assert.equal(silence[0]!.delegation_id, "d1");
  assert.equal(silence[0]!.content, "");
  assert.equal(typeof silence[0]!.event_id, "string");
  assert.deepEqual(bridge.receive(heard(" open loops", 400, 900), 1.1), [submit("Check my open loops", "d1")]);
  bridge.started("run1", "d1");
  bridge.started("run1", "d1");
  assert.deepEqual(bridge.tick(5), []);
  assert.deepEqual(contents(bridge), [P.started]);
});

test("a delegation goes ahead after the settle delay", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(heard("Summarize today", 0, 500), 0);
  assert.deepEqual(bridge.receive(delegated("d1", 2000), 1), []);
  assert.deepEqual(bridge.tick(1.2), []);
  assert.deepEqual(bridge.tick(1.4), [submit("Summarize today", "d1")]);
});

test("a long request keeps its first words", () => {
  const bridge = new VoiceBridge(P);
  for (let i = 0; i < 500; i++) bridge.receive(heard(` w${i}`, i * 10, i * 10 + 10), 0);
  const [action] = bridge.receive(delegated("d1", 5000), 1);
  assert.ok(action?.text.startsWith("w0 w1 "));
});

test("wire numbers parsed from JSON are accepted", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(
    JSON.parse('{"type":"session.input_transcript.delta","delta":"Hi there","start_ms":0,"end_ms":300}'),
    0,
  );
  assert.deepEqual(
    bridge.receive(
      JSON.parse(
        '{"type":"session.delegation.created","offset_ms":300,"delegation":{"id":"d1","type":"delegation","target":"client"}}',
      ),
      0.5,
    ),
    [submit("Hi there", "d1")],
  );
});

test("a request carries every word since the last hand-off, one paragraph for each thing said", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(said("Hey! What would you like to work on today?", 0), 0);
  bridge.receive(heard("Draft an email", 2000, 2800), 2);
  bridge.receive(said("Who should it go to?", 3000), 3);
  bridge.receive(heard(" To the team", 5000, 5600), 5);
  assert.deepEqual(bridge.receive(delegated("d1", 5600), 6), [submit("Draft an email\n\nTo the team", "d1")]);
  bridge.finish({ run: null, delegation: "d1", status: "ok", reply: "Sent.", reason: null });
  bridge.receive(heard("Thanks", 9000, 9300), 9);
  bridge.receive(heard(". Now send it", 11800, 12400), 12);
  assert.deepEqual(bridge.receive(delegated("d2", 12400), 13), [submit("Thanks. Now send it", "d2")]);
  for (const [i, delta] of ["Open the", " .env on my computer", " ,", " then stop", " ", "17", " ."].entries())
    bridge.receive(heard(delta, 20000 + i * 1000, 20500 + i * 1000), 20 + i);
  assert.deepEqual(bridge.receive(delegated("d3", 26500), 27), [
    submit("Open the .env on my computer, then stop 17.", "d3"),
  ]);
});

test("a word the voice answers before the person's speech catches up stays in the person's sentence", () => {
  const bridge = new VoiceBridge(P);
  const hear = (...call: Array<[boolean, string, number, number]>) => {
    for (const [person, delta, start_ms, end_ms] of call)
      bridge.receive({ type: `session.${person ? "in" : "out"}put_transcript.delta`, delta, start_ms, end_ms }, 0);
  };
  hear(
    [true, "While we wait, how do you spell", 113000, 115200],
    [false, " W", 115400, 115600],
    [true, " Wednesday", 115600, 115800],
    [false, " E D N E S D A Y.", 115600, 118000],
    [true, " Quick one: what's two plus", 225000, 226800],
    [false, " Four.", 226800, 227000],
    [true, " two", 227000, 227200],
    [true, " Great. Now ask QM for a haiku", 235000, 239600],
  );
  const utterances = [
    "While we wait, how do you spell Wednesday",
    "Quick one: what's two plus two",
    "Great. Now ask QM for a haiku",
  ];
  assert.deepEqual(bridge.receive(delegated("d1", 239600), 1), [submit(utterances.join("\n\n"), "d1")]);
});

test("a working run is steered with every hand-off", () => {
  const bridge = new VoiceBridge(P);
  bridge.started("run1", "d0");
  bridge.takeOutgoing(true);
  bridge.receive(heard("Also include email", 0, 500), 0);
  assert.deepEqual(bridge.receive(delegated("d1", 500), 1), [steer("Also include email", "d1", false)]);
  bridge.receive(heard("How's it going?", 1000, 1500), 2);
  assert.deepEqual(bridge.receive(delegated("d2", 1500), 2.5), [steer("How's it going?", "d2", false)]);
  bridge.steered("run1", "d2", false);
  bridge.say("The build passed.", "d2");
  bridge.finish({ run: "run1", status: "pending_approval", reply: null, reason: null });
  assert.equal(bridge.outgoing.at(-1)?.delegation_id, "d2");
  assert.deepEqual(contents(bridge), ["", "", "The build passed.", P.approval]);
});

test("words not handed off while working become a remark", () => {
  const bridge = new VoiceBridge(P);
  bridge.started("run1", "d0");
  bridge.receive(heard("Use the newer draft", 0, 900), 10);
  assert.deepEqual(bridge.tick(13), []);
  assert.deepEqual(bridge.tick(13.6), [steer("Use the newer draft", "d0", true)]);
  assert.deepEqual(bridge.tick(20), []);
  assert.deepEqual(bridge.takeOutgoing(true), []);
  assert.deepEqual(bridge.receive(delegated("d1", 900), 21), []);
  assert.equal(lastContent(bridge), "");
});

test("a mark with no word in it after a hand-off is not a remark", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(heard("Check the build", 0, 800), 0);
  assert.deepEqual(bridge.receive(delegated("d1", 800), 1), [submit("Check the build", "d1")]);
  bridge.started("run1", "d1");
  for (const mark of ["|", ". "]) bridge.receive(heard(mark, 1200, 1400), 2);
  assert.deepEqual(bridge.tick(10), []);
  bridge.receive(heard(" Also the tests", 5000, 5800), 11);
  assert.deepEqual(bridge.tick(15), [steer("Also the tests", "d1", true)]);
});

test("results are spoken for their delegation without claiming unconfirmed work", () => {
  const bridge = new VoiceBridge(P);
  bridge.started("run1", "d1");
  bridge.receive(heard("thanks", 0, 300), 0);
  bridge.takeOutgoing(true);
  bridge.finish({
    run: "run1",
    status: "ok",
    reply: "Done, see [the doc](https://example.com/a) at https://example.com/b.",
    reason: null,
  });
  assert.equal(bridge.busy, false);
  const events = bridge.takeOutgoing(true);
  assert.deepEqual(
    events.map((event) => event.type),
    ["session.thinking.append", "session.commentary.append"],
  );
  assert.match(String(events[0]!.content), /did not reach the task/);
  assert.equal(events[1]!.delegation_id, "d1");
  assert.equal(events[1]!.content, "Done, see the doc at (link).");

  bridge.observe("run2");
  bridge.finish({ run: "run2", status: "pending_approval", reply: "Done", reason: null });
  const approval = bridge.takeOutgoing(true);
  assert.equal(approval[0]!.delegation_id, null);
  assert.equal(approval[0]!.content, P.approval);

  bridge.observe("run3");
  bridge.finish({ run: "run3", status: "silent", reply: null, reason: null });
  assert.equal(bridge.outgoing.length, 0);
  assert.equal(voiceResult(P, "failed", "Done", "Denied", true), "I could not finish: Denied");
  assert.equal(
    voiceResult(P, "ok", " ", null, true),
    "I finished without a reply to read out. The details are in the conversation on screen.",
  );
});

test("outgoing waits until audio can resume and event ids are unique", () => {
  const bridge = new VoiceBridge(P);
  bridge.unconfirmed("d1");
  bridge.say("One", null);
  assert.deepEqual(bridge.takeOutgoing(false), []);
  const events = bridge.takeOutgoing(true);
  assert.equal(events.length, 2);
  assert.equal(new Set(events.map((event) => event.event_id)).size, 2);
  assert.doesNotThrow(() => JSON.stringify(events));
  assert.deepEqual(bridge.takeOutgoing(true), []);
  assert.notEqual(bridge.event("session.input_audio.mute").event_id, events[1]!.event_id);
});

test("appends and the briefing stay bounded", () => {
  const long = "word ".repeat(2000);
  const bridge = new VoiceBridge(P);
  bridge.say(long, null);
  const said = String(bridge.takeOutgoing(true)[0]!.content);
  assert.ok(said.endsWith(P.clipped) && said.length < long.length / 4);
  assert.equal(clipTokens("short text", 400, "…"), "short text");
  const messages = Array.from({ length: 200 }, (_, index) => ({
    user: index % 2 === 0,
    text: `Message ${index} ${long}`,
  }));
  const briefing = voiceBriefing(P, messages, true)!;
  assert.ok(!briefing.includes("Message 190"));
  assert.ok(briefing.includes("Message 199"));
  assert.ok(!briefing.includes("Message 0 "));
  assert.ok(briefing.endsWith("You are working on a request in this conversation right now."));
  assert.equal(voiceBriefing(P, [], false), null);
});

test("a repeated hand-off without new words is not submitted again", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(heard("Send the email", 0, 600), 0);
  assert.deepEqual(bridge.receive(delegated("d1", 600), 1), [submit("Send the email", "d1")]);
  assert.deepEqual(bridge.receive(delegated("d2", 600), 1.1), []);
  assert.deepEqual(contents(bridge), ["", ""]);
  bridge.finish({ run: null, delegation: "d1", status: "ok", reply: "Sent.", reason: null });
  bridge.takeOutgoing(true);
  assert.deepEqual(bridge.receive(delegated("d3", 600), 9), []);
  assert.equal(lastContent(bridge), "");
  bridge.receive(delegated("d4", 1200), 10);
  bridge.tick(11);
  assert.equal(lastContent(bridge), P.noRequest);
});

test("an unconfirmed steer does not take over the running result", () => {
  const bridge = new VoiceBridge(P);
  bridge.started("run1", "d0");
  bridge.receive(heard("Also do B", 0, 500), 0);
  bridge.receive(delegated("d2", 500), 1);
  bridge.unconfirmed("d2");
  bridge.takeOutgoing(true);
  bridge.finish({ run: "run1", status: "ok", reply: "A is done.", reason: null });
  assert.equal(bridge.takeOutgoing(true).at(-1)?.delegation_id, "d0");
});

for (const path of ["queued", "fallback"]) {
  test(`a ${path} run from a steer gets one start update`, () => {
    const bridge = new VoiceBridge(P);
    bridge.observe("other");
    bridge.receive(heard("Do B", 0, 500), 0);
    assert.deepEqual(bridge.receive(delegated("d1", 500), 1), [steer("Do B", "d1", false)]);
    const finish = () => bridge.finish({ run: "other", status: "silent", reply: null, reason: null });
    if (path === "fallback") finish();
    bridge.started("mine", "d1");
    bridge.started("mine", "d1");
    assert.equal(bridge.activeRun, path === "queued" ? "other" : "mine");
    if (path === "queued") finish();
    assert.equal(bridge.activeRun, "mine");
    assert.deepEqual(contents(bridge), ["", P.started]);
  });
}
