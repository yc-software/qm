import { z } from "zod";
import { HARNESS_BRIDGE_AUD, mintCapabilityToken, SANDBOX_MODEL_AUD } from "../../auth/capability-token.ts";
import { samePerson } from "../../directory/person.ts";
import {
  HARNESS_COMMAND_TYPES,
  HARNESS_KINDS,
  HARNESS_WAIT_DEFAULT_SECONDS,
  HARNESSES,
} from "../../harness/harness-sessions.ts";
import { harnessLaunchScript, HARNESS_SYNC_PATH } from "../../harness/harness-launch.ts";
import { personalScope } from "../../types.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import {
  HARNESS_ARCHIVE_PATH,
  releaseNoticeBody,
  SANDBOX_RELEASE_NOTICE_PATH,
  SESSION_ARCHIVE_MAX_BODY_BYTES,
  SESSION_ARCHIVE_PATH,
  sessionArchiveBody,
  type SessionArchive,
} from "../../harness/session-archive.ts";
import { capabilityComputerRefusal, SandboxAccessError } from "../../sandbox/sandbox-resources.ts";
import { sendJson } from "../http.ts";
import { scopeAuthorized, uploadScope } from "./file-uploads.ts";
import { audit } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

const archivesOff = (ctx: Pick<ApiCtx, "res">) =>
  sendJson(ctx.res, 404, { error: "session_archives_off", message: "this deployment does not save session logs" });

const createBody = z.strictObject({
  purpose: z.string().trim().min(1),
  harness: z.enum(HARNESS_KINDS).default("claude-code"),
  sandboxId: z.string().min(1).optional(),
  cwd: z.string().min(1),
  model: z.string().min(1).optional(),
  smallModel: z.string().min(1).optional(),
  archivePaths: z.array(z.string().min(1)).default([]),
  resume: z
    .string()
    .regex(/^[\w.-]{1,128}$/)
    .optional(),
});

const commandBody = z.strictObject({
  type: z.enum(HARNESS_COMMAND_TYPES),
  text: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
  behavior: z.enum(["allow", "deny"]).optional(),
  message: z.string().optional(),
  answers: z.record(z.string(), z.string()).optional(),
  option: z.string().min(1).optional(),
  value: z.string().min(1).optional(),
  reason: z.string().optional(),
});

const waitBody = z.strictObject({
  after: z.number().int().min(0).optional(),
  timeoutSeconds: z.number().int().min(0).default(HARNESS_WAIT_DEFAULT_SECONDS),
});

const event = z.looseObject({ seq: z.number().int().positive(), at: z.number(), kind: z.string().min(1) });
const syncBody = z.strictObject({
  events: z.array(event),
  commandCursor: z.number().int().min(0),
  wait: z.boolean().default(false),
});

async function create(ctx: ApiCtx) {
  const { capability, deps, res } = ctx;
  if (!capability?.threadRef) return sendJson(res, 403, { error: "conversation_token_required" });
  const parsed = createBody.safeParse(ctx.body);
  if (!parsed.success) return sendJson(res, 400, { error: "bad_request", message: parsed.error.message });
  const { sandboxId, cwd, model, smallModel, archivePaths, resume, ...fields } = parsed.data;
  const { harness } = fields;
  const { name, billing, companyModels } = HARNESSES[harness];
  if (!capability.internalAudience)
    return sendJson(res, 403, {
      error: "internal_audience_required",
      message: `${name} sessions start only from all-internal conversations`,
    });
  if (
    !companyModels &&
    (!carriesPersonAuthority(capability) || capability.scopeId !== personalScope(capability.actorId))
  )
    return sendJson(res, 403, {
      error: "personal_conversation_required",
      message: `${name} runs on the person's own ${billing}, so it starts only from their own 1:1 conversation`,
    });
  if (companyModels && (!model || !smallModel))
    return sendJson(res, 400, { error: "bad_request", message: `${name} sessions need model and smallModel` });
  const computer = await (
    sandboxId
      ? deps.sandboxResources.access(capability.actorId, sandboxId)
      : deps.sandboxResources.resolve(capability.scopeId)
  )
    .then((found) => {
      const refusal = found && capabilityComputerRefusal(found, capability);
      return refusal ? new SandboxAccessError(refusal) : found;
    })
    .catch((e: unknown) => {
      if (e instanceof SandboxAccessError) return e;
      throw e;
    });
  if (!computer || computer instanceof SandboxAccessError)
    return sendJson(res, 400, {
      error: "unknown_computer",
      message: computer?.message ?? "this conversation has no default computer; pass sandboxId",
    });
  if (!companyModels && computer.ownerScopeId !== capability.scopeId)
    return sendJson(res, 403, {
      error: "personal_computer_required",
      message: `${name} keeps the person's own sign-in on its computer, so it runs only on one of their own`,
    });
  const session = await deps.harness.create({
    owner: capability.actorId,
    createdBy: capability.actorId,
    ownerScopeId: capability.scopeId,
    ...(capability.botActor ? { botActor: true } : {}),
    ...(capability.destination ? { destination: capability.destination } : {}),
    threadRef: capability.threadRef,
    ...fields,
    sandboxId: computer.id,
  });
  const sessionToken = (aud: string) =>
    mintCapabilityToken(
      {
        actorId: capability.actorId,
        scopeId: capability.scopeId,
        ...(capability.botActor ? { botActor: true } : {}),
        internalAudience: true,
        ...(capability.personAuthority ? { personAuthority: true } : {}),
        aud,
        harness: session.id,
        exp: 0,
      },
      ctx.capabilityKeys![0]!,
      deps.capabilityTokenCompression,
    );
  const script = harnessLaunchScript({
    sessionId: session.id,
    harness,
    bridgeSource: await deps.harness.bridgeSource(),
    driverSource: await deps.harness.bridgeSource(`${harness}.mjs`),
    ...(deps.sessionArchives ? { collectorSource: await deps.sessionArchives.collectorSource() } : {}),
    cwd,
    ...(model ? { model } : {}),
    ...(smallModel ? { smallModel } : {}),
    ...(resume ? { resume } : {}),
    archivePaths,
    token: await sessionToken(HARNESS_BRIDGE_AUD),
    ...(companyModels ? { modelToken: await sessionToken(SANDBOX_MODEL_AUD) } : {}),
  });
  audit(ctx, {
    principalId: capability.actorId,
    action: "harness.create",
    resource: session.id,
    scopeLabel: capability.scopeId,
  });
  res.writeHead(201, { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" });
  res.end(script);
}

async function owned(ctx: ApiCtx) {
  const session = await ctx.deps.harness.get(ctx.params.id!);
  if (!session || !ctx.capability || session.ownerScopeId !== ctx.capability.scopeId) {
    sendJson(ctx.res, 404, { error: "not_found" });
    return null;
  }
  return session;
}

async function list(ctx: ApiCtx) {
  if (!ctx.capability) return sendJson(ctx.res, 403, { error: "forbidden" });
  return sendJson(ctx.res, 200, { sessions: await ctx.deps.harness.list(ctx.capability.scopeId) });
}

async function read(ctx: ApiCtx) {
  const session = await owned(ctx);
  if (session) sendJson(ctx.res, 200, { session });
}

async function command(ctx: ApiCtx) {
  const session = await owned(ctx);
  if (!session) return;
  const { name, billing, companyModels } = HARNESSES[session.harness];
  if (!companyModels && !carriesPersonAuthority(ctx.capability!))
    return sendJson(ctx.res, 403, {
      error: "personal_conversation_required",
      message: `${name} runs on the person's own ${billing}, so only their own turns can drive it`,
    });
  const parsed = commandBody.safeParse(ctx.body);
  if (!parsed.success) return sendJson(ctx.res, 400, { error: "bad_request", message: parsed.error.message });
  const added = await ctx.deps.harness.command(session.id, {
    ...parsed.data,
    by: "qm",
    onBehalfOf: ctx.capability!.actorId,
  });
  if (!added) return sendJson(ctx.res, 409, { error: "session_ended" });
  return sendJson(ctx.res, 201, { command: added });
}

async function wait(ctx: ApiCtx) {
  const session = await owned(ctx);
  if (!session) return;
  const parsed = waitBody.safeParse(ctx.body ?? {});
  if (!parsed.success) return sendJson(ctx.res, 400, { error: "bad_request", message: parsed.error.message });
  const result = await ctx.deps.harness.wait(session.id, parsed.data.after, parsed.data.timeoutSeconds * 1000);
  return result ? sendJson(ctx.res, 200, result) : sendJson(ctx.res, 410, { error: "gone" });
}

async function sync(ctx: ApiCtx) {
  const { capability, deps, res } = ctx;
  const id = capability?.harness;
  if (!capability || !id) return sendJson(res, 403, { error: "forbidden" });
  const session = await deps.harness.get(id);
  if (!session || session.ownerScopeId !== capability.scopeId || !samePerson(session.owner, capability.actorId))
    return sendJson(res, 410, { error: "gone" });
  const parsed = syncBody.safeParse(ctx.body);
  if (!parsed.success) return sendJson(res, 400, { error: "bad_request", message: parsed.error.message });
  const result = await deps.harness.sync(session, parsed.data);
  return result ? sendJson(res, 200, result) : sendJson(res, 410, { error: "gone" });
}

async function archive(ctx: ApiCtx, input: Omit<SessionArchive, "body" | "label"> & { label?: string }) {
  const archives = ctx.deps.sessionArchives;
  if (!archives) return archivesOff(ctx);
  const parsed = sessionArchiveBody.safeParse(ctx.body);
  if (!parsed.success) return sendJson(ctx.res, 400, { error: "bad_request", message: parsed.error.message });
  const saved = await archives.save({
    ...input,
    label: input.label ?? parsed.data.label ?? "coding session",
    body: parsed.data,
  });
  audit(ctx, {
    principalId: input.createdBy,
    action: "session.archive",
    resource: saved.report.id,
    scopeLabel: input.ownerScopeId,
  });
  return sendJson(ctx.res, 201, saved);
}

async function archiveFromConversation(ctx: ApiCtx) {
  const { capability } = ctx;
  if (!capability?.threadRef) return sendJson(ctx.res, 403, { error: "conversation_token_required" });
  const scope = uploadScope(capability, capability.actorId);
  if (!scope || !(await scopeAuthorized(ctx, capability.actorId, scope)))
    return sendJson(ctx.res, 403, { error: "forbidden" });
  return archive(ctx, {
    ownerScopeId: scope,
    createdBy: capability.actorId,
    ...(capability.destination ? { destination: capability.destination } : {}),
  });
}

async function archiveFromBridge(ctx: ApiCtx) {
  const { capability, deps, res } = ctx;
  const id = capability?.harness;
  if (!capability || !id) return sendJson(res, 403, { error: "forbidden" });
  const session = await deps.harness.get(id);
  if (!session || session.ownerScopeId !== capability.scopeId || !samePerson(session.owner, capability.actorId))
    return sendJson(res, 410, { error: "gone" });
  return archive(ctx, {
    ownerScopeId: session.ownerScopeId,
    createdBy: session.owner,
    ...(session.destination ? { destination: session.destination } : {}),
    label: `Claude Code: ${session.purpose}`,
  });
}

async function collector(ctx: ApiCtx) {
  if (!ctx.deps.sessionArchives) return archivesOff(ctx);
  ctx.res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "private, max-age=300" });
  ctx.res.end(await ctx.deps.sessionArchives.collectorSource());
}

const RELEASE_NOTICE_STATUS = { not_found: 404, unauthorized: 401, retired: 410 } as const;

async function releaseNotice(ctx: ApiCtx) {
  const archives = ctx.deps.sessionArchives;
  if (!archives) return archivesOff(ctx);
  const parsed = releaseNoticeBody.safeParse(ctx.body);
  if (!parsed.success) return sendJson(ctx.res, 400, { error: "bad_request", message: parsed.error.message });
  const outcome = await archives.releaseNotice(ctx.params.id!, ctx.req.headers.authorization, parsed.data);
  if (typeof outcome === "string") return sendJson(ctx.res, RELEASE_NOTICE_STATUS[outcome], { error: outcome });
  return sendJson(ctx.res, 201, outcome);
}

export const harnessSessionRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "POST", path: HARNESS_SYNC_PATH, auth: { aud: HARNESS_BRIDGE_AUD, bearer: true }, handle: sync },
  {
    method: "POST",
    path: HARNESS_ARCHIVE_PATH,
    auth: { aud: HARNESS_BRIDGE_AUD, bearer: true },
    maxBodyBytes: SESSION_ARCHIVE_MAX_BODY_BYTES,
    handle: archiveFromBridge,
  },
  {
    method: "POST",
    path: SESSION_ARCHIVE_PATH,
    auth: "either",
    maxBodyBytes: SESSION_ARCHIVE_MAX_BODY_BYTES,
    handle: archiveFromConversation,
  },
  { method: "GET", path: `${SESSION_ARCHIVE_PATH}/collector`, auth: "either", handle: collector },
  {
    method: "POST",
    path: SANDBOX_RELEASE_NOTICE_PATH,
    auth: "public",
    tenant: { by: "sandbox", key: (params) => params.id },
    handle: releaseNotice,
  },
  { method: "POST", path: "/v1/harness-sessions", auth: "either", handle: create },
  { method: "GET", path: "/v1/harness-sessions", auth: "either", handle: list },
  { method: "GET", path: "/v1/harness-sessions/:id", auth: "either", handle: read },
  { method: "POST", path: "/v1/harness-sessions/:id/commands", auth: "either", handle: command },
  { method: "POST", path: "/v1/harness-sessions/:id/wait", auth: "either", handle: wait },
];
