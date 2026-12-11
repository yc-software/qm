import { readFile } from "node:fs/promises";
import { z } from "zod";
import { VoiceProviderError } from "./voice.ts";

export const GEMINI_AUDIO_MAX_BYTES = 14_000_000;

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
  if (!response.ok) {
    const failure = (await response.json().catch(() => null)) as { error?: { details?: { reason?: string }[] } } | null;
    const details = failure?.error?.details;
    const invalidKey = Array.isArray(details) && details.some((detail) => detail?.reason === "API_KEY_INVALID");
    throw new VoiceProviderError("Gemini transcription request failed", {
      status: invalidKey ? 401 : response.status === 402 ? 403 : response.status,
      upstreamStatus: response.status,
      retryAfter: response.headers.get("retry-after"),
    });
  }
  const parsed = interaction.safeParse(await response.json().catch(() => null));
  const chunks = parsed.success
    ? parsed.data.steps
        .filter((step) => step.type === "model_output")
        .flatMap((step) =>
          (step.content ?? []).flatMap((part) => (part.type === "text" && part.text !== undefined ? [part.text] : [])),
        )
    : [];
  if (!chunks.length) throw new VoiceProviderError("Gemini returned no completed transcript", { status: 422 });
  return chunks.join("\n").trim();
}
