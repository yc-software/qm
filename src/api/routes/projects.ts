import { sendJson } from "../http.ts";
import { isObj } from "./shared.ts";
import { withActor, type ApiCtx, type Route } from "./route.ts";
import { PROJECT_ICON_HINT, validProjectIcon, type ProjectIcon } from "../../projects/project-store.ts";

async function capabilityPrincipal(ctx: ApiCtx, requested: string, listOnly = false): Promise<string | null> {
  if (!ctx.capability) return requested;
  if (ctx.capability.botActor === true) {
    sendJson(ctx.res, 403, { error: "forbidden", message: "bot work can't use project tools" });
    return null;
  }
  if (requested && requested !== ctx.capability.actorId) {
    sendJson(ctx.res, 404, { error: "not_found" });
    return null;
  }
  if (!listOnly && !(await ctx.app.roomAudience(ctx.capability)).internalRoom) {
    sendJson(ctx.res, 403, { error: "forbidden", message: "project management requires an all-internal conversation" });
    return null;
  }
  return ctx.capability.actorId;
}

async function listProjects(ctx: ApiCtx): Promise<void> {
  const requested = (ctx.url.searchParams.get("principalId") ?? "").trim();
  const principalId = await capabilityPrincipal(ctx, requested, true);
  if (principalId === null) return;
  if (!principalId) return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId required" });
  const internal = !ctx.capability || (await ctx.app.roomAudience(ctx.capability)).internalRoom;
  return sendJson(ctx.res, 200, { projects: internal ? await ctx.app.listProjects(principalId) : [] });
}

async function createProject(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const requested = typeof body.principalId === "string" ? body.principalId.trim() : "";
  const principalId = await capabilityPrincipal(ctx, requested);
  if (principalId === null) return;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!principalId || !name)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId and name required" });
  const project = await ctx.app.createProject(principalId, name);
  return project ? sendJson(ctx.res, 201, { project }) : sendJson(ctx.res, 403, { error: "forbidden" });
}

function mutationResponse(ctx: ApiCtx, result: Awaited<ReturnType<ApiCtx["app"]["addProjectMember"]>>): void {
  if (result.status === "ok") return sendJson(ctx.res, 200, { project: result.project });
  if (result.status === "not_found") return sendJson(ctx.res, 404, { error: "not_found" });
  if (result.status === "forbidden")
    return sendJson(ctx.res, ctx.capability ? 404 : 403, { error: ctx.capability ? "not_found" : "forbidden" });
  if (result.status === "invalid_name")
    return sendJson(ctx.res, 400, { error: "invalid_name", message: "project name required" });
  if (result.status === "invalid_icon")
    return sendJson(ctx.res, 400, { error: "invalid_icon", message: PROJECT_ICON_HINT });
  if (result.status === "invalid_channel")
    return sendJson(ctx.res, 400, {
      error: "invalid_channel",
      message: "channel not found among the channels you can see",
    });
  if (result.status === "channel_in_use")
    return sendJson(ctx.res, 409, {
      error: "channel_in_use",
      message: "that channel already has its own workspace — it can't also be a project's home channel",
    });
  return sendJson(ctx.res, 400, {
    error: "invalid_member",
    message: "member must be an internal directory member and cannot be the project owner",
  });
}

async function addProjectMember(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const requested = typeof body.principalId === "string" ? body.principalId.trim() : "";
  const principalId = await capabilityPrincipal(ctx, requested);
  if (principalId === null) return;
  const memberId = typeof body.memberId === "string" ? body.memberId.trim() : "";
  if (!principalId || !memberId)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId and memberId required" });
  return mutationResponse(ctx, await ctx.app.addProjectMember(ctx.params.id!, principalId, memberId));
}

async function renameProject(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const requested = typeof body.principalId === "string" ? body.principalId.trim() : "";
  const principalId = await capabilityPrincipal(ctx, requested);
  if (principalId === null) return;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const hasIcon = Object.hasOwn(body, "icon");
  if (!principalId || (!name && !hasIcon))
    return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId and name or icon required" });
  if (hasIcon && !validProjectIcon(body.icon)) return mutationResponse(ctx, { status: "invalid_icon" });
  if (name) {
    const renamed = await ctx.app.renameProject(ctx.params.id!, principalId, name);
    if (!hasIcon || renamed.status !== "ok") return mutationResponse(ctx, renamed);
  }
  return mutationResponse(
    ctx,
    await ctx.app.setProjectIcon(ctx.params.id!, principalId, body.icon as ProjectIcon | null),
  );
}

async function removeProjectMember(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const requested = typeof body.principalId === "string" ? body.principalId.trim() : "";
  const principalId = await capabilityPrincipal(ctx, requested);
  if (principalId === null) return;
  const memberId = ctx.params.memberId?.trim() ?? "";
  if (!principalId || !memberId)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId and memberId required" });
  return mutationResponse(ctx, await ctx.app.removeProjectMember(ctx.params.id!, principalId, memberId));
}

async function setProjectSlackChannel(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const requested = typeof body.principalId === "string" ? body.principalId.trim() : "";
  const principalId = await capabilityPrincipal(ctx, requested);
  if (principalId === null) return;
  const channel = typeof body.channel === "string" ? body.channel.trim() : "";
  if (!principalId || !channel)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId and channel required" });
  return mutationResponse(ctx, await ctx.app.setProjectSlackChannel(ctx.params.id!, principalId, channel));
}

async function clearProjectSlackChannel(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const requested = typeof body.principalId === "string" ? body.principalId.trim() : "";
  const principalId = await capabilityPrincipal(ctx, requested);
  if (principalId === null) return;
  if (!principalId) return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId required" });
  return mutationResponse(ctx, await ctx.app.setProjectSlackChannel(ctx.params.id!, principalId, null));
}

export const projectRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/projects", actor: "query.principalId", auth: "either", handle: listProjects },
  ...withActor("body.principalId", [
    {
      method: "PATCH",
      path: "/v1/projects/:id",
      browser: true,
      auth: "either",
      allowedInStrict: true,
      handle: renameProject,
    },
    {
      method: "PUT",
      path: "/v1/projects/:id/slack-channel",
      browser: true,
      auth: "either",
      handle: setProjectSlackChannel,
    },
    {
      method: "DELETE",
      path: "/v1/projects/:id/slack-channel",
      browser: true,
      auth: "either",
      handle: clearProjectSlackChannel,
    },
    {
      method: "POST",
      path: "/v1/projects",
      browser: true,
      auth: "either",
      allowedInStrict: true,
      handle: createProject,
    },
    {
      method: "POST",
      path: "/v1/projects/:id/members",
      browser: true,
      auth: "either",
      allowedInStrict: true,
      handle: addProjectMember,
    },
    {
      method: "DELETE",
      path: "/v1/projects/:id/members/:memberId",
      browser: true,
      auth: "either",
      allowedInStrict: true,
      handle: removeProjectMember,
    },
  ]),
];
