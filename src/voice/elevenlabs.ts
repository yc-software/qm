import { isObj } from "../util/objects.ts";
import {
  parseProviderJson,
  recordingForm,
  requestProvider,
  VoiceProviderError,
  type VoiceOption,
  type VoiceProvider,
} from "./provider.ts";

const SPEECH_TO_TEXT = "https://api.elevenlabs.io/v1/speech-to-text";

const SCRIBE_MODELS: ReadonlyArray<VoiceOption> = [
  { id: "scribe_v3", name: "Scribe v3", description: "Most accurate" },
  { id: "scribe_v2", name: "Scribe v2", description: "Earlier model" },
];

const RECORDING_PROBLEMS: Readonly<Record<string, "too_large" | "unreadable">> = {
  request_too_large: "too_large",
  audio_too_long: "too_large",
  invalid_audio: "unreadable",
  invalid_audio_format: "unreadable",
  invalid_file_type: "unreadable",
  audio_too_short: "unreadable",
};

function errorDetail(_response: Response, body: string): Record<string, unknown> {
  let detail: unknown;
  try {
    detail = (JSON.parse(body) as { detail?: unknown } | null)?.detail;
  } catch {
    detail = undefined;
  }
  const { type, code, param, request_id: requestId } = isObj(detail) ? detail : {};
  return {
    ...(typeof type === "string" ? { type } : {}),
    ...(typeof code === "string" ? { code, recording: RECORDING_PROBLEMS[code] } : {}),
    ...(typeof param === "string" ? { param } : {}),
    ...(typeof requestId === "string" ? { requestId } : {}),
    body: body.slice(0, 500),
  };
}

export const elevenlabs = {
  id: "elevenlabs",
  name: "ElevenLabs",
  apiKey: {
    env: "ELEVENLABS_API_KEY",
    check(apiKey) {
      const withoutRecording = new FormData();
      withoutRecording.set("model_id", SCRIBE_MODELS[0]!.id);
      return {
        url: SPEECH_TO_TEXT,
        init: { method: "POST", headers: { "xi-api-key": apiKey }, body: withoutRecording },
        accepted: [400, 422],
      };
    },
  },
  async credential({ modelCredentials }) {
    if (!(await modelCredentials.configured("elevenlabs"))) return undefined;
    return async () => {
      const apiKey = await modelCredentials.resolve("elevenlabs");
      if (!apiKey) throw new VoiceProviderError("ElevenLabs has no API key", {});
      return apiKey;
    };
  },
  dictation: {
    models: SCRIBE_MODELS,
    async transcribe(recording, model, caller) {
      const path = "speech-to-text";
      const apiKey = await caller.credential(caller.signal);
      const { body, headers } = recordingForm(
        { model_id: model, tag_audio_events: "false", timestamps_granularity: "none" },
        recording,
      );
      const response = await requestProvider(
        "ElevenLabs",
        path,
        () =>
          fetch(SPEECH_TO_TEXT, {
            method: "POST",
            redirect: "manual",
            signal: caller.signal,
            headers: { ...headers, "xi-api-key": apiKey },
            body,
            duplex: "half",
          } as RequestInit & { duplex: "half" }),
        errorDetail,
      );
      const data = parseProviderJson("ElevenLabs", path, response);
      if (typeof data?.text !== "string")
        throw new VoiceProviderError("Invalid transcription response", { textType: typeof data?.text });
      return data.text.trim();
    },
  },
} as const satisfies VoiceProvider;
