import { isGrantRole } from "../../admin/admin-grant-store.ts";
import { adminStatusFromGrants, type AdminGrant } from "../../admin/admin-service.ts";
import { personKey, samePerson } from "../../directory/person.ts";
import { principalDestination } from "../../reach/reach.ts";
import type { Tenant } from "../../tenants/context.ts";
import { appAccount, viaApp, type Conversation, type Principal, type WornPersona } from "../../types.ts";
import { adminProvidersUrl, personalSettingsUrl } from "../../util/admin-links.ts";
import { swallow, swallowAs } from "../../util/errors.ts";
import { isModelProvider, MODEL_PROVIDER_NAMES } from "../../model/provider-endpoints.ts";
import { modelBudgetMessage, type OwnKeyFailure, type ProviderErrorCode } from "../turn-error.ts";
import type { OrchestratorDeps } from "./types.ts";

const OWN_KEY_REASONS: Partial<Record<ProviderErrorCode, string>> = {
  account: "is out of quota or credits",
  auth: "was rejected as invalid or revoked",
  rate_limit: "is being rate limited",
};

function ownKeyFailureMessage(failure: OwnKeyFailure, admin?: { providersUrl?: string; supportUrl?: string }): string {
  const provider = isModelProvider(failure.provider) ? MODEL_PROVIDER_NAMES[failure.provider] : failure.provider;
  const what = `This workspace's included model budget is used up, and its ${provider} API key ${OWN_KEY_REASONS[failure.code] ?? "returned an error"}.`;
  if (!admin) return `${what} Pick another model, or check the ${provider} key.`;
  const where = admin.providersUrl ? `: ${admin.providersUrl}` : " in Settings → Onboarding.";
  const help = admin.supportUrl ? ` Questions: ${admin.supportUrl}` : "";
  return `${what} ${provider} said: ${failure.message}\nFix or replace the key${where}${help}`;
}

export async function handleModelBudgetCap(
  deps: Pick<OrchestratorDeps, "admin" | "deliveries" | "chatWebUrl" | "userModelCredentials" | "ownModelProviders">,
  tenant: Tenant,
  conversation: Pick<Conversation, "kind">,
  actor: Principal,
  external: boolean,
  persona: WornPersona | undefined,
  cause: {
    ownKeyFailure?: OwnKeyFailure | undefined;
    supportUrl?: string | undefined;
    hostChat?: boolean | undefined;
  } = {},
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
  const adminFacts = {
    ...(providersUrl ? { providersUrl } : {}),
    ...(cause.supportUrl ? { supportUrl: cause.supportUrl } : {}),
  };

  if (grants.length && (ownKeyFailure || !ownProviders?.size)) {
    const adminNotice = ownKeyFailure
      ? ownKeyFailureMessage(ownKeyFailure, adminFacts)
      : modelBudgetMessage({ isAdmin: true, providersUrl });
    const dayBucket = Math.floor(Date.now() / 86_400_000);
    const seen = new Set<string>();
    const targets: Array<{ id: string; key: string }> = [];
    for (const grant of grants) {
      if (!isGrantRole(grant.role)) continue;
      const key = personKey(grant.principalId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (isAdmin && !cause.hostChat && samePerson(grant.principalId, actor.id)) continue;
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

  if (internalMember && ownKeyFailure && !cause.hostChat)
    return ownKeyFailureMessage(ownKeyFailure, isAdmin ? adminFacts : undefined);
  return modelBudgetMessage({
    isAdmin,
    providersUrl: isAdmin ? providersUrl : undefined,
    settingsUrl: internalMember ? settingsUrl : undefined,
    personalModelAuth: internalMember && Boolean(deps.userModelCredentials),
    hostChat: cause.hostChat,
  });
}
