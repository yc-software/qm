import type { AuditEvent } from "../../audit/audit-log.ts";
import { CREDENTIAL_BROKER_AUD, mintCapabilityToken, type CapabilityClaims } from "../../auth/capability-token.ts";
import { CONNECTOR_HOSTS } from "../../connectors/oauth.ts";
import { envKey } from "../../credentials/connector-token.ts";
import {
  connectorHandle,
  connectorLine,
  credentialHandle,
  credentialLineText,
  isBackendCredential,
  type KeychainManifestInput,
  type CredentialFile,
  type Keychain,
  type MaterializedCred,
  type PublicServiceCredential,
} from "../../credentials/keychain.ts";
import { carriesGitHubToken, isGitHubCredential, personalGitRemote } from "../../credentials/personal-git.ts";
import { parseRef } from "../../acl/resource-ref.ts";
import { samePerson } from "../../directory/person.ts";
import { entitledOrgWide, entitledScopes } from "../../resolution/context-filter.ts";
import { isOpenScopeMember } from "../../resolution/sharing-access.ts";
import type { IsCurrentSharedScopeMember } from "../../resolution/scope-membership.ts";
import type { CommandCredential } from "../../tools/primitives.ts";
import { personalScope, type ScopeId } from "../../types.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";
import type { Tenant } from "../../tenants/context.ts";

export interface CredentialCatalogTurn {
  tenant: Tenant;
  deps: OrchestratorDeps;
  input: OrchestratorInput;
  actor: OrchestratorInput["actor"];
  conversation: OrchestratorInput["conversation"];
  external: boolean;
  strictReadOnly: boolean;
  internalAudience: boolean;
  ownerAuthorityTurn: boolean;
  scopeId: ScopeId;
  environmentId: string;
  resolution: Awaited<ReturnType<OrchestratorDeps["resolution"]["resolve"]>>;
  isCurrentSharedScopeMember: IsCurrentSharedScopeMember;
  audit: (event: Omit<AuditEvent, "at" | "principalId" | "scopeLabel">) => void;
  scopeKeychainGrants: () => Promise<
    Array<Awaited<ReturnType<Keychain["grantsForScope"]>>[number] & { grantScope: ScopeId }>
  >;
  serviceAllowed: (slug: string) => boolean;
  aclGrantedServiceCredSlugs: () => Promise<ServiceCredGrants>;
  grantedServiceCredSlugs: (records: readonly PublicServiceCredential[]) => Promise<ServiceCredGrants>;
  orgWideAudience: boolean;
  reviewGate: boolean;
  confirmedExternalAudience?: () => Promise<boolean>;
}

type ServiceCredGrants = Map<string, ScopeId | undefined>;

const githubTokenRefusal = (handle: string) =>
  `auto-pilot keeps raw GitHub tokens off this computer, and ${handle} holds one. Use your own github token or gh login instead: core adds it to each request through the git proxy and the credential broker (the auto-pilot skill's approve.md).`;

export function withoutGitHubTokens(credential: CommandCredential): CommandCredential {
  const { resolve } = credential;
  if (credential.github) {
    const { env: _env, ...rest } = credential;
    return {
      ...rest,
      resolve: async () => {
        throw new Error(githubTokenRefusal(credential.handle));
      },
    };
  }
  if (!resolve) return credential;
  return {
    ...credential,
    resolve: async () => {
      const resolved = await resolve();
      const raw = [
        ...resolved.env.filter((entry) => entry.key !== "AGENT_CREDENTIAL_TOKEN").map((entry) => entry.value),
        ...(resolved.files?.files ?? []).map((file) => Buffer.from(file.contentBase64, "base64").toString("utf8")),
      ];
      if (raw.some(carriesGitHubToken)) throw new Error(githubTokenRefusal(credential.handle));
      return resolved;
    },
  };
}
export type CredentialCatalog = Awaited<ReturnType<typeof createCredentialCatalog>>;
export type AddCredential = CredentialCatalog["addCredentialToCatalog"];

export async function createCredentialCatalog(turn: CredentialCatalogTurn) {
  const {
    deps,
    input,
    actor,
    conversation,
    external,
    internalAudience,
    ownerAuthorityTurn,
    scopeId,
    environmentId,
    resolution,
    isCurrentSharedScopeMember,
    audit,
    serviceAllowed,
    aclGrantedServiceCredSlugs,
    orgWideAudience,
    confirmedExternalAudience,
  } = turn;
  const brokeredTools = external ? [] : (deps.brokeredTools ?? []);
  const actorKeychain = input.botActor !== true;
  const openOwnerKeychain =
    actorKeychain &&
    ownerAuthorityTurn &&
    internalAudience &&
    !external &&
    conversation.kind !== "dm" &&
    (await isOpenScopeMember({ actorId: actor.id, scope: scopeId, config: deps.config, isCurrentSharedScopeMember }));
  const ownCredentialsAllowed = (actorKeychain && scopeId === personalScope(actor.id)) || openOwnerKeychain;
  const sharedScope =
    !external &&
    (scopeId !== personalScope(actor.id) ||
      environmentId !== scopeId ||
      ((await deps.environments?.attachmentsFor(environmentId)) ?? []).some(
        (attachment) => attachment.scopeId !== scopeId,
      ));
  const connectorEnv: Record<string, string> = {};
  const commandCredentials: CommandCredential[] = [];
  const credentialDescriptions: NonNullable<KeychainManifestInput["execution"]> = [];
  const credentialIdentities = new Map<string, string>();

  const authorizeOwnerCredentials = async (): Promise<void> => {
    if ((await confirmedExternalAudience?.()) === true) {
      throw new Error("Open speaker keychain access is no longer authorized");
    }
    if (!openOwnerKeychain) return;
    if (
      !(await isCurrentSharedScopeMember(actor.id, scopeId)) ||
      (await deps.config.resolveSharingPostureDurable(personalScope(actor.id), scopeId)) !== "open"
    ) {
      throw new Error("Open speaker keychain access is no longer authorized");
    }
    audit({
      action: "keychain.open_speaker_use",
      resource: "scratch execution",
    });
  };
  const resolvedCredential = (materialized: MaterializedCred, writeback: boolean) => {
    if (materialized.kind === "env") return { env: materialized.env };
    return {
      env: [],
      files: {
        files: materialized.files,
        save: (files: CredentialFile[]) => deps.keychain!.updateFiles({ ...materialized, writeback }, files),
        source: {
          credentialId: materialized.credentialId,
          ownerId: materialized.ownerId,
          service: materialized.service,
          ...(materialized.grantId ? { grantId: materialized.grantId } : {}),
          writeback,
        },
      },
    };
  };
  const placeCredential = (credential: CommandCredential): CommandCredential => ({
    ...(turn.reviewGate ? withoutGitHubTokens(credential) : credential),
    scratchOnly: credential.scratchOnly ?? sharedScope,
  });
  const addCredentialToCatalog = (
    credential: CommandCredential,
    description: string,
    identity = credential.handle,
    ownerId = actor.id,
    credentialId?: string,
  ): void => {
    const existing = credentialIdentities.get(credential.handle);
    if (existing !== undefined) {
      if (existing !== identity) throw new Error(`credential handle collision: ${credential.handle}`);
      return;
    }
    credentialIdentities.set(credential.handle, identity);
    commandCredentials.push(placeCredential(credential));
    credentialDescriptions.push({ handle: credential.handle, ownerId, description, credentialId });
  };
  const authorizeServiceCredential = async (slug: string): Promise<void> => {
    if (!serviceAllowed(slug)) throw new Error("Service is not approved for external Slack.");
    if (!external && (await confirmedExternalAudience?.()) === true) {
      throw new Error(`Service credential is no longer available: ${slug}`);
    }
    if ((await aclGrantedServiceCredSlugs()).has(slug)) return;
    const supplied =
      orgWideAudience &&
      ((await deps.serviceCreds?.listServiceCredentials(resolution.orgScopeId)) ?? []).some(
        (record) => record.slug === slug && record.source === "deployment",
      );
    if (!supplied) {
      throw new Error(`Service credential is no longer authorized: ${slug}`);
    }
  };
  return {
    ...turn,
    brokeredTools,
    openOwnerKeychain,
    ownCredentialsAllowed,
    connectorEnv,
    commandCredentials,
    credentialDescriptions,
    authorizeOwnerCredentials,
    resolvedCredential,
    placeCredential,
    addCredentialToCatalog,
    authorizeServiceCredential,
    confirmedExternalAudience,
  };
}

export async function registerKeychainCredentials(
  catalog: CredentialCatalog,
  addCredential: AddCredential,
  brokerToken?: () => Promise<string>,
): Promise<void> {
  const {
    deps,
    actor,
    external,
    strictReadOnly,
    scopeId,
    scopeKeychainGrants,
    ownCredentialsAllowed,
    authorizeOwnerCredentials,
    resolvedCredential,
    confirmedExternalAudience,
  } = catalog;
  if (external || strictReadOnly || !deps.keychain) return;
  const keychain = deps.keychain;
  const own = ownCredentialsAllowed ? await keychain.listByOwner(actor.id) : [];
  const ownIds = new Set(own.map((credential) => credential.id));
  for (const { grant, credential, grantScope } of await scopeKeychainGrants()) {
    if (credential.kind === "broker" || isBackendCredential(credential)) continue;
    if (grantScope === scopeId && ownIds.has(credential.id)) continue;
    addCredential(
      {
        handle: credentialHandle(credential),
        grantScope,
        github: isGitHubCredential(credential),
        ...(credential.kind === "file" ? { scratchOnly: true } : {}),
        resolve: async () => {
          if ((await confirmedExternalAudience?.()) === true) {
            throw new Error(`Credential is no longer available in this conversation: ${credential.service}`);
          }
          const prepared = await keychain.prepareMaterialize(grant.id, grantScope, actor.id);
          return {
            ...resolvedCredential(prepared.materialized, samePerson(credential.ownerId, actor.id)),
            commit: prepared.commit,
            singleUse: prepared.singleUse,
          };
        },
      },
      credential.service,
      credential.id,
      credential.ownerId,
      credential.id,
    );
  }
  for (const credential of own) {
    if (credential.kind === "broker" || isBackendCredential(credential)) continue;
    const gitBroker = personalGitRemote(credential) ? brokerToken : undefined;
    addCredential(
      {
        handle: credentialHandle(credential),
        github: !gitBroker && isGitHubCredential(credential),
        ...(credential.kind === "file" && !(gitBroker && catalog.reviewGate) ? { scratchOnly: true } : {}),
        resolve: async () => {
          await authorizeOwnerCredentials();
          const resolved = resolvedCredential(
            await keychain.materializeOwnById(actor.id, credential.id, personalScope(actor.id)),
            true,
          );
          if (!gitBroker) return resolved;
          const broker = { key: "AGENT_CREDENTIAL_TOKEN", value: await gitBroker() };
          return catalog.reviewGate ? { env: [broker] } : { ...resolved, env: [...resolved.env, broker] };
        },
      },
      credential.service,
      credential.id,
      credential.ownerId,
      credential.id,
    );
  }
}

export async function registerConnectorCredentials(
  catalog: CredentialCatalog,
  addCredential: AddCredential,
): Promise<void> {
  const { deps, actor, external, strictReadOnly, ownCredentialsAllowed, authorizeOwnerCredentials } = catalog;
  if (!external && !strictReadOnly && deps.connectorTokens && ownCredentialsAllowed) {
    const tokens = deps.connectorTokens;
    const inventory = tokens.listConnectorsByOwners
      ? ((await tokens.listConnectorsByOwners([actor.id])).get(actor.id) ?? [])
      : undefined;
    for (const host of CONNECTOR_HOSTS) {
      for (const accountType of ["personal", undefined, "company"]) {
        const status = inventory
          ? inventory.find(
              (credential) =>
                credential.host === host && (credential.accountType ?? "default") === (accountType ?? "default"),
            )
          : await tokens.connectorTokenStatus(host, actor.id, accountType);
        const healthy = status?.connected && !status.needsReconnect;
        const operatorFallback =
          accountType === undefined &&
          tokens.operatorFallbackHosts?.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
        if (!healthy && !operatorFallback) continue;
        addCredential(
          {
            handle: connectorHandle(host, accountType),
            github: isGitHubCredential({ host }),
            resolve: async () => {
              await authorizeOwnerCredentials();
              const token = await tokens.connectorAccessToken(host, actor.id, accountType);
              if (!token) throw new Error(`Connector is no longer available: ${host}`);
              return { env: [{ key: envKey(host), value: token }] };
            },
          },
          !healthy && operatorFallback
            ? `${host}, configured operator fallback${status?.refreshError ? ` (own connection's refresh failed: ${status.refreshError})` : ""}; availability checked on use; env \`${envKey(host)}\``
            : credentialLineText(connectorLine(host, accountType)),
          healthy && status && "credentialId" in status ? status.credentialId : undefined,
          actor.id,
          healthy && status && "credentialId" in status ? status.credentialId : undefined,
        );
      }
    }
  }
}

export async function registerServiceCredentials(
  catalog: CredentialCatalog,
  capability: { scopeAttestation: Omit<CapabilityClaims, "exp">; sandboxTokenExpiry: number },
  addCredential: AddCredential,
  requestedHandles: readonly string[],
  current?: { records: PublicServiceCredential[]; granted: ServiceCredGrants },
): Promise<(() => Promise<string>) | undefined> {
  const {
    deps,
    input,
    actor,
    conversation,
    external,
    strictReadOnly,
    internalAudience,
    resolution,
    serviceAllowed,
    grantedServiceCredSlugs,
    authorizeServiceCredential,
    ownCredentialsAllowed,
    authorizeOwnerCredentials,
    reviewGate,
  } = catalog;
  const { scopeAttestation, sandboxTokenExpiry } = capability;
  if (strictReadOnly || !deps.serviceCreds) return undefined;
  const records =
    current?.records ??
    (await deps.serviceCreds.listServiceCredentials(resolution.orgScopeId)).filter((record) =>
      serviceAllowed(record.slug),
    );
  const granted = current?.granted ?? (await grantedServiceCredSlugs(records));
  const available = records.filter(
    (record) => !isBackendCredential(record) && record.enabled && record.hasSecret && granted.has(record.slug),
  );
  const brokerSlugs = available
    .filter((record) => record.delivery !== "env" && requestedHandles.includes(record.slug))
    .map((record) => record.slug)
    .sort();
  const personalGitHandles = async (): Promise<string[]> => {
    if (external || !ownCredentialsAllowed || !deps.keychain || !requestedHandles.some((h) => h.includes(":")))
      return [];
    return (await deps.keychain.listByOwner(actor.id))
      .filter((credential) => personalGitRemote(credential) && requestedHandles.includes(credentialHandle(credential)))
      .map(credentialHandle);
  };
  let brokerToken: Promise<string> | undefined;
  const resolveBrokerToken = (): Promise<string> =>
    (brokerToken ??= (async () => {
      const current = await deps.serviceCreds!.listServiceCredentials(resolution.orgScopeId);
      for (const slug of brokerSlugs) {
        await authorizeServiceCredential(slug);
        const record = current.find((candidate) => candidate.slug === slug);
        if (!record?.enabled || !record.hasSecret || record.delivery === "env") {
          throw new Error(`Service credential is no longer available: ${slug}`);
        }
      }
      const personalGit = await personalGitHandles();
      if (personalGit.length) await authorizeOwnerCredentials();
      return mintCapabilityToken(
        {
          ...scopeAttestation,
          aud: CREDENTIAL_BROKER_AUD,
          ...(reviewGate ? { autoPilot: true as const } : {}),
          ...(external
            ? {
                runId: input.runId,
                runAttempt: input.attempt,
                runLeaseToken: input.runLeaseToken,
                threadRef: conversation.threadRef,
              }
            : {}),
          credentials: [...brokerSlugs, ...personalGit].sort(),
          exp: sandboxTokenExpiry,
        },
        (deps.capabilitySecret ?? deps.signingSecret)!,
        deps.capabilityTokenCompression,
      );
    })());
  for (const credential of available) {
    const grantScope = granted.get(credential.slug);
    const lent = grantScope ? { grantScope } : {};
    if (credential.delivery === "env") {
      if ((!internalAudience && !external) || !credential.envKey) continue;
      addCredential(
        {
          handle: credential.slug,
          ...lent,
          github: isGitHubCredential({ service: credential.slug, host: credential.host }),
          resolve: async () => {
            await authorizeServiceCredential(credential.slug);
            const current = await deps.serviceCreds!.getServiceCredentialSecret(resolution.orgScopeId, credential.slug);
            if (
              !current?.enabled ||
              isBackendCredential(current) ||
              !current.secret ||
              current.delivery !== "env" ||
              current.envKey !== credential.envKey
            ) {
              throw new Error(`Service credential is no longer available: ${credential.slug}`);
            }
            return { env: [{ key: credential.envKey!, value: current.secret }] };
          },
        },
        `${credential.name}; env \`${credential.envKey}\``,
        undefined,
        "Organization",
      );
    } else if (deps.signingSecret && deps.apiBaseUrl) {
      addCredential(
        {
          handle: credential.slug,
          ...lent,
          scratchOnly: false,
          resolve: async () => ({ env: [{ key: "AGENT_CREDENTIAL_TOKEN", value: await resolveBrokerToken() }] }),
        },
        `${credential.name}; proxy ${credential.host}`,
        undefined,
        "Organization",
      );
    }
  }
  return deps.signingSecret && deps.apiBaseUrl ? resolveBrokerToken : undefined;
}

export function registerBrokeredTools(catalog: CredentialCatalog): void {
  const {
    tenant,
    deps,
    actor,
    scopeId,
    strictReadOnly,
    brokeredTools,
    addCredentialToCatalog,
    confirmedExternalAudience,
  } = catalog;
  if (!strictReadOnly && actor.type === "internal") {
    for (const tool of brokeredTools) {
      const broker = deps.layerBrokerFor?.(tool);
      if (!broker) continue;
      addCredentialToCatalog(
        {
          handle: `broker_${tool.service}`,
          resolve: async () => {
            if ((await confirmedExternalAudience?.()) === true) {
              throw new Error(`Role-brokered credential is no longer available in this conversation: ${tool.service}`);
            }
            let aws;
            try {
              aws = await broker.credsForActor(actor.id);
            } catch {
              deps.credentialUsage?.record(tenant, {
                slug: tool.service,
                host: "sts.amazonaws.com",
                status: "unavailable",
                scopeLabel: scopeId,
                principalId: actor.id,
              });
              throw new Error(`Could not vend credentials for ${tool.service}`);
            }
            deps.credentialUsage?.record(tenant, {
              slug: tool.service,
              host: "sts.amazonaws.com",
              status: "vended",
              scopeLabel: scopeId,
              principalId: actor.id,
            });
            return {
              env: Object.entries({
                AWS_ACCESS_KEY_ID: aws.accessKeyId,
                AWS_SECRET_ACCESS_KEY: aws.secretAccessKey,
                AWS_SESSION_TOKEN: aws.sessionToken,
                AWS_REGION: aws.region,
                AWS_DEFAULT_REGION: aws.region,
              }).map(([key, value]) => ({
                key,
                value,
                secret: key !== "AWS_REGION" && key !== "AWS_DEFAULT_REGION",
              })),
            };
          },
        },
        `${tool.service}, role broker for the current sender`,
        undefined,
        "Organization",
      );
    }
  }
}

export async function loadServiceCredentialGrants(turn: {
  tenant: Tenant;
  deps: OrchestratorDeps;
  conversation: OrchestratorInput["conversation"];
  scopeId: ScopeId;
  resolution: CredentialCatalogTurn["resolution"];
  strictReadOnly: boolean;
  serviceAllowed: (slug: string) => boolean;
}) {
  const { tenant, deps, conversation, scopeId, resolution, strictReadOnly, serviceAllowed } = turn;
  const orgServiceCreds =
    !strictReadOnly && deps.serviceCreds ? await deps.serviceCreds.listServiceCredentials(resolution.orgScopeId) : [];
  const entitled: ReturnType<typeof entitledScopes> = (...member) => [
    ...entitledScopes(false)(...member),
    ...(resolution.personaScopeId ? [resolution.personaScopeId] : []),
  ];
  const aclGrantedServiceCredSlugs = async (): Promise<ServiceCredGrants> => {
    const granted: ServiceCredGrants = new Map();
    for (const g of await deps.acl.grantsOfKind(
      tenant,
      "service-cred",
      conversation.audience,
      scopeId,
      resolution.orgScopeId,
      entitled,
    )) {
      const slug = parseRef(g.ref).id;
      const worn = g.granteeScopeId === resolution.personaScopeId ? g.granteeScopeId : undefined;
      granted.set(slug, granted.get(slug) ?? worn);
    }
    return granted;
  };
  const orgWideAudience = entitledOrgWide(conversation.audience, scopeId, resolution.orgScopeId);
  const grantedServiceCredSlugs = async (records: readonly PublicServiceCredential[]): Promise<ServiceCredGrants> => {
    const granted = await aclGrantedServiceCredSlugs();
    if (orgWideAudience)
      for (const record of records)
        if (record.source === "deployment") granted.set(record.slug, granted.get(record.slug));
    return granted;
  };
  const serviceCredRecords: PublicServiceCredential[] = orgServiceCreds.filter((record) => serviceAllowed(record.slug));
  let grantedCredSlugs: ServiceCredGrants = new Map();
  if (serviceCredRecords.length > 0) grantedCredSlugs = await grantedServiceCredSlugs(serviceCredRecords);
  const appConnections = serviceCredRecords.some(
    (cred) => isBackendCredential(cred) && cred.enabled && cred.hasSecret && grantedCredSlugs.has(cred.slug),
  );
  return {
    aclGrantedServiceCredSlugs,
    orgWideAudience,
    grantedServiceCredSlugs,
    serviceCredRecords,
    grantedCredSlugs,
    appConnections,
  };
}
