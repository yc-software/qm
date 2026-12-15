import type { DirectoryMember } from "../../directory/directory-store.ts";
import { canonicalPerson, samePerson } from "../../directory/person.ts";
import {
  SLACK_LINK_NEEDS_ADMIN,
  slackLinkRefusal,
  type AccountLinkTicket,
  type LinkRefusal,
} from "../../slack/account-link.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import { linkRaisesAdmin } from "./admin/principal-links.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import { audit, orgScope } from "./shared.ts";

interface OpenedLink {
  ticket: AccountLinkTicket;
  member: DirectoryMember;
  web: string;
}

function refuse(ctx: ApiCtx, refusal: LinkRefusal): null {
  sendJson(ctx.res, refusal.status, { error: refusal.error, message: refusal.message });
  return null;
}

async function open(ctx: ApiCtx): Promise<OpenedLink | null> {
  const { deps, res, params } = ctx;
  const web = ctx.actor?.p;
  const invalid = { status: 404, error: "invalid_link", message: "This link isn't valid." };
  if (!deps.slackAccountLinks || !ctx.signingKeys || !web) return refuse(ctx, invalid);
  if (ctx.actor?.imp) {
    refuseImpersonated(res);
    return null;
  }
  const ticket = await deps.slackAccountLinks.read(tenantOf(ctx), params.ticket!, ctx.signingKeys);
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
  return { ticket, member, web: canonicalPerson(web) };
}

async function connectable(ctx: ApiCtx): Promise<OpenedLink | null> {
  const link = await open(ctx);
  if (!link) return null;
  const { member, web } = link;
  if (samePerson(member.principalId, web)) {
    sendJson(ctx.res, 200, { state: "connected", slack: member.displayName });
    return null;
  }
  const refusal = await slackLinkRefusal(ctx.deps, member.principalId, web);
  if (refusal) return refuse(ctx, refusal);
  if (await linkRaisesAdmin(ctx, member.principalId, web))
    return refuse(ctx, { status: 409, error: "needs_admin", message: SLACK_LINK_NEEDS_ADMIN });
  return link;
}

function expired(ctx: ApiCtx, { ticket, member }: OpenedLink): boolean {
  if (ticket.exp > Date.now()) return false;
  sendJson(ctx.res, 410, { error: "expired", slack: member.displayName, message: "This link has expired." });
  return true;
}

async function status(ctx: ApiCtx): Promise<void> {
  const link = await connectable(ctx);
  if (!link || expired(ctx, link)) return;
  sendJson(ctx.res, 200, { state: "ready", slack: link.member.displayName });
}

async function ask(ctx: ApiCtx): Promise<void> {
  const link = await connectable(ctx);
  if (!link || expired(ctx, link)) return;
  const { ticket, member, web } = link;
  audit(ctx, {
    principalId: web,
    action: "principal_link.request",
    resource: `${member.principalId} -> ${web}`,
    scopeLabel: orgScope(),
  });
  await ctx.deps.slackAccountLinks!.ask(ticket, web);
  sendJson(ctx.res, 200, { state: "asked", slack: member.displayName });
}

async function renew(ctx: ApiCtx): Promise<void> {
  const link = await connectable(ctx);
  if (!link) return;
  await ctx.deps.slackAccountLinks!.renew(tenantOf(ctx), link.ticket);
  sendJson(ctx.res, 200, { state: "sent", slack: link.member.displayName });
}

const TICKET = "/v1/slack/account-link/:ticket";

export const slackAccountLinkRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: TICKET, actor: "person", auth: "source", handle: status },
  { method: "POST", path: TICKET, actor: "person", auth: "source", handle: ask },
  { method: "POST", path: `${TICKET}/renew`, actor: "person", auth: "source", handle: renew },
];
