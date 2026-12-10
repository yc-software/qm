import { promisify } from "node:util";
import { deflateRaw, inflateRaw } from "node:zlib";
import { orgId as configOrgId } from "../config.ts";
import { boundTenant, isTenantId } from "../tenants/context.ts";
import type { CandidateDestination, Destination, EgressPolicy, Principal, ScopeId } from "../types.ts";
import { isSharedScope, isSystemActor, parseScopeId } from "../types.ts";
import type { SessionOrigin } from "../sessions/session-store.ts";
import type { UserStore } from "../identity/user-store.ts";
import { mintSignedPayload, verifySignedPayload } from "./signed-token.ts";

export const CAPABILITY_TTL_MS = 60 * 60_000;
export const APP_CREDENTIAL_TTL_MS = 10 * 365 * 24 * 60 * 60_000;
const DEFAULT_SANDBOX_CAPABILITY_TTL_HOURS = 48;

export function parseSandboxCapabilityTtlMs(value: string | undefined): number {
  const raw = value?.trim().toLowerCase();
  if (!raw) return DEFAULT_SANDBOX_CAPABILITY_TTL_HOURS * 3_600_000;
  if (raw === "none" || raw === "0") return 0;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isSafeInteger(hours * 3_600_000))
    throw new Error(
      `SANDBOX_CAPABILITY_TTL_HOURS=${JSON.stringify(value)} must be a positive number of hours, or 0/none for no expiry.`,
    );
  return hours * 3_600_000;
}

export const SANDBOX_CAPABILITY_TTL_MS = parseSandboxCapabilityTtlMs(undefined);

export const BROWSER_MODEL_AUD = "browser-model";
export const SANDBOX_MODEL_AUD = "sandbox-model";

export const CONTROL_PLANE_AUD = "control-plane";
export const OAUTH_CONSENT_AUD = "oauth-consent";
export const CREDENTIAL_BROKER_AUD = "credential-broker";
export const EGRESS_PROXY_AUD = "egress-proxy";
export const AUTO_PILOT_REVIEW_AUD = "auto-pilot-review";
export const BLOB_TRANSFER_AUD = "blob-transfer";
export const SECRET_DROP_AUD = "secret-drop";
export const MEMORY_BRAIN_DROP_AUD = "memory-brain-drop";

interface BlobGrant {
  dir: "read" | "write";
  id?: string;
}

export async function botWorkInPersonsName(
  users: Pick<UserStore, "resolve"> | undefined,
  capability: Pick<CapabilityClaims, "actorId" | "botActor">,
): Promise<boolean> {
  return (
    capability.botActor === true &&
    (await users?.resolve([capability.actorId]))?.get(capability.actorId)?.kind === "person"
  );
}

export async function personOrOwningBot(
  caller: Pick<CapabilityClaims, "actorId" | "botActor">,
  owns: () => Promise<boolean>,
  record?: { botActor?: boolean } | null,
): Promise<boolean> {
  return (
    caller.botActor !== true || (!isSystemActor(caller.actorId) && (!record || record.botActor === true) && owns())
  );
}

export type ActingClaims = Pick<CapabilityClaims, "actorId" | "botActor" | "personAuthority"> & {
  scopeId?: string;
};

export type ScopeAuthorizationClaims = Pick<
  CapabilityClaims,
  | "actorId"
  | "scopeId"
  | "scopeVersion"
  | "botActor"
  | "internalAudience"
  | "personAuthority"
  | "members"
  | "keychainMembers"
  | "runId"
>;

export function scopeAuthorizationClaims(c: ScopeAuthorizationClaims): ScopeAuthorizationClaims {
  return {
    actorId: c.actorId,
    scopeId: c.scopeId,
    ...(c.scopeVersion ? { scopeVersion: c.scopeVersion } : {}),
    ...(c.botActor ? { botActor: true } : {}),
    ...(c.internalAudience ? { internalAudience: true } : {}),
    ...(c.personAuthority ? { personAuthority: true } : {}),
    ...(c.members !== undefined ? { members: c.members } : {}),
    ...(c.keychainMembers !== undefined ? { keychainMembers: c.keychainMembers } : {}),
    ...(c.runId ? { runId: c.runId } : {}),
  };
}

export async function hydrateCapabilityMembers<
  T extends Pick<CapabilityClaims, "scopeId" | "internalAudience" | "members" | "keychainMembers" | "runId">,
>(
  claims: T,
  runs?: {
    get(runId: string): Promise<{ request?: { conversation?: { publishMembers?: Principal[] } } } | null>;
  },
): Promise<T> {
  const { kind } = parseScopeId(claims.scopeId);
  if (
    (kind !== "channel" && kind !== "group") ||
    claims.internalAudience !== true ||
    claims.members !== undefined ||
    claims.keychainMembers !== undefined ||
    !claims.runId ||
    !runs
  )
    return claims;
  const conv = (await runs.get(claims.runId))?.request?.conversation;
  return conv?.publishMembers?.length ? { ...claims, members: conv.publishMembers } : claims;
}

function capabilityRoomScope(
  claims: Pick<CapabilityClaims, "scopeId" | "audienceScopeId" | "destination">,
): ScopeId | undefined {
  const audience = claims.audienceScopeId ?? claims.destination?.audienceScopeId;
  if (isSharedScope(audience)) return audience;
  return isSharedScope(claims.scopeId) ? claims.scopeId : undefined;
}

export function isRoomScopedCapability(
  claims: Pick<CapabilityClaims, "scopeId" | "audienceScopeId" | "destination">,
): boolean {
  return capabilityRoomScope(claims) !== undefined;
}

export function stripExternalMemoryAccess<T extends NonNullable<CapabilityClaims["memory"]>>(
  memory: T,
  roomScope: ScopeId | undefined,
): Omit<T, "orgWrite" | "write" | "read"> & { read: ScopeId[]; write?: ScopeId } {
  const { orgWrite: _orgWrite, write, read, ...remaining } = memory;
  return {
    ...remaining,
    read: roomScope ? read.filter((scope) => scope === roomScope) : [],
    ...(roomScope && write === roomScope ? { write } : {}),
  };
}

export function hasExternalStrippableClaims(claims: CapabilityClaims): boolean {
  const roomScope = capabilityRoomScope(claims);
  return (
    claims.memory?.orgWrite !== undefined ||
    (claims.memory?.write !== undefined && claims.memory.write !== roomScope) ||
    (claims.memory?.read?.some((scope) => scope !== roomScope) ?? false) ||
    claims.members !== undefined ||
    claims.keychainMembers !== undefined ||
    claims.credentials !== undefined ||
    claims.actAsActor !== undefined ||
    claims.personAuthority !== undefined ||
    claims.ownerConnections !== undefined ||
    claims.internalAudience !== undefined ||
    claims.browserModel !== undefined ||
    claims.browserAccount !== undefined
  );
}

export function stripExternalRoomClaims(claims: CapabilityClaims): CapabilityClaims {
  const {
    members: _members,
    keychainMembers: _keychainMembers,
    credentials: _credentials,
    actAsActor: _actAsActor,
    personAuthority: _personAuthority,
    ownerConnections: _ownerConnections,
    internalAudience: _internalAudience,
    browserModel: _browserModel,
    browserAccount: _browserAccount,
    memory,
    ...rest
  } = claims;
  if (!memory) return rest;
  return {
    ...rest,
    memory: stripExternalMemoryAccess(memory, capabilityRoomScope(claims)),
  };
}

type BlobTransferClaims = CapabilityClaims & { aud: typeof BLOB_TRANSFER_AUD; blob: BlobGrant };

export interface CapabilityClaims {
  orgId?: string;
  tenant?: string;
  externalSlack?: true;
  actorId: string;
  browserModel?: string;
  browserAccount?: "company" | "personal" | "openai" | "anthropic";
  aud?: string;
  scopeId: ScopeId;
  audienceScopeId?: ScopeId;
  sourceChannelId?: string;
  scopeVersion?: string;
  timezone?: string;
  destination?: Destination;
  destinations?: CandidateDestination[];
  defaultDestinationKey?: string;
  credentials?: string[];
  ownerConnections?: boolean;
  members?: Principal[];
  keychainMembers?: Principal[];
  egress?: EgressPolicy;
  blob?: BlobGrant;
  drop?: string;
  memory?: { write?: ScopeId; orgWrite?: ScopeId; read: ScopeId[]; notebookOnly?: true };
  internalAudience?: boolean;
  personAuthority?: boolean;
  ephemeral?: true;
  runId?: string;
  sessionId?: string;
  origin?: SessionOrigin;
  runAttempt?: number;
  runLeaseToken?: string;
  deployment?: string;
  botActor?: boolean;
  actAsActor?: boolean;
  threadRef?: string;
  surface?: string;
  liveReplies?: boolean;
  autoPilot?: true;
  exp: number;
}

export class CapabilityClaimsTooLarge extends Error {
  constructor() {
    super("Capability claims exceed size limit");
  }
}

const compress = promisify(deflateRaw);
const decompress = promisify(inflateRaw);
const MAX_CLAIMS_BYTES = 1024 * 1024;

export async function mintCapabilityToken(
  claims: CapabilityClaims,
  secret: string,
  compressionEnabled = false,
): Promise<string> {
  const tenant = boundTenant();
  const value = { orgId: configOrgId(), ...claims, ...(tenant ? { tenant } : {}) };
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > MAX_CLAIMS_BYTES) throw new CapabilityClaimsTooLarge();
  return mintSignedPayload(
    compressionEnabled && bytes.length > 4096
      ? { encoding: "deflate-raw", claims: (await compress(bytes)).toString("base64url") }
      : value,
    secret,
  );
}

async function readCapabilityClaims(token: string, secret: string | string[]): Promise<CapabilityClaims | null> {
  const value = await verifySignedPayload(token, secret);
  if (!value || typeof value !== "object") return null;
  if (!("encoding" in value)) return value as CapabilityClaims;
  if (value.encoding !== "deflate-raw" || !("claims" in value) || typeof value.claims !== "string") return null;
  try {
    const bytes = await decompress(Buffer.from(value.claims, "base64url"), { maxOutputLength: MAX_CLAIMS_BYTES });
    return JSON.parse(bytes.toString("utf8")) as CapabilityClaims;
  } catch {
    return null;
  }
}

export function isValidCapabilityTimezone(timezone: unknown): timezone is string {
  if (typeof timezone !== "string") return false;
  if (timezone.length === 0 || timezone.trim() !== timezone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(0);
    return true;
  } catch {
    return false;
  }
}

export async function verifyCapabilityToken(
  token: string,
  secret: string | string[],
  now: number = Date.now(),
  expectedOrg: string | null = configOrgId(),
): Promise<CapabilityClaims | null> {
  const claims = await readCapabilityClaims(token, secret);
  if (
    !claims ||
    (expectedOrg !== null && claims.orgId !== expectedOrg) ||
    (claims.tenant !== undefined && !isTenantId(claims.tenant)) ||
    typeof claims.actorId !== "string" ||
    typeof claims.scopeId !== "string" ||
    typeof claims.exp !== "number"
  ) {
    return null;
  }
  if (
    claims.browserAccount !== undefined &&
    !["company", "personal", "openai", "anthropic"].includes(claims.browserAccount)
  )
    return null;
  if (claims.browserModel !== undefined && (typeof claims.browserModel !== "string" || !claims.browserModel))
    return null;
  if (claims.timezone !== undefined && !isValidCapabilityTimezone(claims.timezone)) return null;
  if (claims.scopeVersion !== undefined && typeof claims.scopeVersion !== "string") return null;
  if (claims.audienceScopeId !== undefined && typeof claims.audienceScopeId !== "string") return null;
  if (claims.sourceChannelId !== undefined && (typeof claims.sourceChannelId !== "string" || !claims.sourceChannelId))
    return null;
  if (claims.destinations !== undefined && !Array.isArray(claims.destinations)) return null;
  if (claims.ownerConnections !== undefined && typeof claims.ownerConnections !== "boolean") return null;
  if (claims.credentials !== undefined && !Array.isArray(claims.credentials)) return null;
  if (claims.keychainMembers !== undefined && !Array.isArray(claims.keychainMembers)) return null;
  if (claims.memory !== undefined && !Array.isArray(claims.memory?.read)) return null;
  if (claims.internalAudience !== undefined && typeof claims.internalAudience !== "boolean") return null;
  if (claims.personAuthority !== undefined && typeof claims.personAuthority !== "boolean") return null;
  if (claims.liveReplies !== undefined && typeof claims.liveReplies !== "boolean") return null;
  if (claims.autoPilot !== undefined && claims.autoPilot !== true) return null;
  if (claims.botActor !== undefined && typeof claims.botActor !== "boolean") return null;
  if (claims.actAsActor !== undefined && typeof claims.actAsActor !== "boolean") return null;
  if (claims.blob !== undefined && claims.blob?.dir !== "read" && claims.blob?.dir !== "write") return null;
  if (claims.drop !== undefined && typeof claims.drop !== "string") return null;
  if (claims.runId !== undefined && typeof claims.runId !== "string") return null;
  if (claims.sessionId !== undefined && (typeof claims.sessionId !== "string" || !claims.sessionId)) return null;
  if (claims.runAttempt !== undefined && (!Number.isSafeInteger(claims.runAttempt) || claims.runAttempt < 1))
    return null;
  if (claims.runLeaseToken !== undefined && (typeof claims.runLeaseToken !== "string" || !claims.runLeaseToken))
    return null;
  if (claims.deployment !== undefined && (typeof claims.deployment !== "string" || !claims.deployment)) return null;
  if (claims.exp === 0) {
    if (
      ![
        CONTROL_PLANE_AUD,
        OAUTH_CONSENT_AUD,
        CREDENTIAL_BROKER_AUD,
        EGRESS_PROXY_AUD,
        SANDBOX_MODEL_AUD,
        AUTO_PILOT_REVIEW_AUD,
      ].includes(claims.aud ?? "")
    )
      return null;
  } else if (!Number.isSafeInteger(claims.exp) || now >= claims.exp) return null;
  return claims;
}

const BLOB_ID = /^[0-9a-f]{32}$/;

export async function verifyBlobTransferCapability(
  token: string,
  secret: string | string[],
  expected: { dir: "read"; id: string } | { dir: "write" },
  now: number = Date.now(),
): Promise<BlobTransferClaims | null> {
  const claims = await verifyCapabilityToken(token, secret, now);
  const grant = claims?.blob;
  if (!claims || claims.aud !== BLOB_TRANSFER_AUD || !grant || grant.dir !== expected.dir) return null;
  if (grant.id !== undefined && (typeof grant.id !== "string" || !BLOB_ID.test(grant.id))) return null;
  if (expected.dir === "read" ? grant.id !== expected.id : grant.id !== undefined) return null;
  return claims as BlobTransferClaims;
}

const actsAsAdmin = (actor: ActingClaims): boolean =>
  actor.botActor !== true && (actor.scopeId === undefined || actor.personAuthority === true);

export async function asOrgAdmin(
  admins: { isOrgAdmin?: (principalId: string) => Promise<boolean> },
  actor: ActingClaims,
): Promise<boolean> {
  return actsAsAdmin(actor) && (await admins.isOrgAdmin?.(actor.actorId)) === true;
}

export async function asScopeAdmin(
  admins: { administersScope: (principalId: string, scope: ScopeId) => Promise<boolean> },
  actor: ActingClaims,
  scope: ScopeId,
): Promise<boolean> {
  return actsAsAdmin(actor) && admins.administersScope(actor.actorId, scope);
}
