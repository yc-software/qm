import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type { ModelCredentialStore } from "../model/model-credential-store.ts";

export interface VoiceOption {
  id: string;
  name: string;
  description: string;
}

export type VoiceCredential = (signal: AbortSignal) => Promise<string>;

interface VoiceCredentialSources {
  openaiApiKey?: string;
  openaiFederatedCredential?: VoiceCredential;
  modelCredentials: Pick<ModelCredentialStore, "configured" | "resolve">;
}

export interface VoiceCaller {
  user: string;
  org: string;
  credential: VoiceCredential;
  signal: AbortSignal;
}

export interface Recording {
  file: string;
  size: number;
  mimeType: string;
}

interface DictationCapability {
  models: readonly VoiceOption[];
  transcribe(recording: Recording, model: string, caller: VoiceCaller): Promise<string>;
}

interface LiveCapability {
  models: readonly VoiceOption[];
  voices: readonly VoiceOption[];
  connect(
    offer: { sdp: string; briefing?: string },
    choice: { model: string; voice: string },
    caller: VoiceCaller,
  ): Promise<{ session: { id: string }; transport: { type: "webrtc"; sdp: string } }>;
}

export interface KeyCheck {
  url: string;
  init: RequestInit;
  accepted?: readonly number[];
}

export const VOICE_CAPABILITIES = ["dictation", "live"] as const;
export type VoiceCapability = (typeof VOICE_CAPABILITIES)[number];

export interface VoiceProvider {
  id: string;
  name: string;
  apiKey?: { env: string; check(apiKey: string): KeyCheck };
  credential(sources: VoiceCredentialSources): Promise<VoiceCredential | undefined>;
  usableModels?(caller: VoiceCaller): Promise<ReadonlySet<string>>;
  dictation?: DictationCapability;
  live?: LiveCapability;
}

export class VoiceProviderError extends Error {
  readonly detail: Record<string, unknown>;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly recording: "too_large" | "unreadable" | undefined;
  readonly retryAfterS: number | undefined;
  constructor(message: string, detail: Record<string, unknown>, cause?: unknown) {
    super(message, { cause });
    this.name = "VoiceProviderError";
    this.detail = detail;
    this.status = typeof detail.status === "number" ? detail.status : undefined;
    this.code = typeof detail.code === "string" ? detail.code : undefined;
    this.recording =
      detail.recording === "too_large" || detail.recording === "unreadable" ? detail.recording : undefined;
    this.retryAfterS = wholeSeconds(detail.retryAfter);
  }
}

function wholeSeconds(value: unknown): number | undefined {
  if (typeof value !== "string" || !value || [...value].some((c) => c < "0" || c > "9")) return undefined;
  return Number(value);
}

export async function requestProvider(
  provider: string,
  path: string,
  request: () => Promise<Response>,
  errorDetail: (response: Response, body: string) => Record<string, unknown>,
): Promise<{ text: string; detail: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await request();
  } catch (error) {
    throw new VoiceProviderError(`${provider} ${path} request failed`, { path }, error);
  }
  const detail = {
    path,
    status: response.status,
    requestId: response.headers.get("x-request-id"),
    retryAfter: response.headers.get("retry-after"),
  };
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new VoiceProviderError(`${provider} ${path} response could not be read`, detail, error);
  }
  if (!response.ok)
    throw new VoiceProviderError(`${provider} ${path} returned HTTP ${response.status}`, {
      ...detail,
      ...errorDetail(response, text),
    });
  return { text, detail };
}

export function parseProviderJson(
  provider: string,
  path: string,
  { text, detail }: { text: string; detail: Record<string, unknown> },
): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown> | null;
  } catch (error) {
    throw new VoiceProviderError(
      `${provider} ${path} returned invalid JSON`,
      { ...detail, body: text.slice(0, 200) },
      error,
    );
  }
}

export const dictationFormats: Record<string, string> = {
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/webm": "webm",
};

export function recordingForm(
  fields: Record<string, string>,
  { file, size, mimeType }: Recording,
): { body: ReadableStream; headers: Record<string, string> } {
  const boundary = `qm-${randomUUID()}`;
  const head = Buffer.from(
    Object.entries(fields)
      .map(([name, value]) => `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
      .join("") +
      `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="dictation.${dictationFormats[mimeType]}"\r\n` +
      `content-type: ${mimeType}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Readable.toWeb(
    Readable.from(
      (async function* () {
        yield head;
        yield* createReadStream(file);
        yield tail;
      })(),
    ),
  ) as ReadableStream;
  return {
    body,
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(head.length + size + tail.length),
    },
  };
}
