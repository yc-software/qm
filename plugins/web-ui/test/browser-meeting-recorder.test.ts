import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createBrowserMeetingRecorder, type BrowserMeetingRecorderState } from "../src/browser-meeting-recorder.ts";

class FakeRecorder {
  static isTypeSupported(type: string) {
    return type === "audio/webm";
  }

  state = "inactive";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;

  start(timeslice?: number) {
    assert.equal(timeslice, undefined);
    this.state = "recording";
  }

  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(["standalone segment"]) });
      this.onstop?.();
    });
  }
}

function installBrowser(t: TestContext, speechStatus = 200, failFirstStop = false) {
  const track = { stop: t.mock.fn() };
  const microphone = t.mock.fn(async (_constraints: MediaStreamConstraints) => ({
    active: true,
    getTracks: () => [track],
  }));
  for (const [key, value] of Object.entries({
    navigator: { mediaDevices: { getUserMedia: microphone } },
    window: new EventTarget(),
    MediaRecorder: FakeRecorder,
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const requests: { url: URL; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input, "https://qm.test");
    requests.push({ url, init });
    if (url.pathname === "/api/meetings") return Response.json({ path: "/s/notes" }, { status: 201 });
    if (url.pathname.endsWith("/stop") && failFirstStop) {
      failFirstStop = false;
      return Response.json({ message: "Try again" }, { status: 503 });
    }
    if (url.pathname.includes("/speech") && speechStatus !== 200)
      return Response.json({ message: "Provider unavailable" }, { status: speechStatus });
    return Response.json({});
  });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 10_000 });
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const timeout = new AbortController();
    setTimeout(() => timeout.abort(new DOMException("Request timed out", "TimeoutError")), ms);
    return timeout.signal;
  });
  return { microphone, track, requests };
}

test("uploads standalone mic segments to the chosen provider before finishing", async (t) => {
  const { microphone, track, requests } = installBrowser(t);
  const states: BrowserMeetingRecorderState[] = [];
  const recorder = createBrowserMeetingRecorder((state) => states.push(state));
  assert.deepEqual(await recorder.start(), { path: "/s/notes" });
  assert.equal(microphone.mock.calls[0]?.arguments[0].video, undefined);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(15_000);
    await setImmediate();
  }
  await recorder.stop();
  const { id } = JSON.parse(String(requests[0]?.init.body)) as { id: string };
  const meeting = `/api/meetings/${id}`;
  assert.equal(requests.filter(({ url }) => url.pathname === `${meeting}/alive`).length, 1);
  const uploads = requests.filter(({ url }) => url.pathname.includes("/speech"));
  assert.equal(uploads.length, 3);
  for (const [i, { url, init }] of uploads.entries()) {
    assert.equal(url.pathname, `${meeting}/speech`);
    assert.equal(url.searchParams.get("speaker"), "me");
    assert.equal(url.searchParams.get("at"), String(10_000 + i * 15_000));
    assert.equal(new Headers(init.headers).get("content-type"), "audio/webm");
    assert.equal(await (init.body as Blob).text(), "standalone segment");
  }
  assert.equal(requests.at(-1)?.url.pathname, `${meeting}/stop`);
  assert.equal(track.stop.mock.callCount() > 0, true);
  assert.equal(states.at(-1)?.recording, false);
});

test("discards without uploading the final audio and does not fallback after a provider error", async (t) => {
  const { requests, track } = installBrowser(t, 403, true);
  const states: BrowserMeetingRecorderState[] = [];
  const recorder = createBrowserMeetingRecorder((state) => states.push(state));
  await recorder.start();
  await assert.rejects(recorder.stop(true), /Try again/);
  assert.equal(states.at(-1)?.recording, false);
  assert.equal(states.at(-1)?.retryEnd, "discard");
  assert.ok(track.stop.mock.callCount() > 0);
  t.mock.timers.tick(1000);
  await recorder.stop();
  assert.equal(JSON.parse(String(requests.at(-1)?.init.body)).endedAt, 10_000);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith("/stop")).length, 2);
  assert.equal(
    requests.some(({ url }) => url.pathname.includes("/speech")),
    false,
  );
  assert.equal(JSON.parse(String(requests.at(-1)?.init.body)).discard, true);

  await recorder.start();
  t.mock.timers.tick(15_000);
  await setImmediate();
  await recorder.stop();
  assert.deepEqual(
    requests.filter(({ url }) => url.pathname.includes("/speech")).map(({ url }) => url.pathname.split("/").at(-1)),
    ["speech"],
  );
  assert.equal(states.at(-1)?.recording, false);
  assert.match(states.at(-1)?.problem ?? "", /Provider unavailable.*1 unfinished upload/);
});

test("retries only pre-append failures with Retry-After and keeps the clip and provider", async (t) => {
  installBrowser(t);
  const fetch = globalThis.fetch;
  const speech: { input: string; audio: BodyInit | null | undefined }[] = [];
  const refused = (status: number, error: string, retryAfter: string) =>
    Response.json({ error }, { status, headers: { "retry-after": retryAfter } });
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    if (!input.includes("/speech")) return fetch(input, init);
    speech.push({ input, audio: init.body });
    if (speech.length === 1) return refused(429, "provider_rate_limit", "3");
    if (speech.length === 2) return refused(503, "dictation_unavailable", "4");
    if (speech.length === 4) return new Response(null, { status: 503 });
    return Response.json({});
  });
  const states: BrowserMeetingRecorderState[] = [];
  const recorder = createBrowserMeetingRecorder((state) => states.push(state));
  await recorder.start();
  for (const [ms, attempts] of [
    [15_000, 1],
    [2_999, 1],
    [1, 2],
    [3_999, 2],
    [1, 3],
  ] as const) {
    t.mock.timers.tick(ms);
    await setImmediate();
    assert.equal(speech.length, attempts);
    assert.equal(states.at(-1)?.recording, true);
  }
  assert.ok(speech[0]!.input.endsWith("/speech?speaker=me&at=10000"));
  assert.deepEqual(speech, Array(3).fill(speech[0]));
  await recorder.stop();
  assert.equal(speech.length, 4, "an unclassified 503 must not retry a possibly delivered segment");
  assert.match(states.at(-1)?.problem ?? "", /1 unfinished upload/);
});

test("keeps the mic and queued clips through a long cooldown, then drains after Stop unless explicitly cancelled", async (t) => {
  const { requests, track } = installBrowser(t);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    if (!input.includes("/speech")) return fetch(input, init);
    requests.push({ url: new URL(input, "https://qm.test"), init });
    if (requests.filter(({ url }) => url.pathname.includes("/speech")).length === 1 || input.endsWith("at=7240000"))
      return Response.json({ error: "provider_rate_limit" }, { status: 429, headers: { "retry-after": "7200" } });
    return Response.json({});
  });
  const states: BrowserMeetingRecorderState[] = [];
  const recorder = createBrowserMeetingRecorder((state) => states.push(state));
  await recorder.start();
  t.mock.timers.tick(15_000);
  await setImmediate();
  assert.match(states.at(-1)?.problem ?? "", /1 audio clip pending/);
  t.mock.timers.tick(15_000);
  await setImmediate();
  assert.equal(track.stop.mock.callCount(), 0);
  const stopped = recorder.stop();
  await setImmediate();
  assert.ok(track.stop.mock.callCount() > 0);
  t.mock.timers.tick(7_184_999);
  await setImmediate();
  const speech = () => requests.filter(({ url }) => url.pathname.includes("/speech"));
  assert.equal(speech().length, 1);
  assert.equal(requests.at(-1)?.url.pathname.endsWith("/alive"), true);
  t.mock.timers.tick(1);
  await stopped;
  assert.deepEqual(
    speech().map(({ url }) => url.searchParams.get("at")),
    ["10000", "10000", "25000", "40000"],
  );
  assert.equal(JSON.parse(String(requests.at(-1)?.init.body)).endedAt, 40_000);
  assert.equal(states.at(-1)?.problem, undefined);
  t.mock.timers.tick(15_000);
  await recorder.start();
  const finishing = recorder.stop();
  await setImmediate();
  recorder.finishNow();
  await finishing;
  assert.match(states.at(-1)?.problem ?? "", /1 unfinished upload/);
});

test("a sustained outage stops new capture but preserves the full backlog and the provider's retry time", async (t) => {
  const { track } = installBrowser(t);
  const fetch = globalThis.fetch;
  const clips: number[] = [];
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    if (!input.includes("/speech")) return fetch(input, init);
    clips.push(Number(new URL(input, "https://qm.test").searchParams.get("at")));
    if (clips.length === 1)
      return Response.json({ error: "provider_rate_limit" }, { status: 429, headers: { "retry-after": "7200" } });
    return Response.json({});
  });
  const states: BrowserMeetingRecorderState[] = [];
  const recorder = createBrowserMeetingRecorder((state) => states.push(state));
  await recorder.start();
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(15_000);
    await setImmediate();
  }
  assert.ok(track.stop.mock.callCount() > 0);
  assert.equal(states.at(-1)?.draining, true);
  assert.match(states.at(-1)?.problem ?? "", /Microphone stopped.*40 audio clips pending/);
  t.mock.timers.tick(7_200_000 - 39 * 15_000 - 1);
  await setImmediate();
  assert.deepEqual(clips, [10_000]);
  t.mock.timers.tick(1);
  await recorder.stop();
  assert.deepEqual(
    clips.slice(1),
    Array.from({ length: 40 }, (_, i) => 10_000 + i * 15_000),
  );
  assert.equal(states.at(-1)?.recording, false);
});

test("a hung meeting start releases the microphone before the note would show Interrupted", async (t) => {
  const { track } = installBrowser(t);
  const fetch = globalThis.fetch;
  const blocked = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    if (!input.endsWith("/api/meetings")) return fetch(input, init);
    blocked.resolve();
    return new Promise<Response>((_, reject) =>
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
    );
  });
  const start = createBrowserMeetingRecorder(() => {}).start();
  await blocked.promise;
  t.mock.timers.tick(90_000);
  await assert.rejects(start, { name: "TimeoutError" });
  assert.ok(track.stop.mock.callCount() > 0);
});

test("sends older queued clips before newer audio after an upload stalls", async (t) => {
  const { requests } = installBrowser(t);
  const fetch = globalThis.fetch;
  const first = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) =>
    input.endsWith("&at=10000") ? first.promise : fetch(input, init),
  );
  const states: BrowserMeetingRecorderState[] = [];
  const recorder = createBrowserMeetingRecorder((state) => states.push(state));
  await recorder.start();
  for (const tick of [15_000, 15_000, 60_000]) {
    t.mock.timers.tick(tick);
    await setImmediate();
  }
  first.resolve(Response.json({}));
  await setImmediate();
  assert.equal(states.at(-1)?.recording, true);
  await recorder.stop();
  assert.equal(states.at(-1)?.problem, undefined);
  assert.deepEqual(
    requests.filter(({ url }) => url.pathname.includes("/speech")).map(({ url }) => url.searchParams.get("at")),
    ["25000", "40000", "100000"],
  );
});

test("leaving during Stop sends one keepalive finalization without waiting for the upload", async (t) => {
  const { requests } = installBrowser(t);
  const fetch = globalThis.fetch;
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    if (!input.includes("/speech")) return fetch(input, init);
    started.resolve();
    init.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
    return pending.promise;
  });
  const recorder = createBrowserMeetingRecorder(() => {});
  await recorder.start();
  const stopping = recorder.stop();
  await started.promise;
  t.mock.timers.tick(1000);
  window.dispatchEvent(new Event("pagehide"));
  const finish = requests.find(({ url }) => url.pathname.endsWith("/stop"));
  assert.equal(finish?.init.keepalive, true);
  assert.equal(JSON.parse(String(finish?.init.body)).endedAt, 10_000);
  await stopping;
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith("/stop")).length, 1);
});
