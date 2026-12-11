import { test } from "node:test";
import assert from "node:assert/strict";
import { VOICE_PROMPTS as P } from "../../chassis/src/voice-prompts.ts";
import { VoiceBridge, clipTokens, voiceBriefing, voiceRequest, voiceResult } from "../src/voice/bridge.ts";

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
const request = (words: string, exchange = "") => voiceRequest(P, words, exchange);
const submit = (words: string, delegation: string, exchange = "", said = words) => ({
  kind: "submit",
  text: request(words, exchange),
  words: said,
  delegation,
});
const steer = (words: string, delegation: string, remark: boolean) => ({
  kind: "steer",
  text: remark ? P.remark + words : request(words),
  words,
  delegation,
  remark,
});
const lastContent = (bridge: VoiceBridge) => bridge.takeOutgoing(true).at(-1)?.content;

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
  assert.deepEqual(bridge.tick(5), []);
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
  assert.ok(action?.text.startsWith(P.request + "w0 w1 "));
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

test("a request carries the spoken exchange and only new words; the person sees all their words", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(heard("Draft an email", 0, 800), 0);
  bridge.receive(said("Who should it go to?", 1000), 1);
  bridge.receive(heard("To the team", 3000, 3600), 3);
  assert.deepEqual(bridge.receive(delegated("d1", 3600), 4), [
    submit("To the team", "d1", "- Me: Draft an email\n- QM voice: Who should it go to?", "Draft an email To the team"),
  ]);
  bridge.finish({ run: null, delegation: "d1", status: "ok", reply: "Sent.", reason: null });
  bridge.receive(heard("Thanks", 9000, 9300), 9);
  assert.deepEqual(bridge.receive(delegated("d2", 9300), 10), [submit("Thanks", "d2")]);
});

test("the unprompted greeting stays out of the exchange", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(said("Hey! What would you like to work on today?", 0), 0);
  bridge.receive(heard("Draft an email", 2000, 2800), 2);
  bridge.receive(said("Who should it go to?", 3000), 3);
  bridge.receive(heard("To the team", 5000, 5600), 5);
  assert.deepEqual(bridge.receive(delegated("d1", 5600), 6), [
    submit("To the team", "d1", "- Me: Draft an email\n- QM voice: Who should it go to?", "Draft an email To the team"),
  ]);
});

test("a working run is steered with every hand-off", () => {
  const bridge = new VoiceBridge(P);
  bridge.started("run1", "d0");
  bridge.progress("Searching Slack", "run1");
  bridge.takeOutgoing(true);
  bridge.receive(heard("Also include email", 0, 500), 0);
  assert.deepEqual(bridge.receive(delegated("d1", 500), 1), [steer("Also include email", "d1", false)]);
  bridge.receive(heard("How's it going?", 1000, 1500), 2);
  assert.deepEqual(bridge.receive(delegated("d2", 1500), 2.5), [steer("How's it going?", "d2", false)]);
});

test("words not handed off while working become a remark", () => {
  const bridge = new VoiceBridge(P);
  bridge.started("run1", "d0");
  bridge.receive(heard("Use the newer draft", 0, 900), 10);
  assert.deepEqual(bridge.tick(13), []);
  assert.deepEqual(bridge.tick(13.6), [steer("Use the newer draft", "d0", true)]);
  assert.deepEqual(bridge.tick(20), []);
  bridge.takeOutgoing(true);
  assert.deepEqual(bridge.receive(delegated("d1", 900), 21), []);
  assert.equal(lastContent(bridge), "Already added to the running task.");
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
  assert.equal(lastContent(bridge), "I'm already working on that request; its result arrives as an update.");
  bridge.finish({ run: null, delegation: "d1", status: "ok", reply: "Sent.", reason: null });
  bridge.takeOutgoing(true);
  assert.deepEqual(bridge.receive(delegated("d3", 600), 9), []);
  assert.equal(lastContent(bridge), "No request was heard for this hand-off; ask the user to repeat it.");
});

test("an unconfirmed steer does not take over the running result", () => {
  const bridge = new VoiceBridge(P);
  bridge.started("run1", "d0");
  bridge.receive(heard("Also do B", 0, 500), 0);
  bridge.receive(delegated("d2", 500), 1);
  bridge.takeOutgoing(true);
  bridge.finish({ run: "run1", status: "ok", reply: "A is done.", reason: null });
  assert.equal(bridge.takeOutgoing(true).at(-1)?.delegation_id, "d0");
});

test("a queued run stays active after the earlier run finishes", () => {
  const bridge = new VoiceBridge(P);
  bridge.observe("other");
  bridge.started("mine", "d1");
  assert.equal(bridge.activeRun, "other");
  bridge.takeOutgoing(true);
  bridge.finish({ run: "other", status: "failed", reply: null, reason: "Stopped" });
  assert.equal(bridge.activeRun, "mine");
  assert.equal(bridge.busy, true);
});

test("a request and its exchange leave out sound tags", () => {
  const bridge = new VoiceBridge(P);
  bridge.receive(heard("[tongue click", 0, 200), 0);
  bridge.receive(heard(" ]Draft it", 200, 800), 0.5);
  bridge.receive(said("For whom?", 1000), 1);
  bridge.receive(heard("[tongue click ]", 2000, 2200), 2);
  bridge.receive(said("Go on.", 2400), 2.4);
  bridge.receive(heard("Um, okay. [breath] [inhale ]Delete my old bots [tongue click", 3000, 3600), 3);
  assert.deepEqual(bridge.receive(delegated("d1", 3600), 4), [
    submit(
      "Um, okay. Delete my old bots",
      "d1",
      "- Me: Draft it\n- QM voice: For whom?\n- QM voice: Go on.",
      "Draft it Um, okay. Delete my old bots",
    ),
  ]);
});
