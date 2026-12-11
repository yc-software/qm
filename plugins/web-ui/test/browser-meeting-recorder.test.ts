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
  return { microphone, track, requests };
}

test("uploads standalone mic segments to the chosen provider before finishing", async (t) => {
  const { microphone, track, requests } = installBrowser(t);
  const states: BrowserMeetingRecorderState[] = [];
  const recorder = createBrowserMeetingRecorder((state) => states.push(state));
  assert.deepEqual(await recorder.start("gemini"), { path: "/s/notes" });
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
    assert.equal(url.pathname, `${meeting}/speech/gemini`);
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
  await recorder.start("openai");
  await assert.rejects(recorder.stop(true), /Try again/);
  assert.equal(states.at(-1)?.recording, true);
  assert.ok(track.stop.mock.callCount() > 0);
  await recorder.stop(true);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith("/stop")).length, 2);
  assert.equal(
    requests.some(({ url }) => url.pathname.includes("/speech")),
    false,
  );
  assert.equal(JSON.parse(String(requests.at(-1)?.init.body)).discard, true);

  await recorder.start("gemini");
  t.mock.timers.tick(15_000);
  await setImmediate();
  await recorder.stop();
  assert.deepEqual(
    requests.filter(({ url }) => url.pathname.includes("/speech")).map(({ url }) => url.pathname.split("/").slice(-2)),
    [["speech", "gemini"]],
  );
  assert.deepEqual(states.at(-1), { recording: false, path: "/s/notes", problem: "Provider unavailable" });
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
  await recorder.start("openai");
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
