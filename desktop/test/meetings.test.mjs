import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import vm from "node:vm";

const context = { window: {} };
const electronNet = {};
const electronApp = {};
const powerMonitor = new EventEmitter();
const recorder = {};
const pill = {};
const notices = [];
let finishChoice = 0;
vm.runInNewContext(await readFile(new URL("../segments.js", import.meta.url), "utf8"), context);

function segments(loud, until = 40_000) {
  const cut = context.window.createSegmenter(0);
  const found = [];
  for (let now = 100; now <= until; now += 100) {
    const segment = cut(now, loud(now));
    if (segment) found.push({ ...segment, end: now });
  }
  return [...found, { ...cut(until, false, true), end: until }];
}

test("segments end at the first pause after ten seconds, at thirty seconds otherwise, and flag speech", () => {
  assert.deepEqual(
    segments((now) => now < 12_000),
    [
      { at: 0, speech: true, end: 12_700 },
      { at: 12_700, speech: false, end: 22_700 },
      { at: 22_700, speech: false, end: 32_700 },
      { at: 32_700, speech: false, end: 40_000 },
    ],
  );
  assert.deepEqual(
    segments(() => true, 61_000).map(({ at, end }) => [at, end]),
    [
      [0, 30_000],
      [30_000, 60_000],
      [60_000, 61_000],
    ],
  );
  assert.equal(segments((now) => now === 5_000)[0].speech, false, "a click is not speech");
});

test("meeting detection counts only listed meeting apps, including browser helpers, and prefers call apps", async () => {
  mock.module("electron", {
    namedExports: {
      app: electronApp,
      dialog: { showMessageBox: async () => ({ response: finishChoice }) },
      net: electronNet,
      Menu: { getApplicationMenu() {} },
      Notification: class {
        constructor(options) {
          notices.push(options);
        }
        on() {}
        show() {}
      },
      powerMonitor,
      systemPreferences: { getMediaAccessStatus: () => "granted" },
    },
  });
  mock.module("../pill.mjs", {
    namedExports: {
      pillLevel() {},
      registerPill: (actions) => (pill.actions = actions),
      showPill: (state) => (pill.state = state),
    },
  });
  mock.module("../meeting-tray.mjs", {
    namedExports: { hideMeetingTray() {}, showMeetingTray() {}, trayRecording() {} },
  });
  mock.module("../desk.mjs", { namedExports: { startWhisper() {}, watchMicrophone() {} } });
  mock.module("../recorder.mjs", {
    namedExports: { registerRecorder() {}, startCapture: (options) => recorder.start(options) },
  });
  const { meetingApp } = await import("../meetings.mjs");
  assert.equal(meetingApp([{ bundle_id: "us.zoom.xos", pid: 1 }]), "Zoom");
  assert.equal(
    meetingApp([
      { bundle_id: null, pid: 2 },
      { bundle_id: "com.apple.VoiceMemos", pid: 3 },
      { bundle_id: "com.google.Chrome.helper", pid: 4 },
    ]),
    "Google Chrome",
  );
  assert.equal(meetingApp([{ bundle_id: "com.apple.WebKit.GPU", pid: 5 }]), undefined);
  assert.equal(meetingApp([{ bundle_id: "com.qm.desktop.helper", pid: 6 }]), undefined);
  assert.equal(
    meetingApp([
      { bundle_id: "com.google.Chrome.helper", pid: 7 },
      { bundle_id: "us.zoom.xos", pid: 8 },
    ]),
    "Zoom",
  );
  assert.equal(meetingApp([]), undefined);
});

test("a recording ends when the Mac goes to sleep, dated to the moment it slept", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "qm-sleep-"));
  electronApp.getPath = () => folder;
  await writeFile(path.join(folder, "meetings.json"), JSON.stringify({ automatic: false, local: false }));
  let enabled = true;
  const stopped = Promise.withResolvers();
  const json = (status, value) => new Response(JSON.stringify(value), { status });
  const request = async (pathname, method, _signal, _type, body) => {
    if (method === "GET") return json(200, pathname === "/api/meetings" ? { enabled } : {});
    if (pathname === "/api/meetings") return json(201, { path: `/meetings/${body.id}`, prompt: "" });
    if (pathname.endsWith("/stop")) stopped.resolve(body);
    return json(200, {});
  };
  let captureStopped = false;
  recorder.start = () => async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    captureStopped = true;
  };
  const { configureMeetings, meetingState, refreshMeetings, startMeeting, stopRecording } =
    await import("../meetings.mjs");
  configureMeetings({ request, openNotes() {}, publish() {} });
  t.after(async () => {
    enabled = false;
    await stopRecording();
    await refreshMeetings();
  });
  await refreshMeetings();
  await startMeeting();
  const slept = Date.now();
  powerMonitor.emit("suspend");
  const stop = await Promise.race([
    stopped.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("the recording kept going")), 2000)),
  ]);
  assert.ok(captureStopped, "capture stops before the meeting is ended");
  assert.ok(stop.endedAt >= slept && stop.endedAt < slept + 50, `ended at sleep (${stop.endedAt - slept} ms late)`);
  await stopRecording();
  assert.deepEqual(meetingState(), { recording: false });
});

test("a saved Gemini preference sends WebM only to a server that advertises Gemini", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "qm-gemini-"));
  electronApp.getPath = () => folder;
  await writeFile(path.join(folder, "meetings.json"), JSON.stringify({ automatic: false, provider: "gemini" }));
  const { configureMeetings, meetingMenu, quitRecording, refreshMeetings, startMeeting, stopRecording } =
    await import("../meetings.mjs");
  let settings = { enabled: true };
  const audio = Buffer.from("webm");
  const uploads = [];
  const stops = [];
  let retryAfter;
  let stalled;
  let concurrentFailure;
  let pendingBodyStatus;
  let captureStopped;
  let send;
  recorder.start = ({ segment, local }) => {
    send = segment;
    assert.equal(local, false);
    captureStopped = false;
    segment("others", 1234, audio);
    if (stalled && !concurrentFailure) segment("others", 2345, audio);
    return async () => (captureStopped = true);
  };
  configureMeetings({
    request: async (pathname, method, signal, type, body) => {
      if (method === "GET") return Response.json(pathname === "/api/meetings" ? settings : {});
      if (pathname === "/api/meetings") return Response.json({ path: `/meetings/${body.id}`, prompt: "" });
      if (pathname.endsWith("/stop")) stops.push(body);
      if (pathname.includes("/speech/gemini?")) {
        uploads.push([Object.fromEntries(new URL(pathname, "https://qm.test").searchParams), type, body]);
        if (stalled) {
          stalled.resolve();
          if (pendingBodyStatus)
            return new Response(
              new ReadableStream({
                start(stream) {
                  const cause = Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });
                  signal.addEventListener(
                    "abort",
                    () =>
                      stream.error(
                        Object.assign(new Error("Aborted", { cause }), { name: "AbortError", code: "ABORT_ERR" }),
                      ),
                    { once: true },
                  );
                },
              }),
              { status: pendingBodyStatus },
            );
          return new Promise((resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                if (concurrentFailure instanceof Error) reject(concurrentFailure);
                else if (concurrentFailure) resolve(concurrentFailure);
                else reject(signal.reason);
              },
              { once: true },
            );
          });
        }
        if (concurrentFailure) return concurrentFailure;
        if (retryAfter) {
          const seconds = retryAfter;
          retryAfter = undefined;
          return new Response(null, { status: 429, headers: { "retry-after": seconds } });
        }
      }
      return Response.json({ text: "Hello" });
    },
    openNotes() {},
    publish() {},
  });
  t.after(async () => {
    settings = { enabled: false };
    await quitRecording();
    await refreshMeetings();
  });
  await refreshMeetings();
  assert.equal(meetingMenu().find(({ id }) => id === "meeting-gemini").enabled, false);
  await assert.rejects(startMeeting(), /Gemini transcription is unavailable/);
  assert.deepEqual(uploads, []);
  settings.geminiTranscription = true;
  await refreshMeetings();
  assert.equal(meetingMenu().find(({ id }) => id === "meeting-gemini").checked, true);
  await startMeeting();
  await stopRecording();
  assert.deepEqual(uploads, [[{ speaker: "others", at: "1234" }, "audio/webm", audio]]);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  retryAfter = "60";
  await startMeeting();
  await nextTurn();
  t.mock.timers.tick(59_999);
  await nextTurn();
  assert.equal(uploads.length, 2, "no retry before the provider permits it");
  t.mock.timers.tick(1);
  await nextTurn();
  assert.deepEqual(uploads.slice(1), [uploads[0], uploads[0]], "retry the same clip without stopping");
  await stopRecording();
  assert.equal(stops.length, 2);

  retryAfter = "61";
  await startMeeting();
  await nextTurn();
  const endedAt = Date.now();
  const ending = stopRecording();
  await nextTurn();
  assert.equal(captureStopped, true);
  assert.equal(pill.state.endedAt, endedAt);
  assert.match(pill.state.retry, /429/);
  t.mock.timers.tick(60_000);
  await nextTurn();
  assert.equal(stops.length, 2, "Stop does not cut off the provider's wait");
  t.mock.timers.tick(1_000);
  await ending;
  assert.deepEqual(uploads.slice(3), [uploads[0], uploads[0]], "the pending clip is retried before notes are written");
  assert.deepEqual(stops.at(-1), { endedAt });

  stalled = Promise.withResolvers();
  await startMeeting();
  await stalled.promise;
  const skippedAt = Date.now();
  const skipping = stopRecording();
  await nextTurn();
  assert.equal(pill.state.draining, true);
  pill.actions.stop();
  await nextTurn();
  assert.equal(stops.length, 3, "Keep Waiting does not abandon uploads");
  t.mock.timers.tick(60_000);
  finishChoice = 1;
  pill.actions.stop();
  await skipping;
  assert.deepEqual(stops.at(-1), { endedAt: skippedAt });
  assert.match(notices.at(-1).body, /Transcription was not confirmed for 2 audio segments/);

  const errors = t.mock.method(console, "error", () => {});
  stalled = undefined;
  retryAfter = "3600";
  await startMeeting();
  await nextTurn();
  send("others", 2345, audio);
  send("me", 3456, audio);
  await nextTurn();
  assert.equal(uploads.at(-1)[0].speaker, "me");
  assert.match(pill.state.retry, /Computer audio.*429/);
  await quitRecording();
  assert.match(notices.at(-1).body, /Retry cancelled for 1 audio segment.*not confirmed for 1 audio segment/);
  for (const status of [200, 422, 503]) {
    pendingBodyStatus = status;
    stalled = Promise.withResolvers();
    await startMeeting();
    await stalled.promise;
    await nextTurn();
    await quitRecording();
    const notice = notices.at(-1).body;
    if (status === 200) assert.match(notice, /not confirmed for 2 audio segments/);
    else {
      assert.match(
        notice,
        status === 422 ? /1 audio segment could not be used/ : /Retry cancelled for 1 audio segment/,
      );
      assert.match(notice, /not confirmed for 1 audio segment/);
    }
    assert.doesNotMatch(notice, /HTTP|ERR_STREAM/);
    assert.match(
      String(errors.mock.calls.at(-1)?.arguments[1]),
      new RegExp(`Computer audio clip at 1234.*HTTP ${status}.*ERR_STREAM_PREMATURE_CLOSE`),
    );
  }
  assert.equal(stops.length, 8, "quitting cancels stalled Gemini bodies and still ends the meetings");
  pendingBodyStatus = undefined;
  for (const [failure, evidence, notice = /Transcription was not confirmed for 1 audio segment/] of [
    [
      new TypeError("private payload", { cause: Object.assign(new Error("private payload"), { code: "ECONNRESET" }) }),
      /request failed.*ECONNRESET/,
    ],
    [
      Response.json({ error: "dictation_unavailable", message: "private payload" }, { status: 503 }),
      /HTTP 503.*dictation_unavailable/,
      /Retry cancelled for 1 audio segment/,
    ],
    [
      Response.json({ error: "segment_rejected", message: "private payload" }, { status: 422 }),
      /HTTP 422.*segment_rejected/,
      /1 audio segment could not be used/,
    ],
    [new Response('"private payload'), /HTTP 200.*invalid JSON/, /Gemini transcription failed/],
    [new Error("ECONNRESET"), /request failed \(Error\)$/],
    [new TypeError("private payload", { cause: { code: "UND_ERR_SOCKET" } }), /request failed.*UND_ERR_SOCKET/],
    [
      Response.json({ error: "meetings_disabled", message: "private payload" }, { status: 404 }),
      /HTTP 404.*meetings_disabled/,
      /disabled for this account/,
    ],
  ]) {
    concurrentFailure = failure;
    stalled = Promise.withResolvers();
    await startMeeting();
    await stalled.promise;
    const ending = stopRecording();
    await nextTurn();
    pill.actions.stop();
    await ending;
    assert.match(notices.at(-1).body, notice);
    assert.doesNotMatch(notices.at(-1).body, /HTTP|Computer audio clip|ECONNRESET|private payload/);
    const logged = String(errors.mock.calls.at(-1)?.arguments[1]);
    assert.match(logged, /Computer audio clip at 1234/);
    assert.match(logged, evidence);
    assert.doesNotMatch(logged, /private payload/);
  }
  stalled = undefined;
  for (const [code, status, known] of [
    ["segment_rejected", 422, true],
    ["invalid_audio", 400, false],
    ["audio_too_large", 413, true],
  ]) {
    concurrentFailure = Response.json({ error: code, message: "private payload" }, { status });
    await startMeeting();
    await stopRecording();
    const notice = notices.at(-1).body;
    assert.match(notice, /1 audio segment could not be used/);
    const logged = String(errors.mock.calls.at(-1)?.arguments[1]);
    assert.ok(logged.includes(`Computer audio clip at 1234: HTTP ${status}`));
    assert.equal(logged.includes(code), known);
    assert.doesNotMatch(notice, /HTTP|private payload|not confirmed/);
  }
  assert.equal(stops.length, 18, "failed or unconfirmed clips do not prevent finalization");
});

test("a saved transcription model of the wrong size is downloaded again", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "qm-models-"));
  electronApp.getPath = () => folder;
  await writeFile(path.join(folder, "ggml-large-v3-turbo-q5_0.bin"), "truncated");
  const fetched = [];
  electronNet.fetch = async (url) => {
    fetched.push(url);
    return { ok: false, status: 404 };
  };
  const { downloadModel } = await import("../transcription.mjs");
  await assert.rejects(downloadModel(), { message: "Hugging Face answered HTTP 404" });
  assert.equal(fetched.length, 1);
  assert.deepEqual(await readdir(folder), ["ggml-large-v3-turbo-q5_0.bin"]);
});
