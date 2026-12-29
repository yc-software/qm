import { item } from "./item-fixture.ts";
import { streamingTextTail } from "../src/timeline.ts";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { makeRunResumeStreamFn, createRunSlot, requestStop, type AssistantWork } from "../src/core-bridge.ts";
import type { Api, Model, Context } from "@earendil-works/pi-ai";

const fetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetch;
});
const model = { id: "m", api: "anthropic", provider: "anthropic" } as unknown as Model<Api>;

test("stop before run discovery follows the run until server confirmation", async () => {
  const slot = createRunSlot();
  const terminal = Promise.withResolvers<Response>();
  const signalled = Promise.withResolvers<void>();
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("/signal")) {
      signalled.resolve();
      return new Response("{}");
    }
    return terminal.promise;
  }) as typeof globalThis.fetch;
  let requested = false;
  const fn = makeRunResumeStreamFn(
    "slow-read",
    undefined,
    () => {
      if (!requested) {
        requested = true;
        requestStop(slot);
      }
    },
    slot,
  );
  const stream = await fn(model, {} as Context, {});
  let settled = false;
  const result = stream.result().then((value) => {
    settled = true;
    return value as AssistantWork;
  });
  await signalled.promise;
  await sleep(30);
  const premature = settled;
  terminal.resolve(
    new Response(JSON.stringify({ status: "done", result: { status: "ok", stopped: true, reply: "" } })),
  );
  const final = await result;
  assert.equal(premature, false, "Stopped requires server confirmation");
  assert.equal(final.stopReason, "aborted");
  await sleep(0);
  assert.equal(slot.stopGeneration, null);
});

for (const status of [404, 409, 500]) {
  test(`stop discovery with HTTP ${status} never invents a stopped result`, async () => {
    const errors: string[] = [];
    const slot = createRunSlot((message) => errors.push(message));
    globalThis.fetch = (async (url: string) => {
      if (url.endsWith("/signal")) return new Response("{}", { status });
      return new Response(JSON.stringify({ status: "done", result: { status: "ok", reply: "completed normally" } }));
    }) as typeof globalThis.fetch;
    let requested = false;
    const fn = makeRunResumeStreamFn(
      "run",
      undefined,
      () => {
        if (!requested) {
          requested = true;
          requestStop(slot);
        }
      },
      slot,
    );
    const stream = await fn(model, {} as Context, {});
    const final = await stream.result();
    assert.equal(final.stopReason, "stop");
    assert.deepEqual(errors, status === 500 ? ["Could not request stop. Try again."] : []);
    await sleep(0);
    assert.equal(slot.stopGeneration, null);
  });
}

test("a stalled stop acknowledgment cannot delay confirmation or report a late error", async () => {
  const errors: string[] = [];
  const slot = createRunSlot((message) => errors.push(message));
  const signalReply = Promise.withResolvers<Response>();
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith("/signal")) return signalReply.promise;
    return new Response(JSON.stringify({ status: "done", result: { status: "ok", stopped: true } }));
  }) as typeof globalThis.fetch;
  let requested = false;
  const fn = makeRunResumeStreamFn(
    "run",
    undefined,
    () => {
      if (!requested) {
        requested = true;
        requestStop(slot);
      }
    },
    slot,
  );
  const stream = await fn(model, {} as Context, {});
  const result = stream.result();
  const first = await Promise.race([result, sleep(100).then(() => null)]);
  signalReply.reject(new TypeError("late transport failure"));
  await result;
  await sleep(0);
  assert.equal(first?.stopReason, "aborted");
  assert.deepEqual(errors, []);
});

test("the authoritative final answer replaces longer accumulated commentary", async () => {
  const commentary = "I will check this carefully.\n\nI will check this carefully.";
  const fn = makeRunResumeStreamFn("finished", {
    status: "done",
    partial: commentary + "\n\nOK",
    result: { status: "ok", reply: "OK" },
    activity: [
      {
        item: item("AgentMessage", {
          seq: 1,
          createdAt: 1,
          variant: "narration",
          text: "I will check this carefully.",
        }),
      },
      {
        item: item("AgentMessage", {
          seq: 2,
          createdAt: 2,
          variant: "narration",
          text: "I will check this carefully.",
        }),
      },
    ],
  });
  const stream = await fn(model, {} as Context, {});
  const final = (await stream.result()) as AssistantWork;
  assert.deepEqual(final.content, [{ type: "text", text: "OK" }]);
  assert.equal(final.work?.activity.length, 2);
});

test("a failure after commentary preserves only unfinished text outside its work fold", async () => {
  const fn = makeRunResumeStreamFn("failed", {
    status: "failed",
    partial: "Checking.\n\nUnfinished",
    result: { status: "failed", reason: "provider failed" },
    activity: [
      {
        item: item("AgentMessage", {
          seq: 1,
          createdAt: 1,
          variant: "narration",
          text: "Checking.",
          body: { phase: "commentary" },
        }),
      },
    ],
  });
  const stream = await fn(model, {} as Context, {});
  const final = (await stream.result()) as AssistantWork;
  assert.equal(final.stopReason, "error");
  const text = final.content[0];
  assert.equal(streamingTextTail(text?.type === "text" ? text.text : "", final.work!.activity), "Unfinished");
});

test("resume carries already visible text as its streaming animation baseline", async () => {
  const fn = makeRunResumeStreamFn(
    "resumed",
    { status: "done", partial: "Existing reply", result: { status: "ok", reply: "Existing reply and new text" } },
    undefined,
    undefined,
    "Existing",
  );
  const stream = await fn(model, {} as Context, {});
  assert.equal(((await stream.result()) as AssistantWork).streamingBaseline, "Existing reply");
});

test("requestStop targets the current submit generation, not a fixed flag", () => {
  const slot = createRunSlot();
  assert.equal(slot.stopGeneration, null);
  assert.equal(slot.generation, 0);
  requestStop(slot);
  assert.equal(slot.stopGeneration, slot.generation, "a Stop names the generation live at the moment it is pressed");
});
