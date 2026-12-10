import { redactSecrets } from "../../../plugins/chassis/src/redact-secrets.ts";
import type { MemoryAuthority, MemoryService } from "../../memory/memory-service.ts";
import {
  ORGANIZE_REQUEST,
  organizePass,
  PageProposalFailed,
  proposePageChanges,
  type PageModel,
} from "../../memory/page-proposal.ts";
import { isId, pagedNotebook, parsePageChanges, type PageChange } from "../../memory/pages.ts";
import { atLeast } from "../../personas/persona-schema.ts";
import { parseScopeId, personalScope, type ScopeId } from "../../types.ts";
import { reportFailure, swallow } from "../../util/errors.ts";
import { sendJson } from "../http.ts";
import { memoryForRequest } from "./memory-access.ts";
import { withActor, type ApiCtx, type Route } from "./route.ts";
import { audit, isObj } from "./shared.ts";

export async function memoryPagesOn(deps: ApiCtx["deps"], principalId: string): Promise<boolean> {
  return (await deps.featureFlags.enabled("hybrid_memory", personalScope(principalId))) === true;
}

interface PageAccess {
  principalId: string;
  scope: ScopeId;
  subject: string;
  editable: boolean;
  memory: MemoryService;
  by: MemoryAuthority;
}

async function pageAccess(ctx: ApiCtx, write: boolean): Promise<PageAccess | null> {
  const { res, url, body } = ctx;
  const sent = isObj(body) ? body : {};
  const input: Record<string, unknown> = write ? sent : Object.fromEntries(url.searchParams);
  const refuse = (status: number, error: string, message: string): null => {
    sendJson(res, status, { error, message });
    return null;
  };
  const principalId = typeof input.principalId === "string" ? input.principalId : "";
  if (!principalId) return refuse(400, "bad_request", "principalId required");
  if (!(await memoryPagesOn(ctx.deps, principalId)))
    return refuse(403, "feature_disabled", "memory pages are turned off for this person");
  let scope = personalScope(principalId);
  let subject = "the person";
  let editable = true;
  if (input.scope !== undefined && input.scope !== scope) {
    const persona = typeof input.scope === "string" ? parseScopeId(input.scope) : undefined;
    if (persona?.kind !== "persona") return refuse(400, "bad_request", "scope must be persona:<id> when present");
    const [bot, role] = await Promise.all([
      ctx.app.personas?.get(persona.ref),
      ctx.app.personas?.role(principalId, persona.ref),
    ]);
    if (!bot || !role) return refuse(404, "not_found", "no such bot");
    scope = input.scope as ScopeId;
    subject = `the bot ${bot.name}`;
    editable = atLeast(role, "write");
  }
  if (write && !editable) return refuse(403, "forbidden", "your role on this bot does not allow changing its memory");
  const memory = await memoryForRequest(ctx, write ? "write" : "read", principalId, scope);
  if (!memory?.pages || !memory.changePages) return refuse(404, "not_found", "memory pages are not available here");
  return { principalId, scope, subject, editable, memory, by: { actorId: principalId, context: "self" } };
}

async function respond(
  ctx: ApiCtx,
  access: PageAccess,
  action: "read" | "update",
  extra: { undo?: PageChange[]; explanation?: string; next?: string; undone?: true } = {},
): Promise<void> {
  audit(ctx, {
    principalId: access.principalId,
    action: `memory.pages.${action}`,
    resource: "memory",
    scopeLabel: access.scope,
  });
  sendJson(ctx.res, 200, {
    scopeId: access.scope,
    editable: access.editable,
    ...(await pagedNotebook(access.memory, access.scope)),
    ...extra,
  });
}

async function listPages(ctx: ApiCtx): Promise<void> {
  const access = await pageAccess(ctx, false);
  if (access) await respond(ctx, access, "read");
}

async function changePages(ctx: ApiCtx): Promise<void> {
  const access = await pageAccess(ctx, true);
  if (!access) return;
  const changes = parsePageChanges((ctx.body as { changes?: unknown }).changes);
  if (typeof changes === "string") return sendJson(ctx.res, 400, { error: "bad_request", message: changes });
  const undo = await access.memory.changePages!(access.scope, changes, access.by);
  await respond(ctx, access, "update", { undo });
}

function pageModel(ctx: ApiCtx): PageModel | undefined {
  const model = ctx.deps.memoryPageModel;
  if (!model) sendJson(ctx.res, 503, { error: "model_unavailable", message: "No model is set up to change memory." });
  return model;
}

async function carryOut(
  ctx: ApiCtx,
  access: PageAccess,
  model: PageModel,
  input: Omit<Parameters<typeof proposePageChanges>[1], "subject">,
  next?: string,
  held?: PageChange[],
): Promise<void> {
  const { memory, scope, subject, by } = access;
  let proposal;
  try {
    proposal = await proposePageChanges(model, { subject, ...input });
  } catch (error) {
    if (!(error instanceof PageProposalFailed)) throw error;
    reportFailure(`memory pages: proposal for ${scope}`, error);
    swallow(`memory pages: what the model sent for ${scope}`, redactSecrets(error.sent));
    return sendJson(ctx.res, 502, {
      error: "model_failed",
      message: "The model's reply could not be used. Nothing was changed.",
    });
  }
  if (proposal.undo && held) {
    await memory.changePages!(scope, held, by);
    return respond(ctx, access, "update", { undone: true });
  }
  const undo = proposal.changes.length ? await memory.changePages!(scope, proposal.changes, by) : [];
  await respond(ctx, access, "update", { undo, explanation: proposal.explanation, ...(next ? { next } : {}) });
}

async function instructPages(ctx: ApiCtx): Promise<void> {
  const access = await pageAccess(ctx, true);
  if (!access) return;
  const { instruction, pageId, undo, last } = ctx.body as Record<"instruction" | "pageId" | "undo" | "last", unknown>;
  if (typeof instruction !== "string" || !instruction.trim())
    return sendJson(ctx.res, 400, { error: "bad_request", message: "instruction required" });
  const held = undo === undefined ? undefined : parsePageChanges(undo);
  if (typeof held === "string") return sendJson(ctx.res, 400, { error: "bad_request", message: held });
  const model = pageModel(ctx);
  if (!model) return;
  const notebook = await pagedNotebook(access.memory, access.scope);
  const viewing = typeof pageId === "string" ? { viewing: pageId } : {};
  const undoes = held && typeof last === "string" && last.trim() ? { undo: last.trim() } : {};
  await carryOut(ctx, access, model, { request: instruction.trim(), notebook, ...viewing, ...undoes }, undefined, held);
}

async function organizePages(ctx: ApiCtx): Promise<void> {
  const access = await pageAccess(ctx, true);
  if (!access) return;
  const { after } = ctx.body as { after?: unknown };
  if (after !== undefined && !isId(after))
    return sendJson(ctx.res, 400, { error: "bad_request", message: "after must be a fact id when present" });
  const model = pageModel(ctx);
  if (!model) return;
  const notebook = await pagedNotebook(access.memory, access.scope);
  const { filing, next } = organizePass(notebook.unfiled, after);
  if (!filing.length) return respond(ctx, access, "read", { undo: [] });
  await carryOut(ctx, access, model, { request: ORGANIZE_REQUEST, notebook, filing }, next);
}

export const memoryPageRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/memory/pages", browser: true, auth: "source", handle: listPages },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/memory/pages", browser: true, auth: "source", handle: changePages },
    { method: "POST", path: "/v1/memory/pages/instruct", browser: true, auth: "source", handle: instructPages },
    { method: "POST", path: "/v1/memory/pages/organize", browser: true, auth: "source", handle: organizePages },
  ]),
];
