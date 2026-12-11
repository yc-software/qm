import { readFile } from "node:fs/promises";
import { z } from "zod";
import { VoiceProviderError } from "./voice.ts";

export const GEMINI_AUDIO_MAX_BYTES = 14_000_000;

const errorCode = z
  .string()
  .max(63)
  .refine((value) => [...value].every((c) => (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_"));
const interaction = z.object({
  status: z.literal("completed"),
  steps: z.array(
    z.object({
      type: z.string(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    }),
  ),
});

export async function transcribeWithGemini(
  file: string,
  mimeType: string,
  { apiKey, signal }: { apiKey: string; signal: AbortSignal },
): Promise<string> {
  const data = await readFile(file, { encoding: "base64", signal });
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    redirect: "error",
    signal,
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      model: "gemini-transcribe-1",
      store: false,
      input: [{ type: "audio", mime_type: mimeType, data }],
      generation_config: { transcription_config: { mode: { type: "verbatim" } } },
    }),
  });
  const evidence = { upstreamStatus: response.status, retryAfter: response.headers.get("retry-after") };
  const status = response.status === 402 ? 403 : response.status;
  const text = await response.text().catch((error: unknown) => {
    const message = "Response body read failed";
    let cause: Error;
    if (error instanceof TypeError) cause = new TypeError(message);
    else if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError"))
      cause = new DOMException(message, error.name);
    else cause = new Error(message);
    throw new VoiceProviderError(
      "Gemini response could not be read",
      { ...evidence, status: response.ok ? 503 : status },
      cause,
    );
  });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new VoiceProviderError("Gemini returned invalid JSON", { ...evidence, status: response.ok ? 422 : status });
  }
  if (!response.ok) {
    const failure = (body as { error?: { status?: unknown; details?: { reason?: unknown }[] } } | null)?.error;
    const details = failure?.details;
    const reason =
      Array.isArray(details) && details.some((detail) => detail?.reason === "API_KEY_INVALID")
        ? "API_KEY_INVALID"
        : errorCode.safeParse(Array.isArray(details) ? details[0]?.reason : undefined).data;
    throw new VoiceProviderError("Gemini transcription request failed", {
      ...evidence,
      status: reason === "API_KEY_INVALID" ? 403 : status,
      providerStatus: errorCode.safeParse(failure?.status).data,
      providerReason: reason,
    });
  }
  const parsed = interaction.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new VoiceProviderError("Gemini returned an invalid interaction", {
      ...evidence,
      status: 422,
      issue: issue && { code: issue.code, path: issue.path },
    });
  }
  const chunks = parsed.data.steps
    .filter((step) => step.type === "model_output")
    .flatMap((step) =>
      (step.content ?? []).flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])),
    );
  if (!chunks.length)
    throw new VoiceProviderError("Gemini returned no completed transcript", { ...evidence, status: 422 });
  return chunks.join("\n").trim();
}
