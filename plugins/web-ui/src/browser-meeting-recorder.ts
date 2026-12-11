import { errMessage } from "../../chassis/src/errors.ts";
import { reportHandledError } from "./browser-errors.ts";
import { api, ApiError } from "./core-fetch.ts";
import { microphoneSupported, openMicrophone, stopStream } from "./voice/audio.ts";

export type BrowserMeetingProvider = "openai" | "gemini";

export type BrowserMeetingRecorderState = (
  { recording: false; path?: string } | { recording: true; path: string; startedAt: number; stopping: boolean }
) & { problem?: string };

const AUDIO_TYPE = "audio/webm";
const SEGMENT_MS = 15_000;
const HEARTBEAT_MS = 30_000;
const REQUEST_MS = 2 * HEARTBEAT_MS;
const MAX_PENDING_SEGMENTS = REQUEST_MS / SEGMENT_MS;

export function browserMeetingRecorderSupported(): boolean {
  return microphoneSupported() && typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(AUDIO_TYPE);
}

export function createBrowserMeetingRecorder(onState: (state: BrowserMeetingRecorderState) => void) {
  let starting = false;
  let active: { path: string; stop: (discard?: boolean) => Promise<void> } | undefined;

  return {
    async start(provider: BrowserMeetingProvider): Promise<{ path: string }> {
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
          signal: AbortSignal.timeout(REQUEST_MS),
        });
        active = capture({ recorder, stream, meeting, provider, startedAt, path }, (state) => {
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
  };
}

function endMeeting(meeting: string, endedAt: number, discard: boolean): Promise<unknown> {
  return api(`${meeting}/stop`, {
    method: "POST",
    body: JSON.stringify({ endedAt, discard }),
    keepalive: true,
    signal: AbortSignal.timeout(REQUEST_MS),
  });
}

interface Capture {
  recorder: MediaRecorder;
  stream: MediaStream;
  meeting: string;
  provider: BrowserMeetingProvider;
  path: string;
  startedAt: number;
}

function capture(
  { recorder, stream, meeting, provider, path, startedAt }: Capture,
  onState: (state: BrowserMeetingRecorderState) => void,
) {
  const speech = `${meeting}/speech${provider === "gemini" ? "/gemini" : ""}`;
  const cancelUploads = new AbortController();
  let uploads = Promise.resolve();
  let pending = 0;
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

  function upload(bytes: Blob, at: number): void {
    if (!bytes.size || cancelUploads.signal.aborted) return;
    if (pending >= MAX_PENDING_SEGMENTS)
      return fail(new Error("Transcription fell behind. The last audio was not saved."));
    pending++;
    uploads = uploads
      .then(async () => {
        if (cancelUploads.signal.aborted) return;
        const query = new URLSearchParams({ speaker: "me", at: String(at) });
        await api(`${speech}?${query}`, {
          method: "POST",
          headers: { "content-type": AUDIO_TYPE },
          body: bytes,
          signal: AbortSignal.any([cancelUploads.signal, AbortSignal.timeout(REQUEST_MS)]),
        });
      })
      .catch((error: unknown) => {
        if (cancelUploads.signal.aborted) return;
        if (error instanceof ApiError && [400, 413, 422].includes(error.status)) {
          reportHandledError("web:meeting_segment", error);
          problem = `A segment could not be transcribed: ${error.message}`;
          onState({ recording: true, path, startedAt, stopping: Boolean(stopping), problem });
          return;
        }
        fail(error);
      })
      .finally(() => {
        pending--;
      });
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
    clearInterval(heartbeat);
    clearTimeout(timer);
    stopping = Promise.resolve().then(async () => {
      const drained = Promise.withResolvers<void>();
      const drain = setTimeout(() => {
        problem ??= "Transcription did not finish in time. The last audio may not have been saved.";
        cancelUploads.abort();
        drained.resolve();
      }, REQUEST_MS);
      try {
        if (discard || endedElsewhere) cancelUploads.abort();
        if (recorder.state !== "inactive") recorder.stop();
        stopStream(stream);
        await Promise.race([capturing.then(() => uploads), drained.promise]);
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
        clearTimeout(drain);
        cancelUploads.abort();
        stopStream(stream);
        recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      }
    });
    onState({ recording: true, path, startedAt, stopping: true, problem });
    return stopping;
  }

  recorder.onerror = (event) => fail("error" in event ? event.error : new Error("Microphone recording failed."));
  segment();
  const heartbeat = setInterval(() => {
    void api(`${meeting}/alive`, { method: "POST", body: "{}", signal: AbortSignal.timeout(HEARTBEAT_MS) }).catch(
      (error: unknown) => {
        if (stopping) return;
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
  return { path, stop };
}
