import { maxHeaderSize } from "node:http";
import { CAPABILITY_HEADER, SANDBOX_MODEL_PREFIX } from "../../api/contract.ts";
import {
  AUTO_PILOT_REVIEW_AUD,
  BROWSER_MODEL_AUD,
  CAPABILITY_TTL_MS,
  CapabilityClaimsTooLarge,
  CONTROL_PLANE_AUD,
  EGRESS_PROXY_AUD,
  OAUTH_CONSENT_AUD,
  SANDBOX_CAPABILITY_TTL_MS,
  SANDBOX_MODEL_AUD,
  mintCapabilityToken,
  type CapabilityClaims,
} from "../../auth/capability-token.ts";
import type { AdminRole } from "../../admin/admin-grant-store.ts";
import type { MemoryPolicy } from "../../memory/policy.ts";
import type { resolveTurnContext } from "../../resolution/turn-context.ts";
import type { EgressPolicy, ScopeId, Session } from "../../types.ts";
import { ambientTenant } from "../../tenants/context.ts";
import type { SessionRoute } from "../../agent/agent.ts";
import { reportFailureAs, swallow } from "../../util/errors.ts";
import { trimTrailingSlashes } from "../../util/text.ts";
import type { SystemContextBlocks } from "./prompt-blocks.ts";
import { egressClaimAllowingControlPlane, type deliveryCandidatesFor } from "./turn-helpers.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";

type TurnContext = Awaited<ReturnType<typeof resolveTurnContext>>;

const REQUEST_HEAD_ALLOWANCE = 1024;

function withoutRoster<T extends Pick<CapabilityClaims, "members" | "keychainMembers">>({
  members: _members,
  keychainMembers: _keychainMembers,
  ...claims
}: T) {
  return claims;
}

export interface CapabilityTurn {
  deps: OrchestratorDeps;
  input: OrchestratorInput;
  actor: OrchestratorInput["actor"];
  conversation: OrchestratorInput["conversation"];
  session: Session;
  scopeId: ScopeId;
  audienceScopeId: ScopeId | undefined;
  resolution: Awaited<ReturnType<OrchestratorDeps["resolution"]["resolve"]>>;
  external: boolean;
  strictReadOnly: boolean;
  allInternal: boolean;
  internalAudience: boolean;
  personAuthorityTurn: boolean;
  actAsActor: boolean;
  useMemory: boolean;
  memoryPolicy: MemoryPolicy;
  memoryScopeId: TurnContext["memoryScopeId"];
  memoryAccess: TurnContext["memoryAccess"];
  baseRecallScopes: TurnContext["baseRecallScopes"];
  ownCredentialsAllowed: boolean;
  turnTimezone: string | undefined;
  delivery: ReturnType<typeof deliveryCandidatesFor>;
  defaultDestination: CapabilityClaims["destination"];
  origin: CapabilityClaims["origin"];
  sessionRoute: SessionRoute | undefined;
  sessionAuth: { account: NonNullable<CapabilityClaims["browserAccount"]> } | undefined;
  connectorEnv: Record<string, string>;
  turnContextBlocks: SystemContextBlocks;
  reviewGate: boolean;
}

export async function mintTurnCapabilities(turn: CapabilityTurn) {
  const {
    deps,
    input,
    actor,
    conversation,
    scopeId,
    audienceScopeId,
    resolution,
    external,
    strictReadOnly,
    internalAudience,
    personAuthorityTurn,
    actAsActor,
  } = turn;
  const sandboxTokenTtlMs = deps.sandboxCapabilityTtlMs ?? SANDBOX_CAPABILITY_TTL_MS;
  const sandboxTokenExpiry = sandboxTokenTtlMs === 0 ? 0 : Date.now() + sandboxTokenTtlMs;
  const attestation = {
    ...(external ? { externalSlack: true as const } : {}),
    actorId: actor.id,
    scopeId,
    ...(audienceScopeId ? { audienceScopeId } : {}),
    ...(input.scopeVersion ? { scopeVersion: input.scopeVersion } : {}),
    ...(conversation.publishMembers ? { members: conversation.publishMembers } : {}),
    ...(internalAudience ? { internalAudience: true } : {}),
    ...(personAuthorityTurn ? { personAuthority: true } : {}),
    ...(turn.session.ephemeral ? { ephemeral: true as const } : {}),
    ...(input.botActor ? { botActor: true } : {}),
    ...(actAsActor ? { actAsActor: true } : {}),
  };
  const tenant = ambientTenant();
  const { actorIsOrgAdmin, actorAdminRole, orgMemoryWritable, controlClaims, scopeAttestation } =
    await mintControlPlaneTokens(tenant, turn, attestation, sandboxTokenExpiry);
  const securityPolicy = resolution.securityPolicy;
  const egressSecret = deps.capabilitySecret ?? deps.signingSecret;
  const egressTokenForPolicy = async (egress: EgressPolicy): Promise<string | undefined> => {
    if (strictReadOnly || !egressSecret) return undefined;
    return mintCapabilityToken(
      {
        ...scopeAttestation,
        aud: EGRESS_PROXY_AUD,
        egress: egressClaimAllowingControlPlane(egress, deps.apiBaseUrl ?? "", securityPolicy.denyPrivateNetworks),
        exp: sandboxTokenExpiry,
      },
      egressSecret,
      deps.capabilityTokenCompression,
    );
  };
  return {
    actorIsOrgAdmin,
    actorAdminRole,
    orgMemoryWritable,
    tenant,
    controlClaims,
    sandboxTokenExpiry,
    scopeAttestation,
    egressTokenForPolicy,
  };
}

async function configureBrowserModel({
  deps,
  strictReadOnly,
  allInternal,
  sessionRoute,
  scopeId,
  connectorEnv,
}: CapabilityTurn) {
  if (strictReadOnly || !allInternal || !sessionRoute) return;
  const model = await deps
    .resolveSessionRuntime?.({ ...sessionRoute, scopeLabel: scopeId })
    .catch(reportFailureAs("browser model: session runtime", undefined, scopeId));
  if (!model?.modelId) return;
  connectorEnv.BROWSE_LAB_MODEL_PROVIDER = "managed";
  connectorEnv.BROWSE_LAB_MODEL = model.modelId;
  return model.modelId;
}

async function mintControlPlaneTokens(
  tenant: ReturnType<typeof ambientTenant>,
  turn: CapabilityTurn,
  attestation: Omit<CapabilityClaims, "exp">,
  sandboxTokenExpiry: number,
) {
  const {
    deps,
    input,
    actor,
    conversation,
    session,
    resolution,
    external,
    strictReadOnly,
    allInternal,
    internalAudience,
    personAuthorityTurn,
    useMemory,
    memoryPolicy,
    memoryScopeId,
    memoryAccess,
    baseRecallScopes,
    ownCredentialsAllowed,
    turnTimezone,
    delivery,
    defaultDestination,
    origin,
    sessionAuth,
    connectorEnv,
    turnContextBlocks,
  } = turn;
  const securityPolicy = resolution.securityPolicy;
  const browserModel = await configureBrowserModel(turn);
  let actorIsOrgAdmin = false;
  let actorAdminRole: AdminRole | undefined;
  let orgMemoryWrite: ScopeId | undefined;
  const orgMemoryWritable = useMemory && memoryPolicy.capture !== "off" && resolution.orgScopeId !== memoryScopeId;
  let controlClaims: CapabilityClaims | undefined;
  let scopeAttestation = attestation;
  const runBinding = {
    ...(input.runId ? { runId: input.runId } : {}),
    runAttempt: input.attempt,
    runLeaseToken: input.runLeaseToken,
    threadRef: conversation.threadRef,
  };
  if (!strictReadOnly && deps.signingSecret && deps.apiBaseUrl) {
    const destination = defaultDestination;
    connectorEnv.AGENT_API_URL = deps.apiBaseUrl;
    if (deps.admin && personAuthorityTurn) {
      try {
        const status = await deps.admin.adminStatusOf(tenant, actor);
        actorIsOrgAdmin = status.isAdmin;
        actorAdminRole = status.role;
      } catch (e) {
        swallow("orchestrator: admin status for turn", e);
      }
      if (actorIsOrgAdmin && orgMemoryWritable) orgMemoryWrite = resolution.orgScopeId;
    }
    const fullMemoryClaim = memoryAccess
      ? { ...memoryAccess, read: baseRecallScopes, ...(orgMemoryWrite ? { orgWrite: orgMemoryWrite } : {}) }
      : undefined;
    const memoryClaim = turn.session.ephemeral && memoryAccess ? { read: baseRecallScopes } : fullMemoryClaim;
    const turnSurface = input.surface === "web" ? "web" : (session.surface ?? input.surface);
    controlClaims = {
      ...scopeAttestation,
      aud: CONTROL_PLANE_AUD,
      ...(internalAudience && ownCredentialsAllowed ? { ownerConnections: true } : {}),
      exp: sandboxTokenExpiry,
      ...(turnTimezone ? { timezone: turnTimezone } : {}),
      ...(destination ? { destination } : {}),
      ...(delivery.candidates.length > 0 ? { destinations: delivery.candidates } : {}),
      ...(delivery.defaultKey ? { defaultDestinationKey: delivery.defaultKey } : {}),
      ...(!external && conversation.kind !== "dm"
        ? { keychainMembers: conversation.audience.filter((p) => p.type === "internal") }
        : {}),
      ...(memoryClaim ? { memory: memoryClaim } : {}),
      ...runBinding,
      sessionId: session.id,
      origin,
      ...(turnSurface ? { surface: turnSurface } : {}),
      ...(input.liveReplies ? { liveReplies: true } : {}),
    };
    const secret = deps.capabilitySecret ?? deps.signingSecret;
    const mintControl = (claims: CapabilityClaims) =>
      mintCapabilityToken(claims, secret, deps.capabilityTokenCompression);
    const rosterToken = await mintControl(controlClaims).catch((e: unknown) => {
      if (e instanceof CapabilityClaimsTooLarge) return e;
      throw e;
    });
    const fits =
      typeof rosterToken === "string" &&
      Buffer.byteLength(`${CAPABILITY_HEADER}: ${rosterToken}\r\n`) <= maxHeaderSize - REQUEST_HEAD_ALLOWANCE;
    if (fits) connectorEnv.AGENT_API_TOKEN = rosterToken;
    else {
      console.warn(
        `[capability] ${conversation.threadRef}: turn tokens carry no member list (${controlClaims.members?.length ?? 0} members, ${controlClaims.keychainMembers?.length ?? 0} keychain members): ${typeof rosterToken === "string" ? `a ${rosterToken.length}-byte token leaves too little of core's ${maxHeaderSize}-byte header limit` : rosterToken.message}`,
      );
      scopeAttestation = withoutRoster(attestation);
      controlClaims = withoutRoster(controlClaims);
      connectorEnv.AGENT_API_TOKEN = await mintControl(controlClaims);
    }
    if (browserModel) {
      connectorEnv.BROWSE_LAB_BASE_URL = `${trimTrailingSlashes(deps.apiBaseUrl)}/v1/browser-model`;
      connectorEnv.BROWSE_LAB_MODEL_TOKEN = await mintCapabilityToken(
        {
          ...scopeAttestation,
          aud: BROWSER_MODEL_AUD,
          browserModel,
          browserAccount: sessionAuth?.account ?? "company",
          sessionId: session.id,
          origin,
          exp: Date.now() + CAPABILITY_TTL_MS,
        },
        deps.capabilitySecret ?? deps.signingSecret,
        deps.capabilityTokenCompression,
      );
    }
    if (allInternal && securityPolicy.posture !== "strict" && (sessionAuth?.account ?? "company") === "company") {
      connectorEnv.MODEL_GATEWAY_URL = `${trimTrailingSlashes(deps.apiBaseUrl)}${SANDBOX_MODEL_PREFIX}`;
      connectorEnv.MODEL_GATEWAY_TOKEN = await mintCapabilityToken(
        { ...scopeAttestation, aud: SANDBOX_MODEL_AUD, exp: sandboxTokenExpiry },
        deps.capabilitySecret ?? deps.signingSecret,
        deps.capabilityTokenCompression,
      );
      turnContextBlocks["Model access"] =
        "## Model access\nSandbox code can call this company's models through core at `$MODEL_GATEWAY_URL` with `Authorization: Bearer $MODEL_GATEWAY_TOKEN`; `GET $MODEL_GATEWAY_URL/v1/models` lists them. The token expires with this turn; never send it anywhere but `$MODEL_GATEWAY_URL`.";
    }
    if (!turn.session.ephemeral)
      connectorEnv.AGENT_OAUTH_CONSENT_TOKEN = await mintCapabilityToken(
        {
          ...scopeAttestation,
          ...runBinding,
          aud: OAUTH_CONSENT_AUD,
          exp: sandboxTokenExpiry,
        },
        deps.capabilitySecret ?? deps.signingSecret,
        deps.capabilityTokenCompression,
      );
    if (turn.reviewGate)
      connectorEnv.AUTO_PILOT_REVIEW_TOKEN = await mintCapabilityToken(
        { ...scopeAttestation, aud: AUTO_PILOT_REVIEW_AUD, exp: sandboxTokenExpiry },
        deps.capabilitySecret ?? deps.signingSecret,
        deps.capabilityTokenCompression,
      );
  }
  return { actorIsOrgAdmin, actorAdminRole, orgMemoryWritable, controlClaims, scopeAttestation };
}
