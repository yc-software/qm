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
import { scopeId } from "../../types.ts";
import { swallowAs } from "../../util/errors.ts";
import { isObj } from "../../util/objects.ts";
import { MAX_BLOB_BYTES } from "../../persistence/blob-transfer.ts";
import { storeUiState, uiStateId } from "../../surfaces/ui-state.ts";
import {
  dictationFormats,
  VOICE_CAPABILITIES,
  VoiceProviderError,
  type Recording,
  type VoiceCapability,
  type VoiceCaller,
  type VoiceCredential,
  type VoiceOption,
  type VoiceProvider,
} from "../../voice/provider.ts";
import { VOICE_PROVIDERS } from "../../voice/providers.ts";
import { createComputerSession, openai, transcribe } from "../../voice/openai.ts";
import { VOICE_PROMPTS } from "../../../plugins/chassis/src/voice-prompts.ts";
import { extendBodyDeadline, sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";

const TRANSCRIBE_TIMEOUT_MS = 600_000;
const LIVE_SESSION_TIMEOUT_MS = 25_000;
const MAX_RETRY_AFTER_S = 3600;
const REJECTED_STATUSES = new Set([400, 401, 402, 403, 404, 422]);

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

interface ProviderAccess {
  provider: VoiceProvider;
  credential: VoiceCredential;
}

async function accessTo(ctx: ApiCtx, provider: VoiceProvider): Promise<ProviderAccess | undefined> {
  ctx.res.setHeader("cache-control", "no-store");
  const credential = ctx.actor?.imp ? undefined : await provider.credential(ctx.deps);
  return credential && { provider, credential };
}

async function configuredProviders(ctx: ApiCtx): Promise<ProviderAccess[]> {
  const access = await Promise.all(VOICE_PROVIDERS.map((provider) => accessTo(ctx, provider)));
  return access.filter((found) => found !== undefined);
}

export const openaiAccess = (ctx: ApiCtx) => accessTo(ctx, openai);

export async function webVoiceEnabled(ctx: ApiCtx): Promise<boolean> {
  if (!ctx.actor || ctx.actor.imp) return false;
  const enabled = await ctx.deps.featureFlags
    ?.enabled("web_voice", scopeId("personal", ctx.actor.p))
    .catch(swallowAs("web: voice flag", false));
  return enabled ?? false;
}

export async function audioRecipients(ctx: ApiCtx): Promise<Record<VoiceCapability, string[]>> {
  const providers = (await configuredProviders(ctx)).map(({ provider }) => provider);
  const offering = (capability: VoiceCapability) => providers.filter((p) => p[capability]).map(({ name }) => name);
  return { dictation: offering("dictation"), live: offering("live") };
}

type UploadKind = "voice" | "dictation" | "meeting";

function meetingFailure(res: ServerResponse, name: string, provider: VoiceProviderError | undefined): boolean {
  const status = provider?.status;
  if (status === 401 || status === 403 || status === 404 || provider?.code === "insufficient_quota") {
    sendJson(res, 403, {
      error: "transcription_refused",
      message: `${name} refused this instance's transcription requests, so the meeting cannot be transcribed.`,
    });
    return true;
  }
  if (status !== undefined && REJECTED_STATUSES.has(status)) {
    sendJson(res, 422, {
      error: "segment_rejected",
      message: `${name} rejected this part of the recording. Retrying will not help.`,
    });
    return true;
  }
  return false;
}

function providerFailure(res: ServerResponse, name: string, error: unknown, kind: UploadKind): void {
  const provider = error instanceof VoiceProviderError ? error : undefined;
  const dictation = kind !== "voice";
  if (provider?.status === 429 && provider.code !== "insufficient_quota") {
    if (provider.retryAfterS !== undefined)
      res.setHeader("retry-after", String(Math.min(provider.retryAfterS, MAX_RETRY_AFTER_S)));
    return sendJson(res, 429, {
      error: "provider_rate_limit",
      message: `${name} is rate limiting requests. Try again shortly.`,
    });
  }
  if (dictation && provider?.recording === "too_large")
    return sendJson(res, 413, { error: "audio_too_large", message: `${name} says this recording is too large.` });
  if (dictation && provider?.recording === "unreadable")
    return sendJson(res, 400, { error: "invalid_audio", message: `${name} could not read this recording.` });
  if (kind === "meeting" && meetingFailure(res, name, provider)) return;
  if (provider?.status !== undefined && REJECTED_STATUSES.has(provider.status))
    return sendJson(res, 502, {
      error: dictation ? "dictation_rejected" : "voice_rejected",
      message: `${name} rejected the request. Retrying will not help.`,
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
  { provider, credential }: ProviderAccess,
  kind: UploadKind,
  work: (caller: (timeoutMs: number) => VoiceCaller, clientGone: AbortSignal) => Promise<void>,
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
    if (!controller.signal.aborted) providerFailure(res, provider.name, error, kind);
  } finally {
    finished.abort();
    res.off("close", disconnect);
  }
}

async function transcribeUpload(
  ctx: ApiCtx,
  access: ProviderAccess,
  kind: UploadKind,
  transcribeWith: (recording: Recording, caller: VoiceCaller) => Promise<string>,
): Promise<string | null | undefined> {
  const { req, res } = ctx;
  const mimeType = req.headers["content-type"]?.split(";")[0]?.trim() ?? "";
  if (!Object.hasOwn(dictationFormats, mimeType)) {
    sendJson(res, 415, { error: "unsupported_audio" });
    return undefined;
  }
  extendBodyDeadline(req, TRANSCRIBE_TIMEOUT_MS);
  let text: string | null | undefined;
  await callProvider(ctx, access, kind, async (caller, clientGone) => {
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
      text = audio.size ? await transcribeWith({ ...audio, mimeType }, caller(TRANSCRIBE_TIMEOUT_MS)) : null;
    } finally {
      await rm(audio.file, { force: true }).catch((error: unknown) => reportVoiceError(error, "dictation_cleanup"));
    }
  });
  return text;
}

export function transcribeMeeting(ctx: ApiCtx, access: ProviderAccess, prompt: string) {
  return transcribeUpload(ctx, access, "meeting", ({ file, size, mimeType }, caller) =>
    transcribe(file, size, mimeType, caller, prompt),
  );
}

function agreedTo(ctx: ApiCtx, { name }: VoiceProvider): boolean {
  const agreed = ctx.url.searchParams.get("recipients");
  if (agreed === null || agreed.split(",").includes(name)) return true;
  sendJson(ctx.res, 409, {
    error: "recipient_not_agreed",
    message: `This would send your audio to ${name}, which you haven't agreed to yet.`,
  });
  return false;
}

async function dictate(ctx: ApiCtx): Promise<void> {
  const choice = await chosenModel(ctx, "dictation");
  if (!choice)
    return sendJson(ctx.res, 404, {
      error: "dictation_disabled",
      message: "Dictation is not enabled for this account.",
    });
  if (!agreedTo(ctx, choice.provider)) return;
  const text = await transcribeUpload(ctx, choice, "dictation", (recording, caller) =>
    choice.provider.dictation!.transcribe(recording, choice.model.id, caller),
  );
  if (text === undefined) return;
  return text === null ? sendJson(ctx.res, 400, { error: "empty_audio" }) : sendJson(ctx.res, 200, { text });
}

const PREFERENCE_KEYS = { voice: "live-voice", live: "live-model", dictation: "dictation-model" } as const;
type AudioPreference = keyof typeof PREFERENCE_KEYS;

async function savedPreference(ctx: ApiCtx, preference: AudioPreference): Promise<unknown> {
  try {
    return (await ctx.deps.uiState.get(uiStateId(ctx.actor!.p, PREFERENCE_KEYS[preference])))?.value;
  } catch (error) {
    reportVoiceError(error, "voice_preference");
    return undefined;
  }
}

function savePreference(ctx: ApiCtx, preference: AudioPreference, value: string) {
  const id = uiStateId(ctx.actor!.p, PREFERENCE_KEYS[preference]);
  return storeUiState(ctx.deps.uiState, id, { value, updatedAt: Date.now() });
}

interface ModelChoice extends ProviderAccess {
  model: VoiceOption;
}

function modelChoices(access: ProviderAccess[], capability: VoiceCapability): ModelChoice[] {
  return access.flatMap((found) => found.provider[capability]?.models.map((model) => ({ ...found, model })) ?? []);
}

async function chosenModel(
  ctx: ApiCtx,
  capability: VoiceCapability,
  offered?: ModelChoice[],
): Promise<ModelChoice | undefined> {
  const [choices, saved] = await Promise.all([
    offered ?? configuredProviders(ctx).then((access) => modelChoices(access, capability)),
    savedPreference(ctx, capability),
  ]);
  return choices.find(({ model }) => model.id === saved) ?? choices[0];
}

const optionId = (options: readonly VoiceOption[], value: unknown) => options.find(({ id }) => id === value)?.id;

async function chosenLive(ctx: ApiCtx) {
  const [choice, savedVoice] = await Promise.all([chosenModel(ctx, "live"), savedPreference(ctx, "voice")]);
  const live = choice?.provider.live;
  return live && { ...choice, live, voice: optionId(live.voices, savedVoice) ?? live.voices[0]!.id };
}

async function voiceSettings(ctx: ApiCtx): Promise<void> {
  const choice = await chosenLive(ctx);
  if (!choice) return sendJson(ctx.res, 200, { enabled: false });
  const { provider, live, voice } = choice;
  return sendJson(ctx.res, 200, {
    enabled: true,
    provider: provider.name,
    voice,
    voices: live.voices,
    prompts: VOICE_PROMPTS,
  });
}

async function chooseVoice(ctx: ApiCtx): Promise<void> {
  const choice = await chosenLive(ctx);
  if (!choice) return sendJson(ctx.res, 404, { error: "voice_disabled" });
  const voice = optionId(choice.live.voices, (ctx.body as { voice?: unknown } | null)?.voice);
  if (!voice) return sendJson(ctx.res, 400, { error: "invalid_voice" });
  await savePreference(ctx, "voice", voice);
  return sendJson(ctx.res, 200, { voice });
}

async function audioModels(ctx: ApiCtx): Promise<void> {
  const access = await configuredProviders(ctx);
  if (!access.length) return sendJson(ctx.res, 404, { error: "voice_disabled" });
  return callProvider(ctx, access[0]!, "voice", async (caller, clientGone) => {
    const usableModels = async ({ provider, credential }: ProviderAccess) => {
      try {
        return await provider.usableModels?.({ ...caller(LIVE_SESSION_TIMEOUT_MS), credential });
      } catch (error) {
        if (access.length === 1 || clientGone.aborted) throw error;
        reportVoiceError(error, "voice_provider");
        return new Set<string>();
      }
    };
    const usable = new Map(
      await Promise.all(access.map(async (found) => [found.provider, await usableModels(found)] as const)),
    );
    const settings = await Promise.all(
      VOICE_CAPABILITIES.map(async (capability) => {
        const offered = modelChoices(access, capability);
        const models = offered
          .filter(({ provider, model }) => usable.get(provider)?.has(model.id) ?? true)
          .map(({ provider, model }) => ({ ...model, provider: provider.name }));
        return [capability, { model: (await chosenModel(ctx, capability, offered))?.model.id ?? null, models }];
      }),
    );
    sendJson(ctx.res, 200, Object.fromEntries(settings));
  });
}

async function chooseAudioModels(ctx: ApiCtx): Promise<void> {
  const access = await configuredProviders(ctx);
  if (!access.length) return sendJson(ctx.res, 404, { error: "voice_disabled" });
  const body = (ctx.body ?? {}) as Record<string, unknown>;
  const picked = VOICE_CAPABILITIES.filter((capability) => body[capability] !== undefined).map((capability) => {
    const offered = modelChoices(access, capability).map(({ model }) => model);
    return [capability, optionId(offered, body[capability])] as const;
  });
  if (!picked.length || picked.some(([, model]) => !model)) return sendJson(ctx.res, 400, { error: "invalid_model" });
  for (const [capability, model] of picked) await savePreference(ctx, capability, model!);
  return sendJson(ctx.res, 200, Object.fromEntries(picked));
}

async function negotiateSession(
  ctx: ApiCtx,
  access: ProviderAccess | undefined,
  create: (sdp: string, caller: VoiceCaller, briefing?: string) => Promise<unknown>,
): Promise<void> {
  const { req, res } = ctx;
  if (!access) return sendJson(res, 404, { error: "voice_disabled" });
  let offer: { sdp?: unknown; briefing?: unknown } | null;
  try {
    offer = JSON.parse((await readBodyBytes(req, 65_536)).toString("utf8")) as typeof offer;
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
  const briefing = typeof offer?.briefing === "string" ? offer.briefing : undefined;
  return callProvider(ctx, access, "voice", async (caller) =>
    sendJson(res, 201, await create(sdp, caller(LIVE_SESSION_TIMEOUT_MS), briefing)),
  );
}

async function startLiveSession(ctx: ApiCtx): Promise<void> {
  const choice = await chosenLive(ctx);
  if (!choice) return sendJson(ctx.res, 404, { error: "voice_disabled" });
  const { provider, live, model, voice } = choice;
  if (!agreedTo(ctx, provider)) return;
  return negotiateSession(ctx, choice, (sdp, caller, briefing) =>
    live.connect({ sdp, briefing }, { model: model.id, voice }, caller),
  );
}

function voiceReport(body: unknown) {
  if (!isObj(body) || typeof body.outcome !== "string" || typeof body.seconds !== "number") return undefined;
  if (!Array.isArray(body.sessions) || !Array.isArray(body.events)) return undefined;
  return {
    outcome: body.outcome,
    ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
    seconds: body.seconds,
    sessions: body.sessions.map(String),
    events: body.events.filter(isObj).map(({ at, kind, value }) => ({ at: Number(at), kind, value })),
  };
}

async function recordVoiceReport(ctx: ApiCtx): Promise<void> {
  if (!(await chosenModel(ctx, "live"))) return sendJson(ctx.res, 404, { error: "voice_disabled" });
  const report = voiceReport(ctx.body);
  if (!report) return sendJson(ctx.res, 400, { error: "invalid_report" });
  console.info(`[voice] call report ${JSON.stringify({ user: ctx.actor!.p, ...report })}`);
  return sendJson(ctx.res, 200, { ok: true });
}

export const voiceRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/web/dictation",
    browser: true,
    actor: "person",
    auth: "source",
    handle: async (ctx) => {
      const choice = await chosenModel(ctx, "dictation");
      sendJson(ctx.res, 200, { enabled: Boolean(choice), provider: choice?.provider.name ?? null });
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
    method: "GET",
    path: "/v1/web/audio-models",
    browser: true,
    actor: "person",
    auth: "source",
    handle: audioModels,
  },
  {
    method: "PUT",
    path: "/v1/web/audio-models",
    browser: true,
    actor: "person",
    auth: "source",
    handle: chooseAudioModels,
  },
  {
    method: "POST",
    path: "/v1/web/voice/sessions",
    browser: true,
    actor: "person",
    auth: "source",
    streamBody: true,
    handle: startLiveSession,
  },
  {
    method: "POST",
    path: "/v1/web/voice/reports",
    browser: true,
    actor: "person",
    auth: "source",
    handle: recordVoiceReport,
  },
  {
    method: "POST",
    path: "/v1/web/voice/control",
    browser: true,
    actor: "person",
    auth: "source",
    streamBody: true,
    handle: async (ctx) =>
      negotiateSession(ctx, (await webVoiceEnabled(ctx)) ? await openaiAccess(ctx) : undefined, createComputerSession),
  },
];
