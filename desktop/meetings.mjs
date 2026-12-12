import { app, dialog, Menu, Notification, powerMonitor, systemPreferences } from "electron";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startWhisper, watchMicrophone } from "./desk.mjs";
import meetingClipErrors from "./meeting-clip-errors.json" with { type: "json" };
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
const meetingOverAfterMicReleasedMs = 20_000;
const detectionNoticeWaitsForCalendarTitleMs = 2_000;
const heartbeatEvery = 30_000;
const calendarEvery = 60_000;
const geminiUnavailable = "Gemini transcription is unavailable. Choose another transcription option in the File menu.";
const transient = new Set([408, 429, 500, 503, 504]);
const { invalidAudio, audioTooLarge, ...diagnosticCodes } = meetingClipErrors;
const unusableSegment = new Set([
  meetingClipErrors.badRequest,
  invalidAudio,
  meetingClipErrors.unsupportedAudio,
  audioTooLarge,
  meetingClipErrors.payloadTooLarge,
  meetingClipErrors.segmentRejected,
]);
const clipResponseCodes = new Set(Object.values(diagnosticCodes));
const clipTransportCodes = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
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
let geminiAvailable = false;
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
    ...[...current.retries.values()].map((problem) => `Upload retrying: ${problem}`),
    ...(current.provider === "local" && model && !model.file
      ? [
          model.problem
            ? `Transcription model: ${model.problem}`
            : `Downloading transcription model: ${model.progress}%`,
        ]
      : []),
  ];
}

export const meetingState = () =>
  recording
    ? {
        recording: true,
        startedAt: recording.startedAt,
        stopping: Boolean(recording.stopping),
        ...(recording.path ? { path: recording.path } : {}),
      }
    : { recording: false };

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
      endedAt: recording.endedAt,
      draining: Boolean(recording.draining),
      retry: [...recording.retries.values()].join(" "),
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

async function saveSettings(change) {
  ({ automatic, provider } = { automatic, provider, ...change });
  if (provider === "local") void prepareModel();
  try {
    await writeFile(`${settingsPath()}.tmp`, JSON.stringify({ automatic, provider }));
    await rename(`${settingsPath()}.tmp`, settingsPath());
  } catch (error) {
    notify("Meeting setting not saved", error.message);
  }
  render();
}

async function readSettings() {
  try {
    const saved = JSON.parse(await readFile(settingsPath(), "utf8"));
    const previous = saved.local === false ? "openai" : "local";
    return {
      automatic: saved.automatic === true,
      provider: ["local", "openai", "gemini"].includes(saved.provider) ? saved.provider : previous,
    };
  } catch (error) {
    if (error.code !== "ENOENT") console.error("QM could not read meeting settings", error);
    return { automatic: false, provider: "local" };
  }
}

function clipProblem(stage, error) {
  let type = "Error";
  if (error instanceof SyntaxError) type = "SyntaxError";
  else if (error instanceof TypeError) type = "TypeError";
  const code = [error?.code, error?.cause?.code].find((value) => clipTransportCodes.has(value));
  return `${stage} (${code ? `${type}, ${code}` : type})`;
}

async function call(current, pathname, run, clip) {
  const audioSignal = clip?.signal;
  const signal = audioSignal ?? current.quitting.signal;
  const track = clip?.speaker ?? pathname;
  for (let delay = 1000; ; delay = Math.min(delay * 2, 60_000)) {
    audioSignal?.throwIfAborted();
    let wait = delay;
    let response;
    let problem;
    try {
      response = await run();
    } catch (error) {
      if (audioSignal?.aborted && error === audioSignal.reason) throw error;
      problem = clip ? `${clip.label}: ${clipProblem("request failed", error)}` : error.message;
    }
    const rejected = response && !response.ok && !transient.has(response.status);
    if ((response?.ok || rejected) && current.retries.delete(track)) render();
    if (response?.ok) return response;
    if (response) {
      const status = `${clip?.label ?? pathname}: HTTP ${response.status}`;
      let bodyProblem;
      const text = await response.text().catch((error) => {
        if (!clip) return `unreadable body: ${error.message}`;
        bodyProblem = clipProblem("error response could not be read", error);
        return "";
      });
      let code;
      let message;
      try {
        ({ error: code, message } = JSON.parse(text));
      } catch {
        code = undefined;
      }
      problem = clip
        ? [status, clipResponseCodes.has(code) && `(${code})`, bodyProblem].filter(Boolean).join(" ")
        : `${pathname} answered HTTP ${response.status}: ${message ?? text}`;
      if (rejected)
        throw Object.assign(new Error(problem), {
          confirmedFailure: true,
          segmentOnly: unusableSegment.has(code) || (clip && response.status === 422),
        });
      if (audioSignal && response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        if (Number.isFinite(seconds) && seconds > 0) wait = Math.max(delay, seconds * 1000);
      }
    }
    if (!audioSignal?.aborted) {
      if (current.retries.get(track) !== problem) console.error("QM meeting upload retrying", problem);
      current.retries.set(track, problem);
      render();
    }
    await sleep(wait, undefined, { signal }).catch(() => {
      throw Object.assign(new Error(problem), { retryCancelled: Boolean(response) });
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
      JSON.stringify({
        id: current.id,
        startedAt: current.startedAt,
        lastAt: current.endedAt ?? current.lastAt ?? current.startedAt,
      }),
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

function fail(current, error, message = error.message) {
  console.error("QM meeting recording failed", error);
  current.failures.push(message);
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
    const audioSignal = current.geminiAudio?.signal;
    const clip = audioSignal && { signal: audioSignal, speaker, label: `${trackNames[speaker]} clip at ${at}` };
    try {
      const local = current.provider === "local";
      const body = local ? { text: await transcribeHere(current, bytes) } : bytes;
      if (body.text === "") return;
      const pathname = `/api/meetings/${current.id}/speech${audioSignal ? "/gemini" : ""}`;
      const query = new URLSearchParams({ speaker, at: String(at) });
      const response = await call(
        current,
        pathname,
        () => request(`${pathname}?${query}`, "POST", audioSignal, local ? "application/json" : "audio/webm", body),
        clip,
      );
      const heard = await response.json().catch((error) => {
        if (!clip) throw error;
        const confirmedFailure = error instanceof SyntaxError;
        const stage = confirmedFailure ? "invalid JSON" : "response could not be read";
        throw Object.assign(new Error(`${clip.label}: HTTP ${response.status} ${clipProblem(stage, error)}`), {
          confirmedFailure,
        });
      });
      current.prompt = heard.prompt;
      current.lastAt = Date.now();
      await saveUnfinished(current);
      if (heard.text) {
        current.line = heard.text;
        render();
      }
    } catch (error) {
      if (audioSignal?.aborted && !error.confirmedFailure) {
        if (error.retryCancelled) {
          current.cancelledRetries++;
          return console.error("QM meeting retry cancelled after failed upload", error.message);
        }
        current.unconfirmed++;
        if (error !== audioSignal.reason)
          console.error("QM meeting upload unconfirmed after cancellation", error.message);
        return;
      }
      if (!error.segmentOnly) return fail(current, error, clip ? "Gemini transcription failed." : error.message);
      console.error("QM skipped a meeting segment", error);
      current.dropped.push(error.message);
    } finally {
      if (clip && current.retries.delete(speaker)) render();
    }
  });
}

function trackProblem(current, speaker, problem) {
  current.tracks[speaker] = problem;
  render();
  if (Object.keys(current.tracks).length === 2) fail(current, new Error(Object.values(current.tracks).join(" ")));
  else notify(`${trackNames[speaker]} is not being recorded`, problem);
}

function startRecording(detected) {
  if (recording || !enabled) return undefined;
  dismissPrompt();
  if (provider === "gemini" && !geminiAvailable) {
    notify("Meeting recording unavailable", geminiUnavailable);
    return undefined;
  }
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
    geminiAudio: provider === "gemini" ? new AbortController() : undefined,
    retries: new Map(),
    cancelledRetries: 0,
    unconfirmed: 0,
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
  current.endedAt = Date.now();
  current.stopping = finishRecording(current, discard);
  render();
  return current.stopping;
}

async function finishRecording(current, discard) {
  clearInterval(current.beat);
  await current.stopCapture?.();
  if (current.geminiAudio && discard) current.geminiAudio.abort();
  if (current.geminiAudio && !current.geminiAudio.signal.aborted) {
    current.draining = true;
    render();
  }
  if (current.geminiAudio && current.path) await saveUnfinished(current);
  await Promise.all(Object.values(current.uploads));
  current.draining = false;
  render();
  current.whisper?.stop();
  try {
    await current.created;
    await call(current, `/api/meetings/${current.id}/stop`, () =>
      request(`/api/meetings/${current.id}/stop`, "POST", undefined, "application/json", {
        endedAt: current.endedAt,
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
  const missing = [
    current.dropped.length > 0 &&
      `${plural(current.dropped.length)} could not be used${current.geminiAudio ? "." : `: ${[...new Set(current.dropped)].join(" ")}`}`,
    current.cancelledRetries > 0 && `Retry cancelled for ${plural(current.cancelledRetries)}.`,
    current.unconfirmed > 0 && `Transcription was not confirmed for ${plural(current.unconfirmed)}.`,
  ].filter(Boolean);
  if (current.failures.length) notify("Meeting recording failed", [...current.failures, ...missing].join(" "), open);
  else if (!discard) notify("Meeting recorded", ["QM is writing notes.", ...missing].join(" "), open);
}

async function stopFromPill() {
  const current = recording;
  if (!current?.stopping) return stopRecording();
  if (!current.draining || current.geminiAudio.signal.aborted) return;
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: "Finish without the remaining audio?",
    detail:
      "QM will write notes from the transcript it has. The remaining audio may be missing and cannot be recovered.",
    buttons: ["Keep Waiting", "Finish Anyway"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1 || recording !== current || !current.draining) return;
  current.geminiAudio.abort();
  current.draining = false;
  render();
}

export async function quitRecording() {
  const current = recording;
  if (!current) return;
  current.geminiAudio?.abort();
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

function takeNotes() {
  const chosen = prompt;
  if (!chosen) return;
  const current = startRecording(chosen.app);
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
  if (automatic && callApps.has(name)) return void startRecording(name);
  void calendarEvent().then((event) => {
    if (meetingNow !== name || recording) return;
    if (prompt && event?.id === prompt.key) {
      prompt = { ...prompt, app: name };
      return;
    }
    const next = callPrompt(name, event, Date.now(), prompted);
    if (!next) return;
    prompted.add(next.key);
    offer(next);
  });
}

export function meetingMenu() {
  return [
    {
      id: "meeting-start",
      label: "Start Recording",
      visible: enabled && !recording,
      enabled: true,
      click: () => void startRecording(),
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
    ...Object.entries({
      local: "Transcribe on This Mac",
      openai: "Transcribe with OpenAI",
      gemini: "Transcribe with Gemini",
    }).map(([choice, label]) => ({
      id: `meeting-${choice}`,
      label,
      type: "radio",
      checked: provider === choice,
      visible: enabled && (choice !== "gemini" || geminiAvailable || provider === choice),
      enabled: !recording && (choice !== "gemini" || geminiAvailable),
      click: () => void saveSettings({ provider: choice }),
    })),
    {
      id: "meeting-automatic",
      label: "Record Meetings Automatically",
      type: "checkbox",
      checked: automatic,
      visible: enabled,
      enabled: true,
      click: (item) => void saveSettings({ automatic: item.checked }),
    },
  ];
}

export async function startMeeting() {
  if (!enabled) await refreshMeetings();
  if (!enabled) throw new Error("Meeting recording is not enabled for this account.");
  if (recording) throw new Error("A meeting is already being recorded.");
  if (provider === "gemini" && !geminiAvailable) throw new Error(geminiUnavailable);
  const current = startRecording();
  await current.created;
  return { path: current.path };
}

export function configureMeetings(options) {
  ({ request, openNotes, publish } = options);
  registerRecorder();
  powerMonitor.on("suspend", () => void stopRecording());
  registerPill({
    open: () => recording?.path && openNotes(recording.path),
    stop: () => void stopFromPill(),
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
  const available = next && settings.geminiTranscription === true;
  if (next === enabled) {
    if (available !== geminiAvailable) {
      geminiAvailable = available;
      render();
    }
    return;
  }
  const saved = next ? await readSettings() : undefined;
  if (check !== checks || recording) return;
  if (saved) ({ automatic, provider } = saved);
  geminiAvailable = available;
  enabled = next;
  if (enabled) {
    if (provider === "local") void prepareModel();
    showMeetingTray({
      request,
      open: (pathname) => (pathname ? openNotes(pathname) : app.emit("activate")),
      start: () => void startRecording(),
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
