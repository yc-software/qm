import { app, Menu, Notification, powerMonitor, systemPreferences } from "electron";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startWhisper, watchMicrophone } from "./desk.mjs";
import { callApps, callPrompt, scheduledPrompt } from "./meeting-prompt.mjs";
import { hideMeetingTray, showMeetingTray, trayRecording } from "./meeting-tray.mjs";
import { pillLevel, registerPill, showPill } from "./pill.mjs";
import { registerRecorder, startCapture } from "./recorder.mjs";
import { downloadModel } from "./transcription.mjs";

const meetingApps = [
  ["us.zoom.", "Zoom"],
  ["com.microsoft.teams", "Microsoft Teams"],
  ["com.apple.FaceTime", "FaceTime"],
  ["com.apple.avconferenced", "FaceTime"],
  ["com.cisco.webex", "Webex"],
  ["Cisco-Systems.Spark", "Webex"],
  ["com.tinyspeck.slackmacgap", "Slack"],
  ["com.hnc.Discord", "Discord"],
  ["net.whatsapp.WhatsApp", "WhatsApp"],
  ["desktop.WhatsApp", "WhatsApp"],
  ["com.google.Chrome", "Google Chrome"],
  ["com.microsoft.edgemac", "Microsoft Edge"],
  ["com.brave.Browser", "Brave"],
  ["company.thebrowser.Browser", "Arc"],
  ["company.thebrowser.dia", "Dia"],
  ["com.operasoftware.Opera", "Opera"],
  ["com.vivaldi.Vivaldi", "Vivaldi"],
  ["org.mozilla.firefox", "Firefox"],
];
const trackNames = { me: "Microphone", others: "Computer audio" };
const providerLabels = {
  local: "On this Mac · Whisper",
  openai: "OpenAI · GPT Transcribe",
  gemini: "Gemini Transcribe 1",
};
const meetingOverAfterMicReleasedMs = 20_000;
const detectionNoticeWaitsForCalendarTitleMs = 2_000;
const heartbeatEvery = 30_000;
const geminiSpeechDeadlineMs = 2 * heartbeatEvery;
const calendarEvery = 60_000;
const transient = new Set([408, 429, 500, 503, 504]);
const unusableSegment = new Set([
  "bad_request",
  "invalid_audio",
  "unsupported_audio",
  "audio_too_large",
  "payload_too_large",
  "segment_rejected",
]);

export function meetingApp(apps) {
  const bundles = apps.flatMap(({ bundle_id: bundle }) => (bundle ? [bundle] : []));
  return meetingApps.find(([prefix]) => bundles.some((bundle) => bundle.startsWith(prefix)))?.[1];
}

let request;
let openNotes;
let publish;
let enabled = false;
let automatic = false;
let provider = "local";
let settingsWrite;
let geminiAvailable = false;
let openaiAvailable = false;
let model;
let checks = 0;
let stopWatching;
let detectionProblem;
let meetingNow;
let meetingEnded;
let recording;
let notes;
let prompt;
let promptHidden;
let promptPending;
let calendarPoll;
const prompted = new Set();
const notices = new Set();

const settingsPath = () => path.join(app.getPath("userData"), "meetings.json");
const unfinishedPath = () => path.join(app.getPath("userData"), "meeting-unfinished.json");
const plural = (count) => (count === 1 ? "1 audio segment" : `${count} audio segments`);

function notify(title, body, action) {
  const notification = new Notification({
    title,
    body,
    ...(action ? { actions: [{ type: "button", text: action.label }] } : {}),
  });
  if (action) {
    notification.on("click", action.run);
    notification.on("action", action.run);
  }
  notices.add(notification);
  notification.on("close", () => notices.delete(notification));
  notification.show();
}

function problems(current) {
  return [
    ...Object.entries(current.tracks).map(([speaker, problem]) => `${trackNames[speaker]}: ${problem}`),
    ...(current.uploadProblem ? [`Upload retrying: ${current.uploadProblem}`] : []),
    ...(current.provider === "local" && model && !model.file
      ? [
          model.problem
            ? `Transcription model: ${model.problem}`
            : `Downloading transcription model: ${model.progress}%`,
        ]
      : []),
  ];
}

export const meetingState = () => ({
  provider: recording?.provider ?? provider,
  availableProviders: Object.keys(providerLabels).filter((choice) => enabled && !providerProblem(choice)),
  ...(recording
    ? {
        recording: true,
        startedAt: recording.startedAt,
        stopping: Boolean(recording.stopping),
        ...(recording.path ? { path: recording.path } : {}),
      }
    : { recording: false }),
});

function render() {
  for (const item of meetingMenu()) {
    const live = Menu.getApplicationMenu()?.getMenuItemById(item.id);
    if (live)
      Object.assign(live, {
        visible: item.visible,
        enabled: item.enabled,
        ...((item.type === "checkbox" || item.checked) && { checked: item.checked }),
      });
  }
  publish?.(meetingState());
  trayRecording(recording && { startedAt: recording.startedAt, stopping: Boolean(recording.stopping) });
  if (recording)
    showPill({
      startedAt: recording.startedAt,
      stopping: Boolean(recording.stopping),
      line: recording.line,
      problem: problems(recording)[0],
    });
  else if (prompt)
    showPill({
      prompt: { title: prompt.title, ...(prompt.detail ? { detail: prompt.detail } : { start: prompt.start }) },
    });
  else showPill(undefined);
}

function prepareModel() {
  model ??= { progress: 0 };
  model.ready ??= (async () => {
    for (let delay = 5000; provider === "local"; delay = Math.min(delay * 2, 300_000)) {
      try {
        model.file = await downloadModel((share) => {
          const progress = Math.floor(share * 100);
          if (progress === model.progress) return;
          model.progress = progress;
          render();
        });
        model.problem = undefined;
        render();
        return model.file;
      } catch (error) {
        console.error("QM could not download the transcription model", error);
        model.problem = error.message;
        render();
      }
      await sleep(delay);
    }
    model = undefined;
  })();
  return model.ready;
}

function saveSettings(change, changesProvider = false) {
  const write = (settingsWrite?.done ?? Promise.resolve()).then(async () => {
    const next = { automatic, provider, ...change() };
    const file = settingsPath();
    await writeFile(`${file}.tmp`, JSON.stringify(next));
    await rename(`${file}.tmp`, file);
    ({ automatic, provider } = next);
    if (provider === "local") void prepareModel();
    render();
  });
  const pending = {
    provider: changesProvider ? write : settingsWrite?.provider,
    done: write
      .catch(() => {})
      .then(() => {
        if (settingsWrite === pending) settingsWrite = undefined;
      }),
  };
  settingsWrite = pending;
  return write;
}

function settingNotSaved(error) {
  render();
  notify("Meeting setting not saved", error.message);
}

function providerProblem(choice) {
  if ((choice === "gemini" && !geminiAvailable) || (choice === "openai" && !openaiAvailable))
    return `${providerLabels[choice]} is unavailable. Choose another transcription model.`;
  return undefined;
}

export async function setTranscriptionProvider(choice) {
  if (typeof choice !== "string" || !Object.hasOwn(providerLabels, choice)) {
    throw new Error("Invalid transcription provider.");
  }
  await saveSettings(() => {
    if (!enabled) throw new Error("Meeting recording is not enabled for this account.");
    if (recording) throw new Error("Transcription provider cannot change during a recording.");
    const problem = providerProblem(choice);
    if (problem) throw new Error(problem);
    return { provider: choice };
  }, true);
}

async function readSettings() {
  await settingsWrite?.done;
  try {
    const saved = JSON.parse(await readFile(settingsPath(), "utf8"));
    const previous = saved.local === false ? "openai" : "local";
    return {
      automatic: saved.automatic === true,
      provider:
        typeof saved.provider === "string" && Object.hasOwn(providerLabels, saved.provider) ? saved.provider : previous,
    };
  } catch (error) {
    if (error.code !== "ENOENT") console.error("QM could not read meeting settings", error);
    return { automatic: false, provider: "local" };
  }
}

async function call(current, pathname, run, deadline) {
  const expired = () => {
    const problem = current.uploadProblem;
    current.uploadProblem = undefined;
    render();
    return Object.assign(
      new Error(problem ?? `${pathname}: Gemini did not finish transcribing this segment in time.`),
      { segmentOnly: true },
    );
  };
  const signal = deadline ? AbortSignal.any([deadline, current.quitting.signal]) : current.quitting.signal;
  for (let delay = 1000; ; delay = Math.min(delay * 2, 60_000)) {
    if (deadline?.aborted) throw expired();
    let response;
    let problem;
    try {
      response = await run();
    } catch (error) {
      problem = error.message;
    }
    if (response?.ok) {
      if (current.uploadProblem) {
        current.uploadProblem = undefined;
        render();
      }
      return response;
    }
    if (response) {
      const text = await response.text().catch((error) => `unreadable body: ${error.message}`);
      let code;
      let message;
      try {
        ({ error: code, message } = JSON.parse(text));
      } catch {
        code = undefined;
      }
      problem = `${pathname} answered HTTP ${response.status}: ${message ?? text}`;
      if (!transient.has(response.status))
        throw Object.assign(new Error(problem), { code, segmentOnly: unusableSegment.has(code) });
      if (deadline && response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        if (Number.isFinite(seconds) && seconds > 0) delay = Math.max(delay, Math.min(seconds * 1000, 60_000));
      }
    }
    if (deadline?.aborted) throw expired();
    if (current.uploadProblem !== problem) console.error("QM meeting upload retrying", problem);
    current.uploadProblem = problem;
    render();
    await sleep(delay, undefined, { signal }).catch(() => {
      throw deadline?.aborted ? expired() : new Error(problem);
    });
  }
}

function meeting(current) {
  current.created ??= call(current, "/api/meetings", () =>
    request("/api/meetings", "POST", undefined, "application/json", {
      id: current.id,
      startedAt: current.startedAt,
      ...(current.app ? { app: current.app } : {}),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
  ).then(async (response) => {
    ({ path: current.path, prompt: current.prompt } = await response.json());
    notes = current.path;
    render();
    await saveUnfinished(current);
    if (!current.stopping) current.beat = setInterval(() => void heartbeat(current), heartbeatEvery);
  });
  return current.created;
}

async function heartbeat(current) {
  if (current.stopping) return;
  try {
    const response = await request(`/api/meetings/${current.id}/alive`, "POST", undefined, "application/json", {});
    if (response.status === 409) {
      console.error("QM meeting was ended elsewhere", await response.text());
      return void stopRecording();
    }
    if (!response.ok) return console.error("QM meeting heartbeat failed", response.status);
    current.lastAt = Date.now();
    await saveUnfinished(current);
  } catch (error) {
    console.error("QM meeting heartbeat failed", error);
  }
}

async function saveUnfinished(current) {
  try {
    await writeFile(
      unfinishedPath(),
      JSON.stringify({ id: current.id, startedAt: current.startedAt, lastAt: current.lastAt ?? current.startedAt }),
    );
  } catch (error) {
    console.error("QM could not note the meeting in progress", error);
  }
}

async function endUnfinished() {
  let saved;
  try {
    saved = JSON.parse(await readFile(unfinishedPath(), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") console.error("QM could not read the unfinished meeting", error);
    return;
  }
  const endedAt = Number.isSafeInteger(saved?.lastAt) && saved.lastAt > 0 ? saved.lastAt : Date.now();
  try {
    const response = await request(`/api/meetings/${saved.id}/stop`, "POST", undefined, "application/json", {
      endedAt,
    });
    if (!response.ok && transient.has(response.status))
      return console.error("QM will retry ending the interrupted meeting", response.status);
    if (!response.ok) console.error("QM could not end the interrupted meeting", response.status, await response.text());
  } catch (error) {
    return console.error("QM will retry ending the interrupted meeting", error);
  }
  await rm(unfinishedPath(), { force: true });
}

function fail(current, error) {
  console.error("QM meeting recording failed", error);
  current.failures.push(error.message);
  void stopRecording();
}

async function transcribeHere(current, pcm) {
  if (typeof pcm === "string")
    throw Object.assign(new Error(`The audio could not be decoded (${pcm})`), { segmentOnly: true });
  const { signal } = current.quitting;
  const file = await Promise.race([
    prepareModel(),
    new Promise((_, reject) => {
      const quit = () => reject(new Error("QM quit before the transcription model was ready"));
      if (signal.aborted) quit();
      signal.addEventListener("abort", quit, { once: true });
    }),
  ]);
  current.whisper ??= startWhisper(file);
  return current.whisper.transcribe(pcm, current.prompt ?? "");
}

function upload(current, speaker, at, bytes) {
  current.uploads[speaker] = current.uploads[speaker].then(async () => {
    if (current.failures.length) return;
    try {
      await meeting(current);
    } catch (error) {
      return fail(current, error);
    }
    try {
      const local = current.provider === "local";
      const body = local ? { text: await transcribeHere(current, bytes) } : bytes;
      if (body.text === "") return;
      const gemini = current.provider === "gemini";
      const pathname = `/api/meetings/${current.id}/speech${gemini ? "/gemini" : ""}`;
      const query = new URLSearchParams({ speaker, at: String(at) });
      const deadline = gemini
        ? AbortSignal.any([AbortSignal.timeout(geminiSpeechDeadlineMs), current.geminiDrain.signal])
        : undefined;
      const response = await call(
        current,
        pathname,
        () => request(`${pathname}?${query}`, "POST", deadline, local ? "application/json" : "audio/webm", body),
        deadline,
      );
      const heard = await response.json();
      current.prompt = heard.prompt;
      current.lastAt = Date.now();
      await saveUnfinished(current);
      if (heard.text) {
        current.line = heard.text;
        render();
      }
    } catch (error) {
      if (!error.segmentOnly) return fail(current, error);
      console.error("QM skipped a meeting segment", error);
      current.dropped.push(error.message);
    }
  });
}

function trackProblem(current, speaker, problem) {
  current.tracks[speaker] = problem;
  render();
  if (Object.keys(current.tracks).length === 2) fail(current, new Error(Object.values(current.tracks).join(" ")));
  else notify(`${trackNames[speaker]} is not being recorded`, problem);
}

async function afterSettingsSaved(run) {
  while (settingsWrite) {
    const { provider: providerWrite, done } = settingsWrite;
    await providerWrite;
    await done;
  }
  return run();
}

function startUnavailable(error) {
  if (!recording && enabled) notify("Meeting recording unavailable", error.message);
}

function startFromDesktop(detected) {
  if (recording || !enabled) return Promise.resolve();
  return afterSettingsSaved(() => startRecording(detected)).catch(startUnavailable);
}

function startRecording(detected) {
  if (recording) throw new Error("A meeting is already being recorded.");
  if (!enabled) throw new Error("Meeting recording is not enabled for this account.");
  dismissPrompt();
  const problem = providerProblem(provider);
  if (problem) throw new Error(problem);
  const current = {
    id: randomUUID(),
    startedAt: Date.now(),
    app: detected,
    detected: Boolean(detected),
    provider,
    dropped: [],
    failures: [],
    tracks: {},
    uploads: { me: Promise.resolve(), others: Promise.resolve() },
    quitting: new AbortController(),
    geminiDrain: new AbortController(),
  };
  recording = current;
  meeting(current).catch((error) => fail(current, error));
  render();
  void capture(current);
  return current;
}

async function capture(current) {
  if (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("microphone") !== "granted")
    await systemPreferences.askForMediaAccess("microphone");
  if (recording !== current || current.stopping) return;
  current.stopCapture = startCapture({
    segment: (speaker, at, bytes) => upload(current, speaker, at, bytes),
    track: (speaker, problem) => trackProblem(current, speaker, problem),
    level: (speaker, level) => pillLevel(speaker, level),
    local: current.provider === "local",
  });
  if (current.detected && !meetingNow) endMeetingSoon();
}

export function stopRecording(discard = false) {
  const current = recording;
  if (!current) return Promise.resolve();
  if (current.stopping) return current.stopping;
  clearTimeout(meetingEnded);
  current.stopping = finishRecording(current, Date.now(), discard);
  render();
  return current.stopping;
}

async function finishRecording(current, endedAt, discard = false) {
  clearInterval(current.beat);
  const drain =
    current.provider === "gemini" ? setTimeout(() => current.geminiDrain.abort(), geminiSpeechDeadlineMs) : undefined;
  try {
    await current.stopCapture?.();
    await Promise.all(Object.values(current.uploads));
  } finally {
    clearTimeout(drain);
  }
  current.whisper?.stop();
  try {
    await current.created;
    await call(current, `/api/meetings/${current.id}/stop`, () =>
      request(`/api/meetings/${current.id}/stop`, "POST", undefined, "application/json", {
        endedAt,
        ...(discard && { discard: true }),
      }),
    );
    await rm(unfinishedPath(), { force: true });
  } catch (error) {
    if (!current.failures.includes(error.message)) {
      console.error("QM could not end the meeting", error);
      current.failures.push(error.message);
    }
  }
  recording = undefined;
  render();
  const open = current.path && { label: "Open Notes", run: () => openNotes(current.path) };
  const dropped =
    current.dropped.length > 0 &&
    `${plural(current.dropped.length)} could not be used: ${[...new Set(current.dropped)].join(" ")}`;
  if (current.failures.length)
    notify("Meeting recording failed", [...current.failures, dropped].filter(Boolean).join(" "), open);
  else if (!discard) notify("Meeting recorded", ["QM is writing notes.", dropped].filter(Boolean).join(" "), open);
}

export async function quitRecording() {
  const current = recording;
  if (!current) return;
  current.quitting.abort();
  await stopRecording();
}

export const isRecording = () => Boolean(recording);

function endMeetingSoon() {
  clearTimeout(meetingEnded);
  meetingEnded = setTimeout(() => {
    if (recording?.detected) void stopRecording();
  }, meetingOverAfterMicReleasedMs);
}

async function calendar() {
  const response = await request("/api/meeting-calendar", "GET");
  return response.ok ? response.json() : undefined;
}

async function calendarEvent() {
  const answer = calendar().then((found) =>
    found?.title ? { title: found.title, id: found.id ?? undefined } : undefined,
  );
  const late = new Promise((resolve) => setTimeout(resolve, detectionNoticeWaitsForCalendarTitleMs));
  return Promise.race([answer, late]).catch((error) => {
    console.error("QM could not look up the calendar event under way", error);
  });
}

function offer(next) {
  if (recording || !enabled) return;
  clearTimeout(promptHidden);
  prompt = next;
  promptHidden = setTimeout(dismissPrompt, Math.max(0, next.hideAt - Date.now()));
  render();
}

function dismissPrompt() {
  if (!prompt) return;
  clearTimeout(promptHidden);
  prompt = undefined;
  render();
}

async function takeNotes() {
  const chosen = prompt;
  if (!chosen) return;
  const current = await startFromDesktop(chosen.app);
  void current?.created.then(
    () => openNotes(current.path),
    () => {},
  );
}

async function checkCalendar() {
  if (!enabled || recording) return;
  let found;
  try {
    found = await calendar();
  } catch (error) {
    return console.error("QM could not check the calendar", error);
  }
  const plan = scheduledPrompt(found?.next, Date.now(), prompted);
  if (!plan) return;
  const { id, title, start } = found.next;
  clearTimeout(promptPending);
  promptPending = setTimeout(() => {
    if (recording || prompted.has(id)) return;
    prompted.add(id);
    offer({ key: id, title, start, hideAt: plan.hideAt });
  }, plan.delay);
}

function microphoneChanged(apps) {
  const name = meetingApp(apps);
  const began = name && name !== meetingNow;
  if (name) clearTimeout(meetingEnded);
  else if (meetingNow && recording?.detected) endMeetingSoon();
  else if (meetingNow && prompt?.app === meetingNow) dismissPrompt();
  meetingNow = name;
  if (!began || recording) return;
  void afterSettingsSaved(async () => {
    if (meetingNow !== name || recording || !enabled) return;
    if (automatic && callApps.has(name)) return void startRecording(name);
    const event = await calendarEvent();
    if (meetingNow !== name || recording) return;
    if (prompt && event?.id === prompt.key) {
      prompt = { ...prompt, app: name };
      return;
    }
    const next = callPrompt(name, event, Date.now(), prompted);
    if (!next) return;
    prompted.add(next.key);
    offer(next);
  }).catch(startUnavailable);
}

export function meetingMenu() {
  return [
    {
      id: "meeting-start",
      label: "Start Recording",
      visible: enabled && !recording,
      enabled: true,
      click: () => void startFromDesktop(),
    },
    {
      id: "meeting-stop",
      label: "Stop Recording",
      visible: Boolean(recording),
      enabled: !recording?.stopping,
      click: () => void stopRecording(),
    },
    {
      id: "meeting-notes",
      label: "Open Meeting Notes",
      visible: enabled,
      enabled: Boolean(notes),
      click: () => openNotes(notes),
    },
    { id: "meeting-settings", type: "separator", visible: enabled },
    ...Object.entries(providerLabels).map(([choice, label]) => ({
      id: `meeting-${choice}`,
      label,
      type: "radio",
      checked: provider === choice,
      visible: enabled && (choice !== "gemini" || geminiAvailable || provider === choice),
      enabled: !recording && !providerProblem(choice),
      click: () => setTranscriptionProvider(choice).catch(settingNotSaved),
    })),
    {
      id: "meeting-automatic",
      label: "Record Meetings Automatically",
      type: "checkbox",
      checked: automatic,
      visible: enabled,
      enabled: true,
      click: ({ checked }) => saveSettings(() => ({ automatic: checked })).catch(settingNotSaved),
    },
  ];
}

export async function startMeeting() {
  if (!enabled) await refreshMeetings();
  const current = await afterSettingsSaved(() => startRecording());
  await current.created;
  return { path: current.path };
}

export function configureMeetings(options) {
  ({ request, openNotes, publish } = options);
  registerRecorder();
  powerMonitor.on("suspend", () => void stopRecording());
  registerPill({
    open: () => recording?.path && openNotes(recording.path),
    stop: () => void stopRecording(),
    take: takeNotes,
    dismiss: dismissPrompt,
  });
}

export async function refreshMeetings() {
  if (recording) return;
  const check = ++checks;
  let settings;
  try {
    const response = await request("/api/meetings", "GET");
    if (!response.ok) throw new Error(`/api/meetings answered HTTP ${response.status}: ${await response.text()}`);
    settings = await response.json();
  } catch (error) {
    console.error("QM could not check meeting recording", error);
    return;
  }
  if (check !== checks || recording) return;
  const next = settings.enabled === true;
  if (next) await endUnfinished();
  if (check !== checks || recording) return;
  const gemini = next && settings.geminiTranscription === true;
  const openai = next && (settings.openaiTranscription === true || settings.openaiTranscription === undefined);
  if (next === enabled) {
    if (gemini !== geminiAvailable || openai !== openaiAvailable) {
      geminiAvailable = gemini;
      openaiAvailable = openai;
      render();
    }
    return;
  }
  const saved = next ? await readSettings() : undefined;
  if (check !== checks || recording) return;
  if (saved) ({ automatic, provider } = saved);
  geminiAvailable = gemini;
  openaiAvailable = openai;
  enabled = next;
  if (enabled) {
    if (provider === "local") void prepareModel();
    showMeetingTray({
      request,
      open: (pathname) => (pathname ? openNotes(pathname) : app.emit("activate")),
      start: () => void startFromDesktop(),
      stop: () => void stopRecording(),
    });
    calendarPoll = setInterval(() => void checkCalendar(), calendarEvery);
    void checkCalendar();
    stopWatching = watchMicrophone(microphoneChanged, (problem) => {
      console.error("QM meeting detection problem", problem);
      if (!detectionProblem) notify("Meeting detection unavailable", problem);
      detectionProblem = problem;
    });
  } else {
    stopWatching?.();
    hideMeetingTray();
    clearInterval(calendarPoll);
    clearTimeout(promptPending);
    dismissPrompt();
    stopWatching = detectionProblem = meetingNow = notes = calendarPoll = undefined;
  }
  render();
}
