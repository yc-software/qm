import { parseScopeId, type ScopeId } from "../../../types.ts";
import { KeychainError } from "../../../credentials/keychain.ts";
import { foldPrincipalId } from "../../../directory/person.ts";
import type { DirectoryMember } from "../../../directory/directory-store.ts";
import { errMessage } from "../../../util/errors.ts";
import { sendJson } from "../../http.ts";
import { actionApproved } from "../../action-approval.ts";
import { audit, authorizeAdmin, isObj, orgScope } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { resolveAdminUser } from "./users.ts";

export async function listKeychainStatus(ctx: ApiCtx): Promise<void> {
  const { res, app, deps } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  audit(ctx, { principalId: actor.id, action: "keychain.read", resource: "keychain", scopeLabel: scope });

  if (!deps.keychain)
    return sendJson(res, 200, { scopeId: scope, people: [], credentials: [], grants: [], asks: [], enabled: false });

  const requested = ctx.url.searchParams.get("principal")?.trim();
  if (requested) {
    const { principalId } = await resolveAdminUser(deps, requested);
    const [credentials, grants] = await Promise.all([
      deps.keychain.listByOwner(principalId),
      deps.keychain.listGrants({ ownerId: principalId }),
    ]);
    return sendJson(res, 200, { scopeId: scope, credentials, grants, enabled: true });
  }

  if (ctx.url.searchParams.get("summary") === "1") {
    const [credentials, grants] = await Promise.all([deps.keychain.listAllMetadata(), deps.keychain.listGrants({})]);
    return sendJson(res, 200, {
      users: new Set(credentials.map((credential) => credential.ownerId)).size,
      standing: grants.filter(
        (grant) =>
          grant.mode === "standing" && grant.status === "active" && (!grant.expiresAt || grant.expiresAt > Date.now()),
      ).length,
    });
  }

  const [credentials, grants, asks, roster, adminGrants] = await Promise.all([
    deps.keychain.listAllMetadata(),
    deps.keychain.listGrants({}),
    deps.keychain.listAsks({}),
    deps.admin.users.list(),
    deps.admin.listGrants(tenantOf(ctx)),
  ]);
  const ids = [
    ...roster.map((u) => u.principalId),
    ...credentials.map((c) => c.ownerId),
    ...grants.map((g) => g.ownerId),
    ...grants.map((g) => g.usedBy).filter((id): id is string => !!id),
    ...asks.map((a) => a.ownerId),
    ...asks.map((a) => a.requesterId),
    ...adminGrants.map((g) => g.principalId),
  ];
  const members = await app.directoryMembers();
  const users = await deps.admin.users.resolve([...ids, ...members.map((m) => m.principalId)]);
  const keyOf = (id: string) => users.get(id)?.id ?? foldPrincipalId(id);
  const byKey = new Map<string, { userId: string | null; principalId: string }>();
  for (const id of ids) {
    const key = keyOf(id);
    if (!key || byKey.has(key)) continue;
    const user = users.get(id);
    byKey.set(key, { userId: user?.id ?? null, principalId: user?.principalId ?? foldPrincipalId(id) });
  }
  const nameOf = new Map<string, DirectoryMember>();
  for (const m of members) {
    const key = keyOf(m.principalId);
    if (!nameOf.has(key) || foldPrincipalId(m.principalId) === users.get(m.principalId)?.principalId)
      nameOf.set(key, m);
  }
  const now = Date.now();
  const ownedBy = <T extends { ownerId: string }>(items: T[]) => Map.groupBy(items, (item) => keyOf(item.ownerId));
  const credentialsBy = ownedBy(credentials);
  const grantsBy = ownedBy(
    grants.filter((g) => g.status === "active" && (g.expiresAt === undefined || g.expiresAt > now)),
  );
  const asksBy = ownedBy(asks.filter((a) => a.status === "pending"));
  const people = [...byKey]
    .map(([key, { userId, principalId }]) => {
      const member = nameOf.get(key);
      return {
        userId,
        principalId: member && foldPrincipalId(member.principalId) === principalId ? member.principalId : principalId,
        displayName: member?.displayName ?? null,
        credentialCount: credentialsBy.get(key)?.length ?? 0,
        activeGrantCount: grantsBy.get(key)?.length ?? 0,
        pendingAskCount: asksBy.get(key)?.length ?? 0,
      };
    })
    .sort((a, b) => Number(a.principalId > b.principalId) - Number(a.principalId < b.principalId));

  return sendJson(res, 200, { scopeId: scope, people, credentials, grants, asks, enabled: true });
}

export async function createAdminKeychainGrant(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, capability } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  if (!deps.keychain) return sendJson(res, 404, { error: "not_found", message: "keychain is not enabled" });
  if (!isObj(body) || typeof body.credentialId !== "string" || !body.credentialId.trim())
    return sendJson(res, 400, { error: "bad_request", message: "credentialId required" });
  const audience = typeof body.scope === "string" && body.scope.trim() ? body.scope.trim() : capability?.scopeId;
  if (!audience || !parseScopeId(audience as ScopeId).kind)
    return sendJson(res, 400, { error: "bad_request", message: "scope required (no conversation to default to)" });
  const reason = typeof body.purpose === "string" ? body.purpose.trim() : "";
  const credential = await deps.keychain.getCredential(body.credentialId);
  if (!credential) return sendJson(res, 404, { error: "not_found", message: "unknown credential" });
  const summary = `Grant ${credential.ownerId}'s ${credential.service} credential to ${audience}`;
  if (!(await actionApproved(ctx, { summary }))) return;
  try {
    const grant = await deps.keychain.createGrant({
      credentialId: credential.id,
      ownerId: credential.ownerId,
      audienceScopeId: audience as ScopeId,
      mode: "standing",
      purpose: `org admin ${actor.id}${reason ? `: ${reason}` : ""}`,
    });
    audit(ctx, {
      principalId: actor.id,
      action: "keychain.admin_grant",
      resource: credential.id,
      scopeLabel: audience,
    });
    return sendJson(res, 200, { grant });
  } catch (e) {
    const status = e instanceof KeychainError ? e.status : 400;
    return sendJson(res, status, { error: "grant_failed", message: errMessage(e) });
  }
}
