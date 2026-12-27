import { z } from "zod";
import { HARNESS_BRIDGE_AUD, mintCapabilityToken, SANDBOX_MODEL_AUD } from "../../auth/capability-token.ts";
import { samePerson } from "../../directory/person.ts";
import {
  HARNESS_COMMAND_TYPES,
  HARNESS_PERMISSION_MODES,
  HARNESS_WAIT_MAX_SECONDS,
} from "../../harness/harness-sessions.ts";
import { SandboxAccessError } from "../../sandbox/sandbox-resources.ts";
import { sendJson } from "../http.ts";
import { audit } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

const SYNC_PATH = "/v1/harness-sessions/sync";

const launchFields = {
  cwd: z.string().min(1),
  model: z.string().min(1),
  smallModel: z.string().min(1),
  permissionMode: z.enum(HARNESS_PERMISSION_MODES).default("bypassPermissions"),
};

const createBody = z.strictObject({
  purpose: z.string().trim().min(1),
  harness: z.literal("claude-code").default("claude-code"),
  sandboxId: z.string().min(1).optional(),
  ...launchFields,
});

const commandBody = z.strictObject({
  type: z.enum(HARNESS_COMMAND_TYPES),
  text: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
  behavior: z.enum(["allow", "deny"]).optional(),
  message: z.string().optional(),
  answers: z.record(z.string(), z.string()).optional(),
  mode: z.enum(HARNESS_PERMISSION_MODES).optional(),
  reason: z.string().optional(),
});

const launchQuery = z.strictObject(launchFields);

const waitBody = z.strictObject({
  after: z.number().int().min(0).optional(),
  timeoutSeconds: z.number().int().min(0).max(HARNESS_WAIT_MAX_SECONDS).default(HARNESS_WAIT_MAX_SECONDS),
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
  if (!capability.internalAudience)
    return sendJson(res, 403, {
      error: "model_access_required",
      message: "Claude Code runs on the company's models, which this conversation cannot use",
    });
  const parsed = createBody.safeParse(ctx.body);
  if (!parsed.success) return sendJson(res, 400, { error: "bad_request", message: parsed.error.message });
  const { sandboxId, cwd, model, smallModel, permissionMode, ...fields } = parsed.data;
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
  audit(ctx, {
    principalId: capability.actorId,
    action: "harness.create",
    resource: session.id,
    scopeLabel: capability.scopeId,
  });
  const query = new URLSearchParams({ cwd, model, smallModel, permissionMode });
  const launchPath = `/v1/harness-sessions/${session.id}/launch?${query}`;
  return sendJson(res, 201, {
    session,
    launch: `curl -fsS -H "x-agent-capability: $AGENT_API_TOKEN" "$AGENT_API_URL${launchPath}" | bash`,
  });
}

async function launch(ctx: ApiCtx) {
  const session = await owned(ctx);
  if (!session) return;
  const { capability, deps, res } = ctx;
  const parsed = launchQuery.safeParse(Object.fromEntries(ctx.url.searchParams));
  if (!parsed.success) return sendJson(res, 400, { error: "bad_request", message: parsed.error.message });
  if (!session.enabled) return sendJson(res, 409, { error: "session_ended" });
  if (!capability!.internalAudience || !samePerson(session.owner, capability!.actorId))
    return sendJson(res, 403, {
      error: "forbidden",
      message: "only the conversation that created this session can launch it",
    });
  const sessionToken = (aud: string) =>
    mintCapabilityToken(
      {
        actorId: capability!.actorId,
        scopeId: capability!.scopeId,
        ...(capability!.botActor ? { botActor: true } : {}),
        ...(capability!.internalAudience ? { internalAudience: true } : {}),
        ...(capability!.personAuthority ? { personAuthority: true } : {}),
        aud,
        harness: session.id,
        exp: 0,
      },
      ctx.capabilityKeys![0]!,
      deps.capabilityTokenCompression,
    );
  const script = await deps.harness.launchScript(session, {
    ...parsed.data,
    token: await sessionToken(HARNESS_BRIDGE_AUD),
    modelToken: await sessionToken(SANDBOX_MODEL_AUD),
  });
  audit(ctx, {
    principalId: capability!.actorId,
    action: "harness.launch",
    resource: session.id,
    scopeLabel: capability!.scopeId,
  });
  res.writeHead(200, { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" });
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
  const parsed = commandBody.safeParse(ctx.body);
  if (!parsed.success) return sendJson(ctx.res, 400, { error: "bad_request", message: parsed.error.message });
  const added = await ctx.deps.harness.command(session.id, { ...parsed.data, by: ctx.capability!.actorId });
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

export const harnessSessionRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "POST", path: SYNC_PATH, auth: { aud: HARNESS_BRIDGE_AUD, bearer: true }, handle: sync },
  { method: "POST", path: "/v1/harness-sessions", auth: "either", handle: create },
  { method: "GET", path: "/v1/harness-sessions", auth: "either", handle: list },
  { method: "GET", path: "/v1/harness-sessions/:id", auth: "either", handle: read },
  { method: "POST", path: "/v1/harness-sessions/:id/commands", auth: "either", handle: command },
  { method: "GET", path: "/v1/harness-sessions/:id/launch", auth: "either", handle: launch },
  { method: "POST", path: "/v1/harness-sessions/:id/wait", auth: "either", handle: wait },
];
