import { z } from "zod";
import { HARNESS_BRIDGE_AUD, mintCapabilityToken, SANDBOX_MODEL_AUD } from "../../auth/capability-token.ts";
import { samePerson } from "../../directory/person.ts";
import { HARNESS_COMMAND_TYPES, HARNESS_KINDS, HARNESSES } from "../../harness/harness-sessions.ts";
import { SandboxAccessError } from "../../sandbox/sandbox-resources.ts";
import { personalScope } from "../../types.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { sendJson } from "../http.ts";
import { audit } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

const SYNC_PATH = "/v1/harness-sessions/sync";

const createBody = z.strictObject({
  purpose: z.string().trim().min(1),
  harness: z.enum(HARNESS_KINDS).default("claude-code"),
  sandboxId: z.string().min(1).optional(),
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
  const { sandboxId, harness } = parsed.data;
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
  const computer = await (
    sandboxId
      ? deps.sandboxResources.access(capability.actorId, sandboxId)
      : deps.sandboxResources.resolve(capability.scopeId)
  ).catch((e: unknown) => {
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
    ...parsed.data,
    sandboxId: computer.id,
  });
  const sessionToken = (aud: string) =>
    mintCapabilityToken(
      {
        actorId: capability.actorId,
        scopeId: capability.scopeId,
        ...(capability.botActor ? { botActor: true } : {}),
        ...(capability.internalAudience ? { internalAudience: true } : {}),
        ...(capability.personAuthority ? { personAuthority: true } : {}),
        aud,
        harness: session.id,
        exp: 0,
      },
      ctx.capabilityKeys![0]!,
      deps.capabilityTokenCompression,
    );
  const token = await sessionToken(HARNESS_BRIDGE_AUD);
  const modelToken = companyModels ? await sessionToken(SANDBOX_MODEL_AUD) : undefined;
  audit(ctx, {
    principalId: capability.actorId,
    action: "harness.create",
    resource: session.id,
    scopeLabel: capability.scopeId,
  });
  return sendJson(res, 201, { session, token, ...(modelToken ? { modelToken } : {}), syncPath: SYNC_PATH });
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
  const added = await ctx.deps.harness.command(session.id, { ...parsed.data, by: ctx.capability!.actorId });
  if (!added) return sendJson(ctx.res, 409, { error: "session_ended" });
  return sendJson(ctx.res, 201, { command: added });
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

export const harnessSessionRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "POST", path: SYNC_PATH, auth: { aud: HARNESS_BRIDGE_AUD, bearer: true }, handle: sync },
  { method: "POST", path: "/v1/harness-sessions", auth: "either", handle: create },
  { method: "GET", path: "/v1/harness-sessions", auth: "either", handle: list },
  { method: "GET", path: "/v1/harness-sessions/:id", auth: "either", handle: read },
  { method: "POST", path: "/v1/harness-sessions/:id/commands", auth: "either", handle: command },
];
