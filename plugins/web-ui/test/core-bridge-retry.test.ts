import { test } from "node:test";
import assert from "node:assert/strict";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { pollRun, RUN_IDLE_MS } from "../src/core-bridge.ts";
import { blankAssistant, drain, freshAcc, startClock } from "./core-bridge-fixture.ts";

test("a transient fetch failure mid-poll is retried — the turn still completes", async () => {
  const clock = startClock(1_000_000);

  let i = 0;
  globalThis.fetch = (async () => {
    i++;
    clock.now += 1_000;
    if (i === 1) return Response.json({ status: "running", result: null, partial: "he" });
    if (i <= 3) throw new TypeError("network error");
    return Response.json({ status: "done", result: { status: "ok", reply: "hello" }, partial: "hello" });
  }) as typeof fetch;

  const stream = createAssistantMessageEventStream();
  await pollRun(stream, blankAssistant(), "run-r1", freshAcc(clock.now));
  const final = await drain(stream);

  assert.equal(final.stopReason, "stop", "the transient failures did not fail the turn");
  const block = final.content[0];
  assert.equal(block?.type === "text" ? block.text : "", "hello");
  assert.ok(i >= 4, "polling resumed after the failures");
});

test("a transient 5xx mid-poll is retried — the turn still completes", async () => {
  const clock = startClock(2_000_000);

  let i = 0;
  globalThis.fetch = (async () => {
    i++;
    clock.now += 1_000;
    if (i <= 2) return Response.json({ error: "bad_gateway" }, { status: 502 });
    return Response.json({ status: "done", result: { status: "ok", reply: "ok!" }, partial: "ok!" });
  }) as typeof fetch;

  const stream = createAssistantMessageEventStream();
  await pollRun(stream, blankAssistant(), "run-r2", freshAcc(clock.now));
  const final = await drain(stream);

  assert.equal(final.stopReason, "stop");
  const block = final.content[0];
  assert.equal(block?.type === "text" ? block.text : "", "ok!");
});

test("a 4xx is definitive — the poll fails immediately without retrying", async () => {
  const clock = startClock(3_000_000);

  let i = 0;
  globalThis.fetch = (async () => {
    i++;
    return Response.json({ error: "forbidden" }, { status: i === 1 ? 403 : 404 });
  }) as typeof fetch;

  const stream = createAssistantMessageEventStream();
  await pollRun(stream, blankAssistant(), "run-r3", freshAcc(clock.now));
  const final = await drain(stream);

  assert.equal(final.stopReason, "error");
  assert.equal(final.errorMessage, "forbidden");
  assert.equal(i, 1, "no retries after a definitive 4xx");

  const hidden = createAssistantMessageEventStream();
  await pollRun(hidden, blankAssistant(), "run-r3", { ...freshAcc(clock.now), acc: "half a story" });
  const ended = await drain(hidden);
  assert.deepEqual([ended.stopReason, ended.content, i], ["stop", [{ type: "text", text: "" }], 2]);
});

test("persistent transient failures past the idle window fail with a timeout, not a crash", async () => {
  const clock = startClock(4_000_000);

  globalThis.fetch = (async () => {
    clock.now += RUN_IDLE_MS / 2;
    throw new TypeError("network down");
  }) as typeof fetch;

  const stream = createAssistantMessageEventStream();
  await pollRun(stream, blankAssistant(), "run-r4", freshAcc(clock.now));
  const final = await drain(stream);

  assert.equal(final.stopReason, "error");
  assert.equal(final.errorMessage, "Timed out waiting for the agent to respond.");
});

test("poll requests never put bearer credentials in the URL", async () => {
  const clock = startClock(5_000_000);

  const urls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    urls.push(String(input));
    clock.now += 1_000;
    return Response.json({ status: "done", result: { status: "ok", reply: "x" }, partial: "x" });
  }) as typeof fetch;

  const stream = createAssistantMessageEventStream();
  await pollRun(stream, blankAssistant(), "run-r5", freshAcc(clock.now));
  await drain(stream);

  assert.equal(urls.length, 1);
  assert.ok(urls[0]!.endsWith("/api/runs/run-r5"), urls[0]);
  assert.doesNotMatch(urls[0]!, /[?&](?:rt|token)=/);
});
