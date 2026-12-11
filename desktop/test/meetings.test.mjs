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
      net: electronNet,
      Menu: { getApplicationMenu() {} },
      Notification: class {
        on() {}
        show() {}
      },
      powerMonitor,
      systemPreferences: { getMediaAccessStatus: () => "granted" },
    },
  });
  mock.module("../pill.mjs", { namedExports: { pillLevel() {}, registerPill() {}, showPill() {} } });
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
  const { configureMeetings, meetingMenu, refreshMeetings, startMeeting, stopRecording } =
    await import("../meetings.mjs");
  let settings = { enabled: true };
  const audio = Buffer.from("webm");
  const uploads = [];
  let stopped = 0;
  let throttles = 0;
  recorder.start = ({ segment, local }) => {
    assert.equal(local, false);
    segment("others", 1234, audio);
    return async () => {};
  };
  configureMeetings({
    request: async (pathname, method, _signal, type, body) => {
      if (method === "GET") return Response.json(pathname === "/api/meetings" ? settings : {});
      if (pathname === "/api/meetings") return Response.json({ path: `/meetings/${body.id}`, prompt: "" });
      if (pathname.endsWith("/stop")) stopped++;
      if (pathname.includes("/speech/gemini?")) {
        uploads.push([Object.fromEntries(new URL(pathname, "https://qm.test").searchParams), type, body]);
        if (throttles > 0) {
          throttles--;
          return new Response(null, { status: 429, headers: { "retry-after": "60" } });
        }
      }
      return Response.json({ text: "Hello" });
    },
    openNotes() {},
    publish() {},
  });
  t.after(async () => {
    settings = { enabled: false };
    await stopRecording();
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
  t.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const timeout = new AbortController();
    setTimeout(() => timeout.abort(), ms);
    return timeout.signal;
  });
  throttles = 1;
  await startMeeting();
  await nextTurn();
  t.mock.timers.tick(59_999);
  await nextTurn();
  assert.equal(uploads.length, 2, "no retry before the provider permits it");
  t.mock.timers.tick(1);
  await nextTurn();
  assert.deepEqual(uploads.slice(1), [uploads[0], uploads[0]], "retry the same clip without stopping");
  await stopRecording();
  assert.equal(stopped, 2);

  throttles = 2;
  await startMeeting();
  await nextTurn();
  const ending = stopRecording();
  t.mock.timers.tick(60_000);
  await ending;
  assert.equal(stopped, 3, "the provider timing out doesn't prevent the meeting write-up");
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
