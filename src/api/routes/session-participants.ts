import { sendJson } from "../http.ts";
import { isObj } from "./shared.ts";
import { type ApiCtx, type Route, tenantOf, withActor } from "./route.ts";

type Mutation = Awaited<ReturnType<ApiCtx["app"]["addSessionParticipants"]>>;

function names(people: readonly { displayName: string }[]): string {
  return new Intl.ListFormat("en", { type: "conjunction" }).format(people.map((person) => person.displayName));
}

function mutationResponse(ctx: ApiCtx, result: Mutation): void {
  if (result.status === "ok") return sendJson(ctx.res, 200, { chat: result.chat });
  if (result.status === "not_found") return sendJson(ctx.res, 404, { error: "not_found" });
  if (result.status === "forbidden")
    return sendJson(ctx.res, 403, { error: "forbidden", message: "You can't change who is in this chat." });
  if (result.status === "confirm_audience")
    return sendJson(ctx.res, 409, {
      error: "confirm_audience",
      gains: result.gains,
      message: `${names(result.gains)} will be able to read this whole chat, including its earlier messages.`,
    });
  return sendJson(ctx.res, 400, {
    error: "invalid_member",
    message: "Only people in your organization's directory can be added.",
  });
}

function principalOf(ctx: ApiCtx): string {
  const principalId = (isObj(ctx.body) ? ctx.body.principalId : undefined) ?? ctx.url.searchParams.get("principalId");
  return typeof principalId === "string" ? principalId.trim() : "";
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.trim() !== "");

async function listParticipants(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx);
  if (!principalId) return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId required" });
  const chat = await ctx.app.sessionParticipants(ctx.params.id!, principalId);
  return chat ? sendJson(ctx.res, 200, { chat }) : sendJson(ctx.res, 404, { error: "not_found" });
}

async function addParticipants(ctx: ApiCtx): Promise<void> {
  const body = isObj(ctx.body) ? ctx.body : {};
  const principalId = principalOf(ctx);
  if (!principalId || !strings(body.memberIds) || (body.audience !== undefined && !strings(body.audience)))
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: "principalId and memberIds required; audience, when sent, is a list of principal ids",
    });
  return mutationResponse(
    ctx,
    await ctx.app.addSessionParticipants(tenantOf(ctx), ctx.params.id!, principalId, body.memberIds, body.audience),
  );
}

async function removeParticipant(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx);
  const memberId = ctx.params.memberId?.trim() ?? "";
  if (!principalId || !memberId)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "principalId and memberId required" });
  return mutationResponse(ctx, await ctx.app.removeSessionParticipant(ctx.params.id!, principalId, memberId));
}

export const sessionParticipantRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...withActor<ApiCtx>("query.principalId", [
    { method: "GET", path: "/v1/sessions/:id/participants", browser: true, auth: "source", handle: listParticipants },
  ]),
  ...withActor<ApiCtx>("body.principalId", [
    { method: "POST", path: "/v1/sessions/:id/participants", browser: true, auth: "source", handle: addParticipants },
    {
      method: "DELETE",
      path: "/v1/sessions/:id/participants/:memberId",
      browser: true,
      auth: "source",
      handle: removeParticipant,
    },
  ]),
];
