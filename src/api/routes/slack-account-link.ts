import type { DirectoryMember } from "../../directory/directory-store.ts";
import { canonicalPerson, samePerson } from "../../directory/person.ts";
import type { AccountLinkTicket, LinkRefusal } from "../../slack/account-link.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";

function refuse(ctx: ApiCtx, refusal: LinkRefusal): null {
  sendJson(ctx.res, refusal.status, { error: refusal.error, message: refusal.message });
  return null;
}

interface Connectable {
  ticket: AccountLinkTicket;
  member: DirectoryMember;
  web: string;
}

async function connectable(ctx: ApiCtx): Promise<Connectable | null> {
  const { deps, res, params } = ctx;
  const invalid = { status: 404, error: "invalid_link", message: "This link isn't valid." };
  if (!deps.slackAccountLinks || !ctx.actor?.p) return refuse(ctx, invalid);
  if (ctx.actor.imp) {
    refuseImpersonated(res);
    return null;
  }
  const ticket = await deps.slackAccountLinks.read(params.ticket!);
  if (ticket === "invalid") return refuse(ctx, invalid);
  if (ticket === "other_workspace")
    return refuse(ctx, {
      status: 403,
      error: "other_workspace",
      message: "This link belongs to a different workspace.",
    });
  if (ticket === "expired")
    return refuse(ctx, {
      status: 410,
      error: "expired",
      message: "This link has expired. Send a message in Slack for a new one.",
    });
  const member = await deps.directory.get(ticket.member);
  if (!member || member.type !== "internal" || member.isBot)
    return refuse(ctx, {
      status: 409,
      error: "member_unavailable",
      message: "That Slack account is no longer a member of this workspace.",
    });
  const web = canonicalPerson(ctx.actor.p);
  if (samePerson(member.principalId, web)) {
    sendJson(res, 200, { state: "connected", slack: member.displayName });
    return null;
  }
  return { ticket, member, web };
}

async function status(ctx: ApiCtx): Promise<void> {
  const link = await connectable(ctx);
  if (!link) return;
  const refusal = await ctx.deps.slackAccountLinks!.refusal(link.member.principalId, link.web);
  if (refusal) refuse(ctx, refusal);
  else sendJson(ctx.res, 200, { state: "ready", slack: link.member.displayName });
}

async function connect(ctx: ApiCtx): Promise<void> {
  const link = await connectable(ctx);
  if (!link) return;
  const links = ctx.deps.slackAccountLinks!;
  const refusal =
    (await links.refusal(link.member.principalId, link.web)) ??
    (await links.connect({ ...link.ticket, member: link.member.principalId }, link.web));
  if (refusal) refuse(ctx, refusal);
  else sendJson(ctx.res, 200, { state: "connected", slack: link.member.displayName });
}

async function undo(ctx: ApiCtx): Promise<void> {
  const { deps, params } = ctx;
  if (!deps.slackAccountLinks || !ctx.actor?.p || ctx.actor.imp) {
    sendJson(ctx.res, 404, { error: "invalid_link", message: "This link isn't valid." });
    return;
  }
  const ticket = await deps.slackAccountLinks.read(params.ticket!);
  if (typeof ticket === "string") {
    sendJson(ctx.res, 404, { error: "invalid_link", message: "This link isn't valid." });
    return;
  }
  const member = await deps.directory.get(ticket.member);
  const undone = !!member && (await deps.slackAccountLinks.undo(member.principalId, canonicalPerson(ctx.actor.p)));
  sendJson(ctx.res, 200, { state: undone ? "disconnected" : "not_connected", slack: member?.displayName });
}

const TICKET = "/v1/slack/account-link/:ticket";

export const slackAccountLinkRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: TICKET, actor: "person", auth: "source", handle: status },
  { method: "POST", path: TICKET, actor: "person", auth: "source", handle: connect },
  { method: "POST", path: `${TICKET}/undo`, actor: "person", auth: "source", handle: undo },
];
