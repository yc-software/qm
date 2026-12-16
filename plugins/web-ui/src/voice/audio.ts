import { errMessage } from "../../../chassis/src/errors.ts";

const MICROPHONE_DENIED =
  "Microphone access is off for QM. Allow the microphone for QM in your browser or system settings to use dictation or voice.";

export function microphoneSupported(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
}

const PERSON_CAUSED = new Set(["NotAllowedError", "SecurityError", "NotFoundError"]);

export function microphoneRefused(error: unknown): boolean {
  return error instanceof Error && error.cause instanceof DOMException && PERSON_CAUSED.has(error.cause.name);
}

export async function openMicrophone(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError"))
      throw new Error(MICROPHONE_DENIED, { cause: error });
    if (error instanceof DOMException && error.name === "NotFoundError")
      throw new Error("No microphone was found. Connect one and try again.", { cause: error });
    throw new Error(`Could not open the microphone: ${errMessage(error)}`, { cause: error });
  }
}

export function stopStream(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

export interface LevelMeter {
  level(): number;
  speaking(): boolean;
  close(): void;
}

const BARS_PER_SECOND = 20;
const QUIETEST_CEILING = 0.04;
const CEILING_FALL = 0.995;
const SILENCE = 0.08;
const EMPHASIS = 1.3;
const SWELL = 0.8;
const SETTLE = 0.3;

export function meterStream(stream: MediaStream): LevelMeter {
  if (typeof AudioContext === "undefined") return { level: () => 0, speaking: () => false, close: () => {} };
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  const source = context.createMediaStreamSource(stream);
  source.connect(analyser);
  void context.resume();
  const samples = new Float32Array(analyser.fftSize);
  let ceiling = QUIETEST_CEILING;
  let bar = 0;
  let speaking = false;
  let sampledAt = -Infinity;
  return {
    level() {
      const now = performance.now();
      if (now - sampledAt < 1000 / BARS_PER_SECOND) return bar;
      sampledAt = now;
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      const rms = Math.sqrt(energy / samples.length);
      ceiling = Math.max(rms, QUIETEST_CEILING, ceiling * CEILING_FALL);
      const share = Math.max(0, rms / ceiling - SILENCE) / (1 - SILENCE);
      speaking = share > 0;
      const target = share ** EMPHASIS;
      bar += (target - bar) * (target > bar ? SWELL : SETTLE);
      return bar;
    },
    speaking() {
      this.level();
      return speaking;
    },
    close() {
      source.disconnect();
      void context.close();
    },
  };
}
