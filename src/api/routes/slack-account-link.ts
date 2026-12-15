import type { DirectoryMember } from "../../directory/directory-store.ts";
import { canonicalPerson, samePerson } from "../../directory/person.ts";
import type { LinkRefusal } from "../../slack/account-link.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import type { ApiCtx, Route } from "./route.ts";
import { audit, orgScope } from "./shared.ts";

function refuse(ctx: ApiCtx, refusal: LinkRefusal): null {
  sendJson(ctx.res, refusal.status, { error: refusal.error, message: refusal.message });
  return null;
}

async function connectable(ctx: ApiCtx): Promise<{ member: DirectoryMember; web: string } | null> {
  const { deps, res, params } = ctx;
  const invalid = { status: 404, error: "invalid_link", message: "This link isn't valid." };
  if (!deps.slackAccountLinks || !ctx.signingKeys || !ctx.actor?.p) return refuse(ctx, invalid);
  if (ctx.actor.imp) {
    refuseImpersonated(res);
    return null;
  }
  const ticket = await deps.slackAccountLinks.read(params.ticket!, ctx.signingKeys);
  if (ticket === "invalid") return refuse(ctx, invalid);
  if (ticket === "other_workspace")
    return refuse(ctx, {
      status: 403,
      error: "other_workspace",
      message: "This link belongs to a different workspace.",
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
  const refusal = await deps.slackAccountLinks.refusal(member.principalId, web);
  return refusal ? refuse(ctx, refusal) : { member, web };
}

async function status(ctx: ApiCtx): Promise<void> {
  const link = await connectable(ctx);
  if (link) sendJson(ctx.res, 200, { state: "ready", slack: link.member.displayName });
}

async function ask(ctx: ApiCtx): Promise<void> {
  const link = await connectable(ctx);
  if (!link) return;
  const { member, web } = link;
  const posted = await ctx.deps.slackAccountLinks!.ask(member.principalId, web);
  if (posted)
    audit(ctx, {
      principalId: web,
      action: "principal_link.request",
      resource: `${member.principalId} -> ${web}`,
      scopeLabel: orgScope(),
    });
  sendJson(ctx.res, 200, { state: posted ? "asked" : "waiting", slack: member.displayName });
}

const TICKET = "/v1/slack/account-link/:ticket";

export const slackAccountLinkRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: TICKET, actor: "person", auth: "source", handle: status },
  { method: "POST", path: TICKET, actor: "person", auth: "source", handle: ask },
];
