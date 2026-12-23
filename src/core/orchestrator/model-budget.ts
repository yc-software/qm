import { isGrantRole } from "../../admin/admin-grant-store.ts";
import { adminStatusFromGrants, type AdminGrant } from "../../admin/admin-service.ts";
import { personKey, samePerson } from "../../directory/person.ts";
import { principalDestination } from "../../reach/reach.ts";
import type { Tenant } from "../../tenants/context.ts";
import { appAccount, viaApp, type Conversation, type Principal, type WornPersona } from "../../types.ts";
import { adminProvidersUrl, personalSettingsUrl } from "../../util/admin-links.ts";
import { swallow, swallowAs } from "../../util/errors.ts";
import { isModelProvider, MODEL_PROVIDER_NAMES } from "../../model/provider-endpoints.ts";
import { credentialProvider } from "../../model/pi-models.ts";
import type { OwnProviders } from "../../model/model-route.ts";
import type { Surface } from "../../surfaces/contract.ts";
import {
  isModelBudget,
  modelBudgetMessage,
  ProviderTurnError,
  type HostChat,
  type OwnKeyFailure,
  type ProviderErrorCode,
} from "../turn-error.ts";
import type { OrchestratorDeps } from "./types.ts";

const OWN_KEY_REASONS: Partial<Record<ProviderErrorCode, string>> = {
  account: "is out of quota or credits",
  auth: "was rejected as invalid or revoked",
  rate_limit: "is being rate limited",
};

type ReplySurface = Pick<Surface, "label" | "capabilities">;

const SHARED_ACCOUNT_FAILURES = new Set<ProviderErrorCode>(["auth", "account"]);

function ownKeyFailureMessage(
  failure: OwnKeyFailure,
  admin?: { providersUrl?: string; settingsUrl?: string; supportUrl?: string },
): string {
  const provider = isModelProvider(failure.provider) ? MODEL_PROVIDER_NAMES[failure.provider] : failure.provider;
  const reason = OWN_KEY_REASONS[failure.code] ?? "returned an error";
  const what = failure.sharedBy
    ? `The ${provider} account ${failure.sharedBy} shared with this workspace ${reason}.`
    : `This workspace's included model budget is used up, and its ${provider} API key ${reason}.`;
  if (!admin)
    return failure.sharedBy
      ? `${what} Ask ${failure.sharedBy} to reconnect it, or connect your own account.`
      : `${what} Pick another model, or check the ${provider} key.`;
  const [url, page] = failure.sharedBy ? [admin.settingsUrl, "AI access"] : [admin.providersUrl, "Onboarding"];
  const where = url ? `: ${url}` : ` in Settings → ${page}.`;
  const help = admin.supportUrl ? ` Questions: ${admin.supportUrl}` : "";
  const fix = failure.sharedBy ? "Reconnect or replace the account" : "Fix or replace the key";
  return `${what} ${provider} said: ${failure.message}\n${fix}${where}${help}`;
}

function budgetFailure(
  err: unknown,
  companyAccount: boolean,
  own: OwnProviders | undefined,
): { ownKeyFailure?: OwnKeyFailure } | undefined {
  if (isModelBudget(err)) {
    const failed = err.ownKeyFailure;
    return failed && own?.has(failed.provider) ? { ownKeyFailure: failed } : {};
  }
  if (!companyAccount || !(err instanceof ProviderTurnError) || !SHARED_ACCOUNT_FAILURES.has(err.code) || !err.provider)
    return undefined;
  if (!err.sharedBy) return undefined;
  const failure = { provider: credentialProvider(err.provider), code: err.code, message: err.message };
  return { ownKeyFailure: { ...failure, sharedBy: err.sharedBy } };
}

function hostChatOf(surface: ReplySurface | undefined, product: string | undefined): HostChat | undefined {
  if (!surface?.capabilities.hostSignIn) return undefined;
  return surface.capabilities.webSignIn ? { webSignIn: { product: product ?? "QM", account: surface.label } } : {};
}

export async function handleModelBudgetCap(
  deps: Pick<OrchestratorDeps, "admin" | "deliveries" | "chatWebUrl" | "userModelCredentials" | "ownModelProviders">,
  tenant: Tenant,
  conversation: Pick<Conversation, "kind">,
  actor: Principal,
  external: boolean,
  persona: WornPersona | undefined,
  cause: {
    err: unknown;
    companyAccount?: boolean | undefined;
    supportUrl?: string | undefined;
    surface?: ReplySurface | undefined;
    product?: string | undefined;
  },
): Promise<string | undefined> {
  const ownProviders = await deps
    .ownModelProviders?.()
    .catch(swallowAs("orchestrator: own model providers for model budget cap", undefined));
  const failure = budgetFailure(cause.err, cause.companyAccount === true, ownProviders);
  if (!failure) return undefined;
  const { ownKeyFailure } = failure;
  const hostChat = hostChatOf(cause.surface, cause.product);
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
  const adminFacts = {
    ...(providersUrl ? { providersUrl } : {}),
    ...(settingsUrl ? { settingsUrl } : {}),
    ...(cause.supportUrl ? { supportUrl: cause.supportUrl } : {}),
  };

  if (grants.length && (ownKeyFailure || !ownProviders?.size)) {
    const adminNotice = ownKeyFailure
      ? ownKeyFailureMessage(ownKeyFailure, adminFacts)
      : modelBudgetMessage({ isAdmin: true, providersUrl });
    const dayBucket = Math.floor(Date.now() / 86_400_000);
    const seen = new Set<string>();
    const targets: Array<{ id: string; key: string }> = [];
    const recipients = [
      ...grants.filter((grant) => isGrantRole(grant.role)).map((grant) => grant.principalId),
      ...(ownKeyFailure?.sharedBy ? [ownKeyFailure.sharedBy] : []),
    ];
    for (const id of recipients) {
      const key = personKey(id);
      if (seen.has(key)) continue;
      seen.add(key);
      if (isAdmin && !hostChat && samePerson(id, actor.id)) continue;
      targets.push({ id, key });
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

  if (internalMember && ownKeyFailure && (!hostChat || ownKeyFailure.sharedBy))
    return ownKeyFailureMessage(ownKeyFailure, isAdmin && (!hostChat || hostChat.webSignIn) ? adminFacts : undefined);
  return modelBudgetMessage({
    isAdmin,
    providersUrl: isAdmin ? providersUrl : undefined,
    settingsUrl: internalMember ? settingsUrl : undefined,
    personalModelAuth: internalMember && Boolean(deps.userModelCredentials),
    hostChat: hostChat,
  });
}
