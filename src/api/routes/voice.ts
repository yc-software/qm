import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, readdir, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { readBodyBytes, PayloadTooLargeError, relayStream } from "../../../plugins/chassis/src/http.ts";
import { reportBackendError } from "../../../plugins/chassis/src/error-reporting.ts";
import { errChain } from "../../../plugins/chassis/src/errors.ts";
import { orgId } from "../../config.ts";
import { ownsWebThread, samePerson } from "../../directory/person.ts";
import { MAX_BLOB_BYTES } from "../../persistence/blob-transfer.ts";
import { normalizeTurnId } from "../../sessions/items.ts";
import { storeUiState, uiStateId } from "../../surfaces/ui-state.ts";
import { isObj } from "../../util/objects.ts";
import {
  createLiveVoice,
  DEFAULT_LIVE_VOICE,
  dictationFormats,
  LIVE_MODEL,
  LIVE_VOICES,
  liveVoiceName,
  transcribe,
  VoiceProviderError,
} from "../../voice/voice.ts";
import { openaiApiKey, type OpenAICredential } from "../../voice/openai-credential.ts";
import { VOICE_PROMPTS } from "../../../plugins/chassis/src/voice-prompts.ts";
import { extendBodyDeadline, sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";
import { MESSAGE_CHARS } from "./web-turns.ts";

const TRANSCRIBE_TIMEOUT_MS = 600_000;
const LIVE_SESSION_TIMEOUT_MS = 25_000;
const MAX_RETRY_AFTER_S = 3600;
const REJECTED_STATUSES = new Set([400, 401, 403, 404, 422]);

const SPOOL_DIR = join(tmpdir(), "qm-dictation");
const STALE_SPOOL_MS = 3_600_000;

export async function sweepDictationSpool(nowMs = Date.now()): Promise<void> {
  const names = await readdir(SPOOL_DIR).catch(() => []);
  for (const name of names) {
    const file = join(SPOOL_DIR, name);
    const info = await stat(file).catch(() => null);
    if (info && nowMs - info.mtimeMs > STALE_SPOOL_MS) await rm(file, { force: true }).catch(() => undefined);
  }
}

async function spool(req: IncomingMessage, signal: AbortSignal): Promise<{ file: string; size: number }> {
  await mkdir(SPOOL_DIR, { recursive: true, mode: 0o700 });
  await chmod(SPOOL_DIR, 0o700);
  const file = join(SPOOL_DIR, randomUUID());
  const out = fs.createWriteStream(file, { mode: 0o600 });
  let received = 0;
  req.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > MAX_BLOB_BYTES) out.destroy(new PayloadTooLargeError());
  });
  try {
    relayStream(req, out, { onError: (error) => out.destroy(error) });
    await finished(out, { signal });
  } catch (error) {
    out.destroy();
    await rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
  return { file, size: out.bytesWritten };
}

function reportVoiceError(error: unknown, code: string, aborted = false): void {
  const detail = { ...(error instanceof VoiceProviderError ? error.detail : {}), aborted };
  console.error(`[voice] ${code}: ${errChain(error)} ${JSON.stringify(detail)}`);
  if (!aborted) reportBackendError(error, code, detail);
}

function openaiCredential(deps: ApiCtx["deps"]): OpenAICredential | undefined {
  const key = deps.openaiApiKey?.trim();
  return key ? openaiApiKey(key) : deps.openaiFederatedCredential;
}

export function voiceUsable(ctx: Pick<ApiCtx, "actor" | "deps">): boolean {
  return !ctx.actor?.imp && Boolean(openaiCredential(ctx.deps));
}

export function voiceCredential(ctx: ApiCtx): OpenAICredential | undefined {
  ctx.res.setHeader("cache-control", "no-store");
  return voiceUsable(ctx) ? openaiCredential(ctx.deps) : undefined;
}

type UploadKind = "voice" | "dictation" | "meeting";

interface Caller {
  user: string;
  org: string;
  credential: OpenAICredential;
  signal: AbortSignal;
}

function meetingFailure(res: ServerResponse, provider: VoiceProviderError | undefined): boolean {
  const status = provider?.status;
  if (status === 401 || status === 403 || status === 404 || provider?.code === "insufficient_quota") {
    sendJson(res, 403, {
      error: "transcription_refused",
      message: "OpenAI refused this instance's transcription requests, so the meeting cannot be transcribed.",
    });
    return true;
  }
  if (status !== undefined && REJECTED_STATUSES.has(status)) {
    sendJson(res, 422, {
      error: "segment_rejected",
      message: "OpenAI rejected this part of the recording. Retrying will not help.",
    });
    return true;
  }
  return false;
}

function providerFailure(res: ServerResponse, error: unknown, kind: UploadKind): void {
  const provider = error instanceof VoiceProviderError ? error : undefined;
  const dictation = kind !== "voice";
  if (provider?.status === 429 && provider.code !== "insufficient_quota") {
    if (provider.retryAfterS !== undefined)
      res.setHeader("retry-after", String(Math.min(provider.retryAfterS, MAX_RETRY_AFTER_S)));
    return sendJson(res, 429, {
      error: "provider_rate_limit",
      message: "OpenAI is rate limiting requests. Try again shortly.",
    });
  }
  if (dictation && provider?.status === 413)
    return sendJson(res, 413, { error: "audio_too_large", message: "OpenAI says this recording is too large." });
  if (
    dictation &&
    provider?.status === 400 &&
    (provider.code === "unsupported_format" || (provider.code === "invalid_value" && provider.param === "file"))
  )
    return sendJson(res, 400, { error: "invalid_audio", message: "OpenAI could not read this recording." });
  if (kind === "meeting" && meetingFailure(res, provider)) return;
  if (provider?.status !== undefined && REJECTED_STATUSES.has(provider.status))
    return sendJson(res, 502, {
      error: dictation ? "dictation_rejected" : "voice_rejected",
      message: "OpenAI rejected the request. Retrying will not help.",
    });
  return dictation
    ? sendJson(res, 503, {
        error: "dictation_unavailable",
        message: "Could not transcribe the recording. Please try again.",
      })
    : sendJson(res, 503, { error: "voice_unavailable", message: "Voice could not connect. Please try again." });
}

async function callProvider(
  ctx: ApiCtx,
  credential: OpenAICredential,
  kind: UploadKind,
  work: (caller: (timeoutMs: number) => Caller, clientGone: AbortSignal) => Promise<void>,
): Promise<void> {
  const { res } = ctx;
  const controller = new AbortController();
  const finished = new AbortController();
  const disconnect = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once("close", disconnect);
  try {
    await work(
      (timeoutMs) => ({
        user: ctx.actor!.p,
        org: orgId(),
        credential,
        signal: AbortSignal.any([controller.signal, finished.signal, AbortSignal.timeout(timeoutMs)]),
      }),
      controller.signal,
    );
  } catch (error) {
    reportVoiceError(error, kind === "voice" ? "voice_provider" : "dictation_provider", controller.signal.aborted);
    if (!controller.signal.aborted) providerFailure(res, error, kind);
  } finally {
    finished.abort();
    res.off("close", disconnect);
  }
}

export async function transcribeUpload(
  ctx: ApiCtx,
  credential: OpenAICredential,
  prompt?: string,
  kind: UploadKind = "dictation",
): Promise<string | null | undefined> {
  const { req, res } = ctx;
  const mimeType = req.headers["content-type"]?.split(";")[0]?.trim() ?? "";
  if (!Object.hasOwn(dictationFormats, mimeType)) {
    sendJson(res, 415, { error: "unsupported_audio" });
    return undefined;
  }
  extendBodyDeadline(req, TRANSCRIBE_TIMEOUT_MS);
  let text: string | null | undefined;
  await callProvider(ctx, credential, kind, async (caller, clientGone) => {
    let audio: { file: string; size: number };
    try {
      audio = await spool(req, clientGone);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        res.setHeader("connection", "close");
        return sendJson(res, 413, { error: "payload_too_large", message: error.message });
      }
      reportVoiceError(error, "dictation_upload", clientGone.aborted);
      if (clientGone.aborted) return;
      return sendJson(res, 503, {
        error: "dictation_unavailable",
        message: "The server could not store the recording.",
      });
    }
    try {
      text = audio.size
        ? await transcribe(audio.file, audio.size, mimeType, caller(TRANSCRIBE_TIMEOUT_MS), prompt)
        : null;
    } finally {
      await rm(audio.file, { force: true }).catch((error: unknown) => reportVoiceError(error, "dictation_cleanup"));
    }
  });
  return text;
}

async function dictate(ctx: ApiCtx): Promise<void> {
  const credential = voiceCredential(ctx);
  if (!credential)
    return sendJson(ctx.res, 404, {
      error: "dictation_disabled",
      message: "Dictation is not enabled for this account.",
    });
  const text = await transcribeUpload(ctx, credential);
  if (text === undefined) return;
  return text === null ? sendJson(ctx.res, 400, { error: "empty_audio" }) : sendJson(ctx.res, 200, { text });
}

const VOICE_PREFERENCE_KEY = "live-voice";

async function savedVoice(ctx: ApiCtx): Promise<string | undefined> {
  try {
    return liveVoiceName((await ctx.deps.uiState.get(uiStateId(ctx.actor!.p, VOICE_PREFERENCE_KEY)))?.value);
  } catch (error) {
    reportVoiceError(error, "voice_preference");
    return undefined;
  }
}

async function voiceSettings(ctx: ApiCtx): Promise<void> {
  const enabled = Boolean(voiceCredential(ctx));
  return sendJson(ctx.res, 200, {
    enabled,
    model: LIVE_MODEL,
    ...(enabled
      ? { voice: (await savedVoice(ctx)) ?? DEFAULT_LIVE_VOICE, voices: LIVE_VOICES, prompts: VOICE_PROMPTS }
      : {}),
  });
}

async function chooseVoice(ctx: ApiCtx): Promise<void> {
  if (!voiceCredential(ctx)) return sendJson(ctx.res, 404, { error: "voice_disabled" });
  const voice = liveVoiceName((ctx.body as { voice?: unknown } | null)?.voice);
  if (!voice) return sendJson(ctx.res, 400, { error: "invalid_voice" });
  await storeUiState(ctx.deps.uiState, uiStateId(ctx.actor!.p, VOICE_PREFERENCE_KEY), {
    value: voice,
    updatedAt: Date.now(),
  });
  return sendJson(ctx.res, 200, { voice });
}

async function liveVoice(ctx: ApiCtx): Promise<void> {
  const { req, res } = ctx;
  const credential = voiceCredential(ctx);
  if (!credential) return sendJson(res, 404, { error: "voice_disabled" });
  let offer: { sdp?: unknown; briefing?: unknown } | null;
  try {
    offer = JSON.parse((await readBodyBytes(req, 65_536)).toString("utf8")) as {
      sdp?: unknown;
      briefing?: unknown;
    } | null;
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      res.setHeader("connection", "close");
      return sendJson(res, 413, { error: "offer_too_large" });
    }
    return sendJson(res, 400, { error: "invalid_offer" });
  }
  const sdp = offer?.sdp;
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > 60_000)
    return sendJson(res, 400, { error: "invalid_offer" });
  return callProvider(ctx, credential, "voice", async (caller) =>
    sendJson(
      res,
      201,
      await createLiveVoice(
        sdp,
        caller(LIVE_SESSION_TIMEOUT_MS),
        typeof offer?.briefing === "string" ? offer.briefing : undefined,
        await savedVoice(ctx),
      ),
    ),
  );
}

async function recordSpoken(ctx: ApiCtx): Promise<void> {
  const { res } = ctx;
  if (!voiceCredential(ctx)) return sendJson(res, 404, { error: "voice_disabled" });
  const user = ctx.actor!.p;
  const body = isObj(ctx.body) ? ctx.body : {};
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const threadRef = typeof body.threadRef === "string" ? body.threadRef : "";
  if (!text || !threadRef) return sendJson(res, 400, { error: "invalid_spoken" });
  if (Array.from(text).length > MESSAGE_CHARS)
    return sendJson(res, 413, {
      error: "content_too_large",
      message: `Spoken words are limited to ${MESSAGE_CHARS} characters.`,
    });
  const sessions = ctx.deps.sessions!;
  const session = await sessions.getByThread(threadRef);
  const found = session && (await ctx.app.getSessionForViewer(session.id, { actorId: user }, { tailTurns: 1 }));
  const mine = found?.session.surface === "web" && found.session.type === "dm" && ownsWebThread(threadRef, user);
  if (!found?.session.canContinue || !mine) return sendJson(res, 404, { error: "not_found" });
  const ownRun = async (value: unknown): Promise<string | undefined> => {
    const id = normalizeTurnId(typeof value === "string" ? value : null);
    const run = id ? await ctx.deps.runs!.get(id) : null;
    const own = run?.request.conversation.threadRef === threadRef && samePerson(run.request.actor.id, user);
    return own ? run.id : undefined;
  };
  const [runId, before] = [await ownRun(body.runId), await ownRun(body.before)];
  const said = { action: "spoken", text, ...(runId ? { runId } : {}), ...(before ? { before } : {}) };
  const item = await sessions.append({ sessionId: found.session.id }, { kind: "Retraction", body: said });
  sendJson(res, 201, { seq: item.seq, runId: runId ?? null });
  ctx.deps.sessionStateBus?.emit({
    threadRef,
    sessionId: found.session.id,
    participants: await sessions.participantsOf(found.session.id),
    state: "metadata",
    at: Date.now(),
  });
}

export const voiceRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/web/dictation",
    browser: true,
    actor: "person",
    auth: "source",
    handle: (ctx) => {
      const enabled = Boolean(voiceCredential(ctx));
      sendJson(ctx.res, 200, { enabled, provider: enabled ? "OpenAI" : null });
    },
  },
  {
    method: "POST",
    path: "/v1/web/dictation",
    browser: true,
    actor: "person",
    auth: "source",
    streamBody: true,
    handle: dictate,
  },
  {
    method: "GET",
    path: "/v1/web/voice",
    browser: true,
    actor: "person",
    auth: "source",
    handle: voiceSettings,
  },
  {
    method: "PUT",
    path: "/v1/web/voice",
    browser: true,
    actor: "person",
    auth: "source",
    handle: chooseVoice,
  },
  {
    method: "POST",
    path: "/v1/web/voice/sessions",
    browser: true,
    actor: "person",
    auth: "source",
    streamBody: true,
    handle: liveVoice,
  },
  {
    method: "POST",
    path: "/v1/web/voice/spoken",
    browser: true,
    actor: "person",
    auth: "source",
    handle: recordSpoken,
  },
];
