import { isGrantRole } from "../../admin/admin-grant-store.ts";
import { adminStatusFromGrants, type AdminGrant } from "../../admin/admin-service.ts";
import { personKey, samePerson } from "../../directory/person.ts";
import { principalDestination } from "../../reach/reach.ts";
import type { Tenant } from "../../tenants/context.ts";
import { appAccount, viaApp, type Conversation, type Principal, type WornPersona } from "../../types.ts";
import { adminProvidersUrl, personalSettingsUrl } from "../../util/admin-links.ts";
import { swallow } from "../../util/errors.ts";
import { GENERIC_CHAT } from "../../surfaces/generic-chat/protocol.ts";
import { dailyBudgetReset, modelBudgetMessage, type ProviderTurnError } from "../turn-error.ts";
import type { OrchestratorDeps } from "./types.ts";

export async function handleModelBudgetCap(
  deps: Pick<OrchestratorDeps, "admin" | "deliveries" | "publicWebUrl" | "userModelCredentials">,
  tenant: Tenant,
  conversation: Pick<Conversation, "kind">,
  actor: Principal,
  external: boolean,
  persona: WornPersona | undefined,
  err?: ProviderTurnError,
  surface?: string,
): Promise<string> {
  const now = new Date();
  const resetsAt = err && dailyBudgetReset(err, now);
  const providersUrl = deps.publicWebUrl ? adminProvidersUrl(deps.publicWebUrl) : undefined;
  const settingsUrl = deps.publicWebUrl ? personalSettingsUrl(deps.publicWebUrl) : undefined;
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

  if (grants.length) {
    const adminNotice = modelBudgetMessage({ isAdmin: true, providersUrl, resetsAt, now });
    const dayBucket = Math.floor(now.getTime() / 86_400_000);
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
            idempotencyKey: `model-budget-cap:${key}:${dayBucket}`,
          })
          .catch((e) => swallow("orchestrator: notify admin of model budget cap", e)),
      ),
    );
  }

  return modelBudgetMessage({
    isAdmin,
    providersUrl: isAdmin ? providersUrl : undefined,
    settingsUrl: internalMember ? settingsUrl : undefined,
    personalModelAuth: internalMember && Boolean(deps.userModelCredentials),
    hostChat: surface === GENERIC_CHAT,
    resetsAt,
    now,
  });
}
