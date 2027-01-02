import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import vm from "node:vm";

const context = { window: {} };
const electronNet = {};
const electronApp = {};
const powerMonitor = new EventEmitter();
const recorder = {};
const seen = { prompts: [] };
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
  mock.module("../pill.mjs", {
    namedExports: {
      pillLevel() {},
      registerPill: (handlers) => Object.assign(seen, handlers),
      showPill: (state) => seen.prompts.push(state?.leaving ? "Don't show again" : state?.prompt?.title),
    },
  });
  mock.module("../meeting-tray.mjs", {
    namedExports: { hideMeetingTray() {}, showMeetingTray() {}, trayRecording() {} },
  });
  mock.module("../desk.mjs", {
    namedExports: { startWhisper() {}, watchMicrophone: (changed) => void (seen.microphone = changed) },
  });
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
    if (method === "GET") return json(200, pathname === "/api/meetings" ? { enabled, openaiTranscription: true } : {});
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
  assert.deepEqual(meetingState(), { recording: false, provider: "openai", availableProviders: ["local", "openai"] });
});

test("the picker and File menu commit one preference before recording and never substitute a provider", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "qm-picker-"));
  electronApp.getPath = () => folder;
  const file = path.join(folder, "meetings.json");
  await writeFile(file, JSON.stringify({ automatic: false, local: false }));
  const {
    configureMeetings,
    meetingMenu,
    meetingState,
    refreshMeetings,
    setTranscriptionProvider,
    startMeeting,
    stopRecording,
  } = await import("../meetings.mjs");
  const settings = { enabled: false, openaiTranscription: false };
  const menu = (id) => meetingMenu().find((item) => item.id === `meeting-${id}`);
  const starts = [];
  recorder.start = ({ local }) => {
    starts.push(local);
    return async () => {};
  };
  configureMeetings({
    request: async (url, method) =>
      Response.json(method === "GET" && url === "/api/meetings" ? settings : { path: "/meetings/notes" }),
    openNotes() {},
    publish() {},
  });
  t.after(async () => {
    settings.enabled = false;
    await stopRecording();
    await refreshMeetings();
  });
  await refreshMeetings();
  assert.deepEqual(meetingState(), { recording: false, availableProviders: [] });
  settings.enabled = true;
  await assert.rejects(startMeeting(), /unavailable/);
  assert.equal(menu("openai").enabled, false);
  assert.equal(menu("start").enabled, false);
  await assert.rejects(startMeeting(), /unavailable/);
  await assert.rejects(setTranscriptionProvider("constructor"), /Invalid transcription provider/);
  assert.deepEqual(starts, []);
  settings.openaiTranscription = true;
  await refreshMeetings();
  const rejected = assert.rejects(setTranscriptionProvider("unknown"), /Invalid transcription provider/);
  const toggle = menu("automatic").click({ checked: true });
  await Promise.all([rejected, toggle, assert.rejects(startMeeting(), /Invalid transcription provider/)]);
  assert.deepEqual(starts, []);
  await Promise.all([setTranscriptionProvider("openai"), startMeeting()]);
  assert.deepEqual(starts, [false]);
  assert.equal(meetingState().provider, "openai");
  assert.equal(menu("openai").checked, true);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { automatic: true, local: false, prompting: true });
  await assert.rejects(setTranscriptionProvider("local"), /cannot change during a recording/);
});

test("after ×, Don't show again stops prompts until the File menu turns them back on", { timeout: 5000 }, async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "qm-prompting-"));
  electronApp.getPath = () => folder;
  const file = path.join(folder, "meetings.json");
  await writeFile(file, JSON.stringify({ local: false }));
  const { configureMeetings, meetingMenu, refreshMeetings } = await import("../meetings.mjs");
  const settings = { enabled: true };
  configureMeetings({ request: async () => Response.json(settings), openNotes() {}, publish() {} });
  t.after(async () => {
    settings.enabled = false;
    await refreshMeetings();
  });
  await refreshMeetings();
  seen.prompts.length = 0;
  const toggle = () => meetingMenu().find((item) => item.id === "meeting-prompting");
  const call = async (bundle, title) => {
    seen.microphone([]);
    seen.microphone([{ bundle_id: bundle, pid: 1 }]);
    do await new Promise((resolve) => setTimeout(resolve, 5));
    while (title && seen.prompts.at(-1) !== title);
  };
  await call("us.zoom.xos", "Zoom call");
  seen.dismiss();
  seen.gone();
  await call("com.microsoft.teams", "Microsoft Teams call");
  seen.dismiss();
  await call("com.apple.FaceTime", "FaceTime call");
  seen.gone();
  seen.dismiss();
  assert.equal(toggle().checked, true);
  await seen.never();
  assert.equal(toggle().checked, false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { automatic: false, local: false, prompting: false });
  await call("com.microsoft.teams");
  await toggle().click({ checked: true });
  await call("com.cisco.webex", "Webex call");
  seen.dismiss();
  await toggle().click({ checked: false });
  assert.deepEqual(
    seen.prompts.filter((shown, index) => shown !== seen.prompts[index - 1]),
    [
      "Zoom call",
      "Don't show again",
      undefined,
      "Microsoft Teams call",
      "Don't show again",
      "FaceTime call",
      "Don't show again",
      undefined,
      "Webex call",
      "Don't show again",
      undefined,
    ],
  );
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
