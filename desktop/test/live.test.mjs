import assert from "node:assert/strict";
import { test } from "node:test";
import { actionFor, deskAction } from "../live-actions.mjs";
import { liveLoop } from "../live-loop.mjs";

function fixture(overrides = {}) {
  const sent = [],
    steps = [],
    previews = [];
  const loop = liveLoop({
    send: (message) => sent.push(message),
    step: async (action) => {
      steps.push(action);
      return `snapshot ${steps.length}`;
    },
    interrupt: async () => {},
    preview: (image, action) => {
      if (action) previews.push({ image, action });
    },
    status: () => {},
    ...overrides,
  });
  const response = () => ({
    type: "response.done",
    response: {
      ...sent.at(-1).response,
      status: "completed",
      output: [
        {
          type: "function_call",
          name: "scroll",
          call_id: `call-${steps.length}`,
          status: "completed",
          arguments: '{"x":600,"y":440,"direction":"down"}',
        },
      ],
    },
  });
  return { loop, steps, sent, previews, response };
}

test("repeated session updates initialize media once even while permission is pending", async (t) => {
  const permission = Promise.withResolvers();
  const ready = t.mock.fn(() => permission.promise);
  const { loop } = fixture({ ready });
  await loop.event({ type: "session.created" });
  const update = () => loop.event({ type: "session.updated" });
  const pending = [update(), update()];
  permission.resolve();
  await Promise.all(pending);
  await update();
  assert.equal(ready.mock.callCount(), 1);
});

test("hold advances one step per new image; release pauses, and speech interrupts a pending action", async () => {
  const { loop, steps, previews, response, sent } = fixture();
  await loop.ask("Scroll down");
  const first = response();
  await loop.event(first);
  assert.deepEqual(steps, [undefined]);
  await loop.run(true);
  await loop.event(first);
  assert.equal(steps.length, 2);
  await loop.event(response());
  assert.equal(steps.length, 3);
  const next = response();
  Object.assign(next.response.output[0], { name: "click", arguments: '{"x":600,"y":440}' });
  await loop.event(next);
  assert.equal(steps.length, 3);
  assert.equal(sent.filter((x) => x.type === "conversation.item.delete").length, 2);
  loop.pause();
  assert.deepEqual(
    previews.map((p) => p.image),
    ["snapshot 1", "snapshot 3"],
  );
  await loop.event({ type: "input_audio_buffer.speech_started", item_id: "v" });
  await loop.run();
  assert.equal(steps.length, 3);
  await loop.event({ type: "input_audio_buffer.committed", item_id: "v" });
  assert.equal(steps.length, 4);
  assert.equal(steps[3], undefined);
  assert.equal(sent.filter((x) => x.item?.type === "function_call_output").length, 3);
});

test("an unchanged window is captured again without resending the same image", async () => {
  const { loop, sent, response } = fixture({ step: async () => "same" });
  await loop.ask("Scroll down");
  await loop.event(response());
  await loop.run();
  assert.equal(sent.filter((x) => x.item?.content?.[0].type === "input_image").length, 1);
  assert.equal(sent.find((x) => x.item?.type === "function_call_output").item.output, "unchanged");
});

test("stop discards late responses and does not start again on a stale microphone commit", async () => {
  const { loop, steps, previews, response, sent } = fixture();
  await loop.ask("Click");
  const stale = response();
  await loop.event({ type: "input_audio_buffer.speech_started", item_id: "v" });
  await loop.cancel();
  await loop.event({ type: "input_audio_buffer.committed", item_id: "v" });
  assert.deepEqual(sent.at(-1), { type: "conversation.item.delete", item_id: "v" });
  await loop.ask("Scroll instead");
  await loop.event(stale);
  assert.equal(previews.length, 0);
  assert.equal(steps.length, 2);
  const parallel = response();
  parallel.response.output.push(parallel.response.output[0]);
  await assert.rejects(loop.event(parallel), /one complete action/);
});

test("pausing during the first capture preserves the request, not the stale image", async () => {
  const started = Promise.withResolvers();
  const capture = Promise.withResolvers();
  const { loop, sent } = fixture({
    step: async () => {
      if (started.done) return "new";
      started.done = true;
      started.resolve();
      return capture.promise;
    },
  });
  const asking = loop.ask("Pick a note");
  await started.promise;
  assert.equal(loop.canResume(), true);
  await loop.cancel();
  capture.resolve("stale");
  await asking;
  await loop.ask();
  assert.deepEqual(
    sent.flatMap((x) => x.item?.content ?? []),
    [
      { type: "input_text", text: "Pick a note" },
      { type: "input_image", image_url: "new" },
    ],
  );
});

test("Stop interrupts native work even when the Realtime channel cannot send", async () => {
  let interrupts = 0;
  const { loop } = fixture({
    interrupt: async () => {
      interrupts++;
    },
    send: (message) => {
      if (message.type === "response.cancel") throw new Error("closed");
    },
  });
  await loop.ask("Scroll");
  await assert.rejects(loop.cancel(), /closed/);
  assert.equal(interrupts, 2);
});

test("live tools cannot supply an app, arbitrary key chords, line breaks or off-window points", () => {
  assert.throws(() => actionFor("click", { x: 20, y: 12, app: "Other" }));
  assert.throws(() => actionFor("press_key", { key: "cmd+q" }));
  assert.throws(() => actionFor("type_text", { text: "text\n" }));
  assert.throws(() => actionFor("click", { x: 1000, y: 200 }));
  const frame = { x: 100, y: 50, w: 200, h: 150 };
  const observation = {
    frame,
    screenshot: { frame: { x: 90, y: 40, w: 220, h: 170 }, width: 440, height: 340, pixels_per_point: 2 },
  };
  assert.throws(() => deskAction(actionFor("click", { x: 0, y: 0 }), observation));
  const malformed = { frame, screenshot: { frame: { ...frame, h: 0 } } };
  assert.throws(() => deskAction(actionFor("click", { x: 500, y: 500 }), malformed), /screenshot frame/);
  assert.deepEqual(deskAction(actionFor("scroll", { x: 500, y: 500, direction: "down" }), observation), {
    type: "scroll",
    direction: "down",
    target: { point: { x: 100, y: 75 } },
  });
});
