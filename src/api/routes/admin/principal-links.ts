import { PrincipalLinkError } from "../../../identity/principal-links.ts";
import { adminRoleRank } from "../../../admin/admin-grant-store.ts";
import { adminStatusFromGrants } from "../../../admin/admin-service.ts";
import { foldPrincipalId, samePerson } from "../../../directory/person.ts";
import { discordPrincipal } from "../../../surfaces/discord/settings.ts";
import { sendJson } from "../../http.ts";
import { audit, authorizeAdmin, isObj, orgScope } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";

const DIRECTORY_MEMBER_IS_CANONICAL =
  "that principal is a directory member; directory members stay canonical, so link the other identity to it instead";
const ADMIN_SIGN_IN_NEEDS_ADMIN_CANONICAL =
  "that sign-in holds an org admin grant; a link may not make another principal an admin, so grant the canonical principal first or revoke it";

async function directoryMember(deps: ApiCtx["deps"], id: string): Promise<boolean> {
  const trimmed = id.trim();
  return (await deps.directory.list()).some((m) => samePerson(m.principalId, trimmed) || m.slackId === trimmed);
}

export async function listPrincipalLinks(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  return sendJson(res, 200, { links: await deps.principalLinks.list() });
}

const DISCORD_LINKS_LIVE_IN_DISCORD_SETTINGS =
  "Discord accounts are linked in the Discord settings, which check the server and the member";

export async function createPrincipalLink(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  const b = isObj(body) ? body : {};
  if (typeof b.principalId === "string" && foldPrincipalId(b.principalId).startsWith(discordPrincipal("")))
    return sendJson(res, 400, { error: "link_failed", message: DISCORD_LINKS_LIVE_IN_DISCORD_SETTINGS });
  if (typeof b.principalId === "string" && (await directoryMember(deps, b.principalId)))
    return sendJson(res, 400, { error: "link_failed", message: DIRECTORY_MEMBER_IS_CANONICAL });
  if (typeof b.principalId === "string" && typeof b.canonicalId === "string" && deps.admin) {
    const grants = await deps.admin.listGrants(tenantOf(ctx));
    const rank = (id: string) => adminRoleRank(adminStatusFromGrants(grants, id).role);
    if (rank(b.principalId) > rank(b.canonicalId))
      return sendJson(res, 400, { error: "link_failed", message: ADMIN_SIGN_IN_NEEDS_ADMIN_CANONICAL });
  }
  try {
    const link = await deps.principalLinks.link({
      principalId: b.principalId,
      canonicalId: b.canonicalId,
      evidence: b.evidence,
      linkedBy: actor.id,
    });
    await deps.identity.refresh(true);
    audit(ctx, {
      principalId: actor.id,
      action: "principal_link.create",
      resource: `${link.principalId} -> ${link.canonicalId}`,
      scopeLabel: orgScope(deps),
    });
    return sendJson(res, 200, { ok: true, link });
  } catch (error) {
    if (error instanceof PrincipalLinkError)
      return sendJson(res, error.status, { error: "link_failed", message: error.message });
    throw error;
  }
}

export async function deletePrincipalLink(ctx: ApiCtx): Promise<void> {
  const { res, deps, params } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  const link = await deps.principalLinks.unlink(params.principalId!);
  if (!link) return sendJson(res, 404, { error: "not_found" });
  await deps.identity.refresh(true);
  audit(ctx, {
    principalId: actor.id,
    action: "principal_link.delete",
    resource: `${link.principalId} -> ${link.canonicalId}`,
    scopeLabel: orgScope(deps),
  });
  return sendJson(res, 200, { ok: true, link });
}
