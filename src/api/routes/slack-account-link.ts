import type { DirectoryMember } from "../../directory/directory-store.ts";
import { canonicalPerson, personIds, samePerson } from "../../directory/person.ts";
import { PrincipalLinkError } from "../../identity/principal-links.ts";
import { hasTrustedSignIn, type AccountLinkTicket } from "../../slack/account-link.ts";
import { reportFailure, swallow } from "../../util/errors.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import { linkRaisesAdmin } from "./admin/principal-links.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import { activePrincipal, audit, orgScope } from "./shared.ts";

export const LINK_NEEDS_ADMIN =
  "These accounts need an administrator's help to connect. Your existing data has not been moved.";
const ALREADY_LINKED = {
  status: 409,
  error: "already_linked",
  message: "This Slack identity is connected to another QM account. Ask your administrator for help.",
};

interface Refusal {
  status: number;
  error: string;
  message: string;
}

interface OpenedLink {
  ticket: AccountLinkTicket;
  member: DirectoryMember;
  web: string;
}

function refuse(ctx: ApiCtx, refusal: Refusal): null {
  sendJson(ctx.res, refusal.status, { error: refusal.error, message: refusal.message });
  return null;
}

export async function linkSlackMember(
  ctx: ApiCtx,
  { member, web, evidence }: { member: DirectoryMember; web: string; evidence: string },
): Promise<Refusal | undefined> {
  if (canonicalPerson(member.principalId) !== member.principalId) return ALREADY_LINKED;
  await ctx.deps.principalLinks.link({ principalId: member.principalId, canonicalId: web, evidence, linkedBy: web });
  await ctx.deps.identity.refresh(true);
  audit(ctx, {
    principalId: web,
    action: "principal_link.create",
    resource: `${member.principalId} -> ${web}`,
    scopeLabel: orgScope(),
  });
  return undefined;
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

async function blocker(ctx: ApiCtx, { member, web }: OpenedLink): Promise<Refusal | undefined> {
  const { deps } = ctx;
  if (!hasTrustedSignIn(web))
    return {
      status: 403,
      error: "sign_in_required",
      message: "Sign in with your company account, then open the link again.",
    };
  await deps.identity.refresh(true);
  if (!(await activePrincipal(deps, member.principalId)) || !(await activePrincipal(deps, web)))
    return {
      status: 403,
      error: "inactive_account",
      message: "An account is inactive. Ask your administrator for help.",
    };
  if (canonicalPerson(member.principalId) !== member.principalId) return ALREADY_LINKED;
  const mine = [...(await deps.directory.getMany(personIds(web))).values()][0];
  if (mine)
    return {
      status: 409,
      error: "already_connected",
      message: `Your account is already connected to the Slack account ${mine.displayName}.`,
    };
  if (await linkRaisesAdmin(ctx, member.principalId, web))
    return { status: 409, error: "needs_admin", message: LINK_NEEDS_ADMIN };
  return undefined;
}

async function connectable(ctx: ApiCtx): Promise<OpenedLink | null> {
  const link = await open(ctx);
  if (!link) return null;
  if (samePerson(link.member.principalId, link.web)) {
    sendJson(ctx.res, 200, { state: "connected", slack: link.member.displayName });
    return null;
  }
  const refusal = await blocker(ctx, link);
  return refusal ? refuse(ctx, refusal) : link;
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

async function connect(ctx: ApiCtx): Promise<void> {
  const { deps, res } = ctx;
  const link = await connectable(ctx);
  if (!link || expired(ctx, link)) return;
  const { ticket, member, web } = link;
  if (!(await deps.replayDedupe.claim(`slack-account-connect:${ticket.jti}`, ticket.exp)))
    return sendJson(res, 410, { error: "expired", slack: member.displayName, message: "This link was already used." });
  try {
    const refusal = await linkSlackMember(ctx, {
      member,
      web,
      evidence: `Slack member ${member.slackId ?? member.principalId} opened the one-time link sent to their Slack DM while signed in as ${web}`,
    });
    if (refusal) return void refuse(ctx, refusal);
  } catch (error) {
    if (!(error instanceof PrincipalLinkError)) throw error;
    swallow("slack account link: refused", error);
    return sendJson(res, 409, { error: "needs_admin", message: LINK_NEEDS_ADMIN });
  }
  await deps.slackAccountLinks!.connected(ticket).catch((error) => reportFailure("slack account link: confirm", error));
  sendJson(res, 200, { state: "connected", slack: member.displayName });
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
  { method: "POST", path: TICKET, actor: "person", auth: "source", handle: connect },
  { method: "POST", path: `${TICKET}/renew`, actor: "person", auth: "source", handle: renew },
];
