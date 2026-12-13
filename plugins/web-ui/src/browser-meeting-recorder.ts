import { errMessage } from "../../chassis/src/errors.ts";
import { meetingRetryDelay, TRANSCRIBE_TIMEOUT_MS, waitForRetry } from "../../chassis/src/meeting-retry.ts";
import { reportHandledError } from "./browser-errors.ts";
import { api, ApiError } from "./core-fetch.ts";
import { microphoneSupported, openMicrophone, stopStream } from "./voice/audio.ts";

export type BrowserMeetingRecorderState = (
  { recording: false; path?: string } | { recording: true; path: string; startedAt: number; stopping: boolean }
) & { problem?: string; draining?: boolean };

const AUDIO_TYPE = "audio/webm";
const SEGMENT_MS = 15_000;
const HEARTBEAT_MS = 30_000;
const TWO_HOUR_WEBM_BACKLOG_MIB = 128;

export function browserMeetingRecorderSupported(): boolean {
  return microphoneSupported() && typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(AUDIO_TYPE);
}

export function createBrowserMeetingRecorder(onState: (state: BrowserMeetingRecorderState) => void) {
  let starting = false;
  let active: ReturnType<typeof capture> | undefined;

  return {
    async start(): Promise<{ path: string }> {
      if (active) return { path: active.path };
      if (starting) throw new Error("A meeting is already starting.");
      if (!browserMeetingRecorderSupported()) throw new Error("This browser cannot record WebM microphone audio.");
      starting = true;
      let stream: MediaStream | null = null;
      let meeting: string | undefined;
      try {
        stream = await openMicrophone();
        const recorder = new MediaRecorder(stream, { mimeType: AUDIO_TYPE });
        const startedAt = Date.now();
        const id = crypto.randomUUID();
        meeting = `/api/meetings/${id}`;
        const { path } = await api<{ path: string }>("/api/meetings", {
          method: "POST",
          body: JSON.stringify({ id, startedAt, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
          signal: AbortSignal.timeout(HEARTBEAT_MS),
        });
        active = capture({ recorder, stream, meeting, startedAt, path }, (state) => {
          if (!state.recording) active = undefined;
          onState(state);
        });
        onState({ recording: true, path, startedAt, stopping: false });
        return { path };
      } catch (error) {
        stopStream(stream);
        if (meeting) {
          void endMeeting(meeting, Date.now(), true).catch((e: unknown) => reportHandledError("web:meeting_stop", e));
        }
        throw error;
      } finally {
        starting = false;
      }
    },
    stop: (discard?: boolean): Promise<void> => active?.stop(discard) ?? Promise.resolve(),
    finishNow: () => active?.finishNow(),
  };
}

function endMeeting(meeting: string, endedAt: number, discard: boolean): Promise<unknown> {
  return api(`${meeting}/stop`, {
    method: "POST",
    body: JSON.stringify({ endedAt, discard }),
    keepalive: true,
    signal: AbortSignal.timeout(HEARTBEAT_MS),
  });
}

async function silent(bytes: Blob): Promise<boolean> {
  if (typeof OfflineAudioContext === "undefined") return false;
  try {
    const audio = await new OfflineAudioContext(1, 1, 16_000).decodeAudioData(await bytes.arrayBuffer());
    for (let channel = 0; channel < audio.numberOfChannels; channel++) {
      if (audio.getChannelData(channel).some((sample) => Math.abs(sample) > 0.001)) return false;
    }
    return true;
  } catch (error) {
    reportHandledError("web:meeting_silence_check", error);
    return false;
  }
}

async function sendSegment(url: string, bytes: Blob, signal: AbortSignal, retrying: () => void): Promise<void> {
  signal.throwIfAborted();
  if (await silent(bytes)) return;
  let backoff = 1_000;
  for (;;) {
    signal.throwIfAborted();
    try {
      await api(url, {
        method: "POST",
        headers: { "content-type": AUDIO_TYPE },
        body: bytes,
        signal: AbortSignal.any([signal, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)]),
      });
      return;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const code = (error.body as { error?: unknown } | null)?.error;
      const delay = meetingRetryDelay(error.status, code, error.retryAfter, backoff);
      if (delay === null) throw error;
      retrying();
      await waitForRetry(delay, signal);
      backoff = Math.min(SEGMENT_MS, backoff * 2);
    }
  }
}

interface Capture {
  recorder: MediaRecorder;
  stream: MediaStream;
  meeting: string;
  path: string;
  startedAt: number;
}

function capture(
  { recorder, stream, meeting, path, startedAt }: Capture,
  onState: (state: BrowserMeetingRecorderState) => void,
) {
  const speech = `${meeting}/speech`;
  const cancelUploads = new AbortController();
  let uploads = Promise.resolve();
  let pending = 0;
  let waiting = false;
  let queuedBytes = 0;
  let capturing = Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  let stopping: Promise<void> | undefined;
  let problem: string | undefined;
  let endedElsewhere = false;
  let discardRecording = false;
  let ending: Promise<unknown> | undefined;
  let stoppedAt: number | undefined;

  function sendStop(endedAt: number): Promise<unknown> {
    return (ending ??= endMeeting(meeting, endedAt, discardRecording).catch((error: unknown) => {
      ending = undefined;
      throw error;
    }));
  }

  function onBeforeUnload(event: BeforeUnloadEvent): void {
    event.preventDefault();
    event.returnValue = true;
  }

  function onPageHide(): void {
    cancelUploads.abort();
    if (!endedElsewhere) {
      void sendStop((stoppedAt ??= Date.now())).catch((error: unknown) =>
        reportHandledError("web:meeting_stop", error),
      );
    }
    if (!stopping) void stop(discardRecording).catch((error: unknown) => reportHandledError("web:meeting_stop", error));
  }

  function fail(error: unknown): void {
    reportHandledError("web:meeting_capture", error);
    problem = errMessage(error);
    cancelUploads.abort();
    void stop().catch((e: unknown) => reportHandledError("web:meeting_stop", e));
  }

  const unfinishedAudio = () =>
    `QM could not confirm the last audio was transcribed (${pending} unfinished ${pending === 1 ? "upload" : "uploads"}).`;

  function publish(): void {
    const draining = Boolean(stopping && pending && !cancelUploads.signal.aborted);
    const backlog =
      waiting || pending > 1
        ? `Transcription is delayed. ${pending} audio ${pending === 1 ? "clip" : "clips"} pending. Keep this tab open.`
        : undefined;
    onState({ recording: true, path, startedAt, stopping: Boolean(stopping), draining, problem: problem ?? backlog });
  }

  function skipSegment(error: Error): void {
    reportHandledError("web:meeting_segment", error);
    problem = `A segment could not be transcribed: ${error.message}`;
    publish();
  }

  function upload(bytes: Blob, at: number): void {
    if (!bytes.size || cancelUploads.signal.aborted) return;
    const query = new URLSearchParams({ speaker: "me", at: String(at) });
    pending++;
    queuedBytes += bytes.size;
    if (pending > 1) publish();
    uploads = uploads
      .then(() =>
        sendSegment(`${speech}?${query}`, bytes, cancelUploads.signal, () => {
          waiting = true;
          publish();
        }),
      )
      .catch((error: unknown) => {
        if (cancelUploads.signal.aborted) return;
        if (error instanceof ApiError && [400, 413, 422].includes(error.status)) return skipSegment(error);
        fail(new Error(`${errMessage(error)} ${unfinishedAudio()}`, { cause: error }));
      })
      .finally(() => {
        const delayed = waiting || pending > 1;
        waiting = false;
        pending--;
        queuedBytes -= bytes.size;
        if (delayed && !cancelUploads.signal.aborted) publish();
      });
    if (!stopping && queuedBytes >= TWO_HOUR_WEBM_BACKLOG_MIB * 1024 ** 2) {
      problem = `Microphone stopped at the ${TWO_HOUR_WEBM_BACKLOG_MIB} MiB pending audio limit. Keep this tab open to finish transcription.`;
      void stop().catch((error: unknown) => reportHandledError("web:meeting_stop", error));
    }
  }

  function segment(): void {
    const at = Date.now();
    const chunks: Blob[] = [];
    const finished = Promise.withResolvers<void>();
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    recorder.onstop = () => {
      clearTimeout(timer);
      finished.resolve();
      upload(new Blob(chunks, { type: AUDIO_TYPE }), at);
      if (!stopping) {
        try {
          if (!stream.active) throw new Error("The microphone disconnected.");
          segment();
        } catch (error) {
          fail(error);
        }
      }
    };
    recorder.start();
    capturing = finished.promise;
    timer = setTimeout(() => {
      if (recorder.state !== "inactive") recorder.stop();
    }, SEGMENT_MS);
  }

  function stop(discard = false): Promise<void> {
    if (stopping) return stopping;
    const endedAt = (stoppedAt ??= Date.now());
    discardRecording = discard;
    clearTimeout(timer);
    stopping = Promise.resolve().then(async () => {
      try {
        if (discard || endedElsewhere) cancelUploads.abort();
        if (recorder.state !== "inactive") recorder.stop();
        stopStream(stream);
        await capturing;
        publish();
        await uploads;
        publish();
        if (!endedElsewhere) await sendStop(endedAt);
        window.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("beforeunload", onBeforeUnload);
        onState({ recording: false, path, problem });
      } catch (error) {
        const message = `The microphone stopped, but QM couldn't finish the meeting. ${errMessage(error)}`;
        onState({ recording: true, path, startedAt, stopping: false, problem: message });
        throw new Error(message, { cause: error });
      } finally {
        stopping = undefined;
        clearInterval(heartbeat);
        cancelUploads.abort();
        stopStream(stream);
        recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      }
    });
    publish();
    return stopping;
  }

  recorder.onerror = (event) => fail("error" in event ? event.error : new Error("Microphone recording failed."));
  segment();
  const heartbeat = setInterval(() => {
    void api(`${meeting}/alive`, { method: "POST", body: "{}", signal: AbortSignal.timeout(HEARTBEAT_MS) }).catch(
      (error: unknown) => {
        if (ending || cancelUploads.signal.aborted) return;
        if (error instanceof ApiError && error.status === 409) {
          endedElsewhere = true;
          fail(error);
        } else {
          reportHandledError("web:meeting_heartbeat", error);
        }
      },
    );
  }, HEARTBEAT_MS);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("beforeunload", onBeforeUnload);
  function finishNow(): void {
    if (!stopping || ending || cancelUploads.signal.aborted) return;
    problem = pending ? unfinishedAudio() : "Finished without the remaining audio.";
    cancelUploads.abort();
  }
  return { path, stop, finishNow };
}
