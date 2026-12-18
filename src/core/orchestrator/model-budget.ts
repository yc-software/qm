import { isGrantRole } from "../../admin/admin-grant-store.ts";
import { adminStatusFromGrants, type AdminGrant } from "../../admin/admin-service.ts";
import { personKey, samePerson } from "../../directory/person.ts";
import { principalDestination } from "../../reach/reach.ts";
import type { Tenant } from "../../tenants/context.ts";
import { appAccount, viaApp, type Conversation, type Principal, type WornPersona } from "../../types.ts";
import { adminProvidersUrl, personalSettingsUrl } from "../../util/admin-links.ts";
import { swallow, swallowAs } from "../../util/errors.ts";
import { modelBudgetMessage, type OwnKeyFailure } from "../turn-error.ts";
import type { OrchestratorDeps } from "./types.ts";

export async function handleModelBudgetCap(
  deps: Pick<OrchestratorDeps, "admin" | "deliveries" | "chatWebUrl" | "userModelCredentials" | "ownModelProviders">,
  tenant: Tenant,
  conversation: Pick<Conversation, "kind">,
  actor: Principal,
  external: boolean,
  persona: WornPersona | undefined,
  cause: { ownKeyFailure?: OwnKeyFailure | undefined; supportUrl?: string | undefined } = {},
): Promise<string> {
  const providersUrl = deps.chatWebUrl ? adminProvidersUrl(deps.chatWebUrl) : undefined;
  const settingsUrl = deps.chatWebUrl ? personalSettingsUrl(deps.chatWebUrl) : undefined;
  const internalMember = !external && actor.type === "internal";
  const inDm = conversation.kind === "dm";

  let grants: AdminGrant[] = [];
  if (deps.admin) {
    try {
      grants = await deps.admin.listGrants(tenant);
    } catch (e) {
      swallow("orchestrator: list admins for model budget cap", e);
    }
  }
  const isAdmin = internalMember && inDm && adminStatusFromGrants(grants, actor.id).isAdmin;
  const ownProviders = await deps
    .ownModelProviders?.()
    .catch(swallowAs("orchestrator: own model providers for model budget cap", undefined));
  const failed = cause.ownKeyFailure;
  const ownKeyFailure = failed && ownProviders?.has(failed.provider) ? failed : undefined;
  const facts = { ownKeyFailure, supportUrl: cause.supportUrl };

  if (grants.length && (ownKeyFailure || !ownProviders?.size)) {
    const adminNotice = modelBudgetMessage({ ...facts, isAdmin: true, providersUrl });
    const dayBucket = Math.floor(Date.now() / 86_400_000);
    const seen = new Set<string>();
    const targets: Array<{ id: string; key: string }> = [];
    for (const grant of grants) {
      if (!isGrantRole(grant.role)) continue;
      const key = personKey(grant.principalId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (isAdmin && samePerson(grant.principalId, actor.id)) continue;
      targets.push({ id: grant.principalId, key });
    }
    await Promise.all(
      targets.map(({ id, key }) =>
        deps.deliveries
          .enqueue({
            destination: viaApp(principalDestination(id, actor.id), appAccount(persona)),
            text: adminNotice,
            idempotencyKey: `model-budget-cap:${ownKeyFailure ? `${ownKeyFailure.provider}-key:` : ""}${key}:${dayBucket}`,
          })
          .catch((e) => swallow("orchestrator: notify admin of model budget cap", e)),
      ),
    );
  }

  return modelBudgetMessage({
    ...(internalMember ? facts : {}),
    isAdmin,
    providersUrl: isAdmin ? providersUrl : undefined,
    settingsUrl: internalMember ? settingsUrl : undefined,
    personalModelAuth: internalMember && Boolean(deps.userModelCredentials),
  });
}
