import { api, ApiError } from "../core-bridge.ts";
import { reportHandledError } from "../browser-errors.ts";
import { errMessage } from "../../../chassis/src/errors.ts";
import {
  meterStream,
  microphoneRefused,
  microphoneSupported,
  openMicrophone,
  stopStream,
  type LevelMeter,
} from "./audio.ts";

type DictationState =
  | { phase: "idle" }
  | { phase: "requesting" }
  | { phase: "recording"; startedAt: number }
  | { phase: "transcribing" }
  | { phase: "error"; message: string };

export interface Dictation {
  readonly state: DictationState;
  level(): number;
  start(): Promise<void>;
  stop(): Promise<string | null>;
  cancel(): void;
  dispose(): void;
}

const NO_SPEECH = "No speech was detected. Try recording again.";
const RECORDING_TYPES = ["audio/webm", "audio/mp4"];

function recordingType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  return RECORDING_TYPES.find((type) => MediaRecorder.isTypeSupported(type)) ?? null;
}

export function dictationSupported(): boolean {
  return microphoneSupported() && recordingType() !== null;
}

export function createDictation(opts: { onChange: () => void }): Dictation {
  let state: DictationState = { phase: "idle" };
  let generation = 0;
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let meter: LevelMeter | null = null;
  let chunks: Blob[] = [];
  let disposed = false;

  const set = (next: DictationState): void => {
    state = next;
    if (!disposed) opts.onChange();
  };

  const release = (): void => {
    meter?.close();
    meter = null;
    if (recorder && recorder.state !== "inactive") {
      recorder.ondataavailable = null;
      recorder.stop();
    }
    recorder = null;
    stopStream(stream);
    stream = null;
    chunks = [];
  };

  const finishRecording = (active: MediaRecorder): Promise<Blob> =>
    new Promise((resolve) => {
      active.onstop = () => resolve(new Blob(chunks, { type: active.mimeType }));
      active.stop();
    });

  const transcribe = async (audio: Blob): Promise<string> => {
    try {
      const { text } = await api<{ text?: string }>("/api/dictation", {
        method: "POST",
        headers: { "content-type": audio.type.split(";")[0]! },
        body: audio,
      });
      return text?.trim() ?? "";
    } catch (error) {
      if (error instanceof ApiError && (error.body as { error?: unknown } | null)?.error === "empty_audio") return "";
      throw error;
    }
  };

  return {
    get state() {
      return state;
    },
    level: () => meter?.level() ?? 0,
    async start() {
      if (state.phase !== "idle" && state.phase !== "error") return;
      const current = ++generation;
      set({ phase: "requesting" });
      const type = recordingType();
      try {
        if (!type) throw new Error("This browser cannot record audio for dictation.");
        const opened = await openMicrophone();
        if (current !== generation) return stopStream(opened);
        stream = opened;
        meter = meterStream(opened);
        const active = new MediaRecorder(opened, { mimeType: type });
        active.ondataavailable = (event) => {
          if (event.data.size) chunks.push(event.data);
        };
        active.start();
        recorder = active;
        set({ phase: "recording", startedAt: Date.now() });
      } catch (error) {
        if (current !== generation) return;
        if (!microphoneRefused(error)) reportHandledError("web:dictation_microphone", error);
        release();
        set({ phase: "error", message: errMessage(error) });
      }
    },
    async stop() {
      const active = recorder;
      if (state.phase !== "recording" || !active) return null;
      const current = generation;
      set({ phase: "transcribing" });
      const audio = await finishRecording(active);
      release();
      if (current !== generation) return null;
      try {
        const text = audio.size ? await transcribe(audio) : "";
        if (current !== generation) return null;
        if (!text) {
          set({ phase: "error", message: NO_SPEECH });
          return null;
        }
        set({ phase: "idle" });
        return text;
      } catch (error) {
        if (current !== generation) return null;
        reportHandledError("web:dictation_transcribe", error);
        set({ phase: "error", message: errMessage(error) });
        return null;
      }
    },
    cancel() {
      generation += 1;
      release();
      if (state.phase !== "idle") set({ phase: "idle" });
    },
    dispose() {
      generation += 1;
      release();
      disposed = true;
    },
  };
}
