import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { orgId as configOrgId } from "../config.ts";
import { hkdfSync, randomBytes } from "node:crypto";
import {
  actingScope,
  scopeId as toScopeId,
  parseScopeId,
  type Destination,
  type ScopeId,
  type ScopeKind,
} from "../types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { SurfaceUser } from "../surfaces/contract.ts";
import { deriveConnectorKey, type SecretKey } from "../connectors/connector-client-store.ts";
import { createEncryptedSecretStore, deleteReplacedSecrets, type SecretStoreFactory } from "./secret-store.ts";
import { errMessage } from "../util/errors.ts";
import { canonicalPerson, personIds, personKey, samePerson } from "../directory/person.ts";
import { cronIdOf } from "../sessions/session-store.ts";
import { hashId } from "../util/crypto.ts";
import { mergeCredentialFiles, type CredentialFileMerge } from "./file-merge.ts";
import { shq } from "../util/shell.ts";
import { homeRelativePath } from "./paths.ts";
import { connectorEnvKey } from "./connector-token.ts";
import { connectorHostLabel } from "../connectors/oauth.ts";
import { credentialAuthFields, credentialInjectionError, type CredentialInjection } from "./credential-injection.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { gitConfigEnv, personalGitRemote } from "./personal-git.ts";
import { currentTenant } from "../tenants/context.ts";
import { singleLine } from "../util/text.ts";

export const COMPOSIO_ENV_KEY = "COMPOSIO_API_KEY";

export function isBackendCredential(c: { envKey?: string; fields?: ReadonlyArray<{ envKey: string }> }): boolean {
  return c.envKey === COMPOSIO_ENV_KEY || c.fields?.some((f) => f.envKey === COMPOSIO_ENV_KEY) === true;
}

export function isUsableComposioKey(c: PublicServiceCredential): boolean {
  return c.enabled && c.hasSecret && c.delivery === "env" && c.envKey === COMPOSIO_ENV_KEY;
}

export function isComposioHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.$/, "");
  return normalized === "composio.dev" || normalized.endsWith(".composio.dev");
}

type CredentialKind = "env" | "file" | "broker";

interface BrokerDelivery {
  name: string;
  delivery?: "broker" | "env";
  envKey?: string;
  injection?: CredentialInjection;
  allowedMethods?: string[];
  allowedPathPrefixes?: string[];
  deployments?: boolean;
  enabled: boolean;
  updatedBy?: string;
}

interface CredentialRefresh {
  refreshTokenEnc?: string;
  idTokenEnc?: string;
  accountId?: string;
  accountType?: string;
  clientRef?: string;
  grantedScopes?: string[];
  refreshFailedAt?: number;
  refreshError?: string;
  orgId?: string;
}

export interface CredentialFile {
  path: string;
  contentBase64: string;
  mode?: number;
}

export function restoredFileMode(mode?: number): number {
  return ((mode ?? 0o600) & 0o700) | 0o600;
}

interface CredentialFieldMeta {
  envKey: string;
  secret: boolean;
}

export interface CredentialFieldInput {
  envKey: string;
  value: string;
  secret?: boolean;
}

export interface KeychainCredential {
  id: string;
  ownerId: string;
  orgId?: string;
  service: string;
  kind: CredentialKind;
  envKey?: string;
  target?: string;
  targets?: string[];
  host?: string;
  accountLabel?: string;
  fields?: CredentialFieldMeta[];
  broker?: BrokerDelivery;
  refresh?: CredentialRefresh;
  managed?: "connector";
  secretEnc: string;
  fingerprint: string;
  origin?: string;
  expiresAt?: number;
  writer?: { holder: string; until: number };
  createdAt: number;
  updatedAt: number;
}

export type KeychainCredentialMeta = Omit<KeychainCredential, "secretEnc"> & { credentialHandle?: string };

export type GrantMode = "once" | "standing";

export interface KeychainGrant {
  id: string;
  credentialId: string;
  ownerId: string;
  orgId?: string;
  audienceScopeId: ScopeId;
  mode: GrantMode;
  purpose: string;
  status: "active" | "revoked" | "used";
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  usedAt?: number;
  usedBy?: string;
  askId?: string;
  botActor?: true;
}

type AskStatus = "pending" | "approved" | "declined" | "expired";

export interface KeychainAsk {
  id: string;
  credentialId: string;
  ownerId: string;
  requesterId: string;
  orgId?: string;
  requesterScopeId: ScopeId;
  requesterDestination?: Destination;
  requesterThreadRef?: string;
  continuesRunId?: string;
  requesterSeq?: number;
  requesterMessageTs?: string;
  ownerSurfaceUser?: Pick<SurfaceUser, "surface" | "account" | "id">;
  purpose: string;
  requestedMode?: GrantMode;
  botActor?: boolean;
  status: AskStatus;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
  grantId?: string;
  note?: string;
  notifiedAt?: number;
}

export const ASK_TTL_MS = 24 * 60 * 60_000;
export const ASK_PRUNE_AFTER_MS = 14 * 24 * 60 * 60_000;

export interface ServiceCredentialInput {
  slug: string;
  name: string;
  secret?: string;
  delivery?: "broker" | "env";
  envKey?: string;
  host: string;
  injection?: CredentialInjection;
  allowedMethods?: string[];
  allowedPathPrefixes?: string[];
  deployments?: boolean;
  enabled?: boolean;
  updatedBy?: string;
}

export function serviceCredentialSecretError(
  prior: PublicServiceCredential,
  next: ServiceCredentialInput,
  replacing: boolean,
): string | undefined {
  if (prior.hasSecret && !replacing && !sameServiceCredentialDestination(prior, next)) {
    return "Enter the secret again to change the host, delivery mode, environment variable, authentication header or scheme.";
  }
  return undefined;
}

export function sameServiceCredentialDestination(
  prior: PublicServiceCredential,
  next: ServiceCredentialInput,
): boolean {
  if (prior.delivery !== (next.delivery ?? "broker")) return false;
  if (prior.delivery === "env") return prior.envKey === next.envKey;
  const before = credentialAuthFields(prior.injection);
  const after = credentialAuthFields(next.injection);
  return (
    prior.host === next.host &&
    before.header.toLowerCase() === after.header.toLowerCase() &&
    before.scheme === after.scheme
  );
}

export interface PublicServiceCredential {
  slug: string;
  name: string;
  delivery: "broker" | "env";
  envKey?: string;
  host: string;
  injection?: CredentialInjection;
  allowedMethods?: string[];
  allowedPathPrefixes?: string[];
  deployments: boolean;
  enabled: boolean;
  hasSecret: boolean;
  maxRequestsPerDay?: number;
  source?: "deployment";
  updatedBy?: string;
  updatedAt: number;
}

export interface DecryptedServiceCredential {
  slug: string;
  name: string;
  secret: string;
  delivery: "broker" | "env";
  envKey?: string;
  host: string;
  injection?: CredentialInjection;
  allowedMethods?: string[];
  allowedPathPrefixes?: string[];
  deployments: boolean;
  enabled: boolean;
  maxRequestsPerDay?: number;
  source?: "deployment";
}

export function isValidCredentialSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug);
}

export function isValidServiceCredentialEnvKey(envKey: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(envKey) && !envKey.startsWith("AGENT_");
}

export function isValidBrokerHost(host: string): boolean {
  return Boolean(host) && host === host.toLowerCase() && !/[/:\s]/.test(host);
}

export function isValidBrokerMethod(method: string): boolean {
  return /^[A-Z]+$/.test(method);
}

export function isValidBrokerPathPrefix(path: string): boolean {
  return path.startsWith("/") && !/[\r\n]/.test(path);
}

export interface ServiceCredentialReader {
  getServiceCredentialSecret(orgScopeId: ScopeId, slug: string): Promise<DecryptedServiceCredential | null>;
}

export interface ServiceCredentialStore extends ServiceCredentialReader {
  setServiceCredential(orgScopeId: ScopeId, input: ServiceCredentialInput): Promise<void>;
  setServiceCredentialIfAbsent(orgScopeId: ScopeId, input: ServiceCredentialInput): Promise<number | null>;
  setServiceCredentialIfCurrent(
    orgScopeId: ScopeId,
    input: ServiceCredentialInput,
    expectedUpdatedAt: number,
  ): Promise<number | null>;
  listServiceCredentials(orgScopeId: ScopeId): Promise<PublicServiceCredential[]>;
  serviceCredentialHost(orgScopeId: ScopeId, slug: string): Promise<string | undefined>;
  deleteServiceCredential(orgScopeId: ScopeId, slug: string): Promise<void>;
  deleteServiceCredentialIfCurrent(orgScopeId: ScopeId, slug: string, expectedUpdatedAt: number): Promise<boolean>;
}

export interface OAuthToken {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  grantedScopes?: string[];
  clientRef?: string;
  accountType?: string;
  orgId?: string;
  idToken?: string;
  accountId?: string;
}

export interface DerivedOAuthAuth {
  accessToken: string;
  idToken?: string;
  accountId?: string;
  expiresAt?: number;
}

export interface OAuthTokenStatus {
  connected: boolean;
  expiresAt?: number;
  hasRefreshToken?: boolean;
  needsReconnect?: boolean;
  refreshFailedAt?: number;
  refreshError?: string;
  accountType?: string;
  grantedScopes?: string[];
}

export type OAuthRefresh = (
  host: string,
  token: OAuthToken,
  ctx?: { accountType?: string; clientRef?: string },
) => Promise<OAuthToken>;

interface ConnectorMeta {
  credentialId: string;
  ownerId: string;
  host: string;
  accountType?: string;
  expiresAt?: number;
  connected: boolean;
  needsReconnect?: boolean;
  refreshError?: string;
}

export interface ConnectorTokenStore {
  operatorFallbackHosts?: readonly string[];
  listConnectorsByOwners?(ownerIds: string[]): Promise<Map<string, ConnectorMeta[]>>;
  setConnectorToken(host: string, principalId: string, token: OAuthToken, accountType?: string): Promise<void>;
  deleteConnectorToken(host: string, principalId: string, accountType?: string): Promise<void>;
  connectorTokenStatus(host: string, principalId: string, accountType?: string): Promise<OAuthTokenStatus>;
  connectorAccessToken(host: string, principalId: string, accountType?: string): Promise<string | null>;
  connectorDerivedAuth(host: string, principalId: string, accountType?: string): Promise<DerivedOAuthAuth | null>;
}

interface SaveCredentialInput {
  ownerId: string;
  service: string;
  secret?: string;
  envKey?: string;
  fields?: CredentialFieldInput[];
  target?: string;
  files?: CredentialFile[];
  host?: string;
  accountLabel?: string;
  origin?: string;
  expiresAt?: number;
}

interface CreateGrantInput {
  credentialId: string;
  ownerId: string;
  audienceScopeId: ScopeId;
  mode: GrantMode;
  purpose: string;
  expiresAt?: number;
  askId?: string;
  botActor?: boolean;
}

interface CreateAskInput {
  credentialId: string;
  requesterId: string;
  requesterScopeId: ScopeId;
  requesterDestination?: Destination;
  requesterThreadRef?: string;
  continuesRunId?: string;
  requesterSeq?: number;
  requesterMessageTs?: string;
  ownerSurfaceUser?: Pick<SurfaceUser, "surface" | "account" | "id">;
  ownerSpoke?: boolean;
  purpose: string;
  requestedMode?: GrantMode;
  botActor?: boolean;
  expiresAt?: number;
}

interface ApproveAskInput {
  askId: string;
  ownerId: string;
  mode: GrantMode;
  purpose: string;
  expiresAt?: number;
}

interface AskListFilter {
  requesterId?: string;
  ownerId?: string;
  requesterScopeId?: ScopeId;
}

interface MaterializedEnvCred {
  credentialId: string;
  ownerId: string;
  service: string;
  env: Array<{ key: string; value: string; secret?: boolean }>;
  grantId?: string;
  purpose?: string;
}

interface MaterializedFileCred {
  credentialId: string;
  ownerId: string;
  service: string;
  files: CredentialFile[];
  origin?: string;
  grantId?: string;
  purpose?: string;
  writeback?: boolean;
  baseline?: Record<string, string>;
}

export type MaterializedCred = ({ kind: "env" } & MaterializedEnvCred) | ({ kind: "file" } & MaterializedFileCred);
export type KeychainMaterial = MaterializedCred & { credential: KeychainCredentialMeta };

export class KeychainError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "KeychainError";
    this.status = status;
  }
}

export class GitLabLoginError extends KeychainError {}

interface GrantListFilter {
  ownerId?: string;
  audienceScopeId?: ScopeId;
}

export interface Keychain extends ServiceCredentialStore, ConnectorTokenStore {
  save(input: SaveCredentialInput): Promise<KeychainCredentialMeta>;
  create(input: SaveCredentialInput): Promise<KeychainCredentialMeta | null>;
  claimWriter(ownerId: string, id: string, writer: { holder: string; until: number }): Promise<boolean | null>;
  releaseWriter(ownerId: string, id: string, holder: string): Promise<boolean | null>;
  updateFiles(
    materialized: Extract<MaterializedCred, { kind: "file" }>,
    files: CredentialFile[],
  ): Promise<CredentialFileSave>;
  refreshFiles(
    materialized: Extract<MaterializedCred, { kind: "file" }>,
    expiresAt: (files: CredentialFile[]) => number | undefined,
    refresh: (stored: CredentialFile[], now: number) => Promise<CredentialFile[]>,
  ): Promise<CredentialFile[]>;
  writebackBaseline(
    source: FileCredentialSource,
    fileHashes: Record<string, string>,
  ): Promise<Extract<MaterializedCred, { kind: "file" }>>;
  listAllMetadata(): Promise<KeychainCredentialMeta[]>;
  listByOwner(ownerId: string): Promise<KeychainCredentialMeta[]>;
  listByOwners(ownerIds: string[]): Promise<Map<string, KeychainCredentialMeta[]>>;
  listConnectorsByOwners(ownerIds: string[]): Promise<Map<string, ConnectorMeta[]>>;
  getCredential(id: string): Promise<KeychainCredentialMeta | null>;
  getCredentials(ids: readonly string[]): Promise<Map<string, KeychainCredentialMeta>>;
  readOwnSecret(ownerId: string, credentialId: string): Promise<string | null>;
  remove(ownerId: string, id: string): Promise<boolean>;

  grantableCredential(ownerId: string, credentialId: string): Promise<KeychainCredentialMeta>;
  createGrant(input: CreateGrantInput): Promise<KeychainGrant>;
  grantConnectorToScope(input: {
    host: string;
    principalId: string;
    accountType?: string;
    audienceScopeId: ScopeId;
    purpose: string;
  }): Promise<KeychainGrant | null>;
  getGrant(id: string): Promise<KeychainGrant | null>;
  listGrants(filter: GrantListFilter): Promise<KeychainGrant[]>;
  revokeGrant(ownerId: string, grantId: string): Promise<boolean>;
  grantsForScope(
    scopeId: ScopeId,
    opts?: { includePersonGrants?: boolean },
  ): Promise<Array<{ grant: KeychainGrant; credential: KeychainCredentialMeta }>>;

  createAsk(input: CreateAskInput): Promise<{ ask: KeychainAsk; existing: boolean }>;
  getAsk(id: string): Promise<KeychainAsk | null>;
  listAsks(filter: AskListFilter): Promise<KeychainAsk[]>;
  approveAsk(input: ApproveAskInput): Promise<{ ask: KeychainAsk; grant: KeychainGrant }>;
  declineAsk(input: { askId: string; ownerId: string; note?: string }): Promise<KeychainAsk>;
  unnotifiedResolvedAsks(now: number): Promise<Array<KeychainAsk & { tenantId: string }>>;
  markAskNotified(id: string, status: KeychainAsk["status"]): Promise<void>;

  composioKey(ownerId: string, credentialId: string): Promise<string | null>;
  prepareMaterialize(
    grantId: string,
    scopeId: ScopeId,
    usedBy: string,
  ): Promise<{
    materialized: KeychainMaterial;
    singleUse: boolean;
    commit(): Promise<void>;
  }>;
  materializeOwnById(ownerId: string, credentialId: string, scopeId: ScopeId): Promise<KeychainMaterial>;
  materializeOwn(ownerId: string): Promise<MaterializedEnvCred[]>;
  materializeOwnFiles(ownerId: string): Promise<MaterializedFileCred[]>;
}

export function credentialHandle(credential: Pick<KeychainCredential, "id" | "service">): string {
  return `${encodeURIComponent(credential.service)}:${credential.id}`;
}

export interface FileCredentialSource {
  credentialId: string;
  ownerId: string;
  service: string;
  grantId?: string;
  writeback?: boolean;
}

export type CredentialFileSave = Pick<CredentialFileMerge, "overruled">;

function credentialFilesFingerprint(files: CredentialFile[]): string {
  return fileCredentialFingerprint(
    files
      .map((file) => ({ ...file, mode: restoredFileMode(file.mode) }))
      .sort((a, b) => homeRelativePath(a.path).localeCompare(homeRelativePath(b.path))),
  );
}

function fileCredentialFingerprint(files: CredentialFile[]): string {
  return hashId([JSON.stringify(files.map((f) => ({ ...f, path: homeRelativePath(f.path) })))]);
}

export function credentialFileHashes(files: CredentialFile[]): Record<string, string> {
  return Object.fromEntries(files.map((file) => [file.path, credentialFilesFingerprint([file])]));
}

function keychainFilePath(path: string): string {
  if (/[\n\r]/.test(path))
    throw new KeychainError(400, `file path may not contain line breaks: ${JSON.stringify(path)}`);
  try {
    return homeRelativePath(path);
  } catch {
    throw new KeychainError(400, `file path must be home-relative: ${path}`);
  }
}

export function keychainService(service: string): string {
  return service.trim().toLowerCase();
}

function credId(ownerId: string, service: string, slot: string): string {
  return hashId([ownerId, service, slot]);
}

export function envCredentialId(ownerId: string, service: string, envKeys?: string[]): string {
  const normalized = keychainService(service);
  const keys = envKeys?.length ? [...envKeys].sort() : [defaultEnvKey(normalized)];
  return credId(canonicalPerson(ownerId), normalized, `env:${keys.join(",")}`);
}

function defaultEnvKey(service: string): string {
  return `${service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isPersonalCredentialEnvKey(envKey: string): boolean {
  return ENV_KEY_RE.test(envKey) && !envKey.startsWith("AGENT_");
}

function legacyUsernameEnvKey(passwordEnvKey: string): string {
  const base = passwordEnvKey.replace(/_(PASSWORD|PASS|TOKEN|SECRET|API_KEY|KEY)$/i, "");
  return `${base || passwordEnvKey}_USERNAME`;
}

function grantRefusal(grant: KeychainGrant, scopeId: ScopeId, t: number): KeychainError | undefined {
  if (grant.audienceScopeId !== scopeId) return new KeychainError(403, "grant is for a different conversation");
  if (grant.status === "revoked") return new KeychainError(410, "grant was revoked");
  if (grant.status === "used" || (grant.mode === "once" && grant.usedAt !== undefined))
    return new KeychainError(410, "one-time grant already used");
  if (expired(grant, t)) return new KeychainError(410, "grant is expired");
  return undefined;
}

function askTask(a: {
  credentialId: string;
  requesterScopeId: string;
  requesterThreadRef?: string;
  botActor?: boolean;
}): string {
  return JSON.stringify([
    a.credentialId,
    a.requesterScopeId,
    cronIdOf(a.requesterThreadRef) ?? a.requesterThreadRef,
    a.botActor === true,
  ]);
}

function expired(rec: { expiresAt?: number }, now: number): boolean {
  return typeof rec.expiresAt === "number" && rec.expiresAt < now;
}

function credExpired(rec: { kind: CredentialKind; expiresAt?: number }, now: number): boolean {
  return rec.kind !== "file" && expired(rec, now);
}

function toMeta(rec: Omit<KeychainCredential, "secretEnc"> & { secretEnc?: string }): KeychainCredentialMeta {
  const { secretEnc: _, writer: __, ...meta } = rec;
  return {
    ...meta,
    ...((rec.kind === "env" || rec.kind === "file") && !isBackendCredential(rec)
      ? { credentialHandle: credentialHandle(rec) }
      : {}),
  };
}

function byOwners(ownerIds: string[]): { field: "ownerId"; anyOfFold: string[] } {
  return { field: "ownerId", anyOfFold: ownerIds.flatMap((id) => personIds(id)) };
}

function bucketByOwner<C extends { ownerId: string }, T>(
  creds: Iterable<C>,
  ownerIds: string[],
  include: (c: C) => boolean,
  item: (c: C) => T,
): Map<string, T[]> {
  const byKey = new Map(ownerIds.map((id) => [personKey(id), id]));
  const out = new Map<string, T[]>();
  for (const c of creds) {
    if (!include(c)) continue;
    const owner = byKey.get(personKey(c.ownerId));
    if (owner === undefined) continue;
    const list = out.get(owner) ?? [];
    list.push(item(c));
    out.set(owner, list);
  }
  return out;
}

export function createKeychain(deps: {
  creds: DurableMap<KeychainCredential>;
  grants: DurableMap<KeychainGrant>;
  asks: DurableMap<KeychainAsk>;
  key: SecretKey;
  secrets?: SecretStoreFactory;
  lock: AdvisoryLock;
  refreshConnector?: OAuthRefresh;
  oauthSkewMs?: number;
  oauthRefreshMarginMs?: number;
  now?: () => number;
}): Keychain {
  const now = deps.now ?? Date.now;
  const lock = deps.lock;
  const secrets = (deps.secrets ?? createEncryptedSecretStore)(deps.key);
  const secretName = (id: string, slot: "secret" | "refresh-token" | "id-token") => `keychain/${id}/${slot}`;
  const fingerprintKey = deriveConnectorKey(deps.key.current, "keychain-credential-fingerprint").current;
  const fingerprintOf = (secret: string) =>
    Buffer.from(hkdfSync("sha256", secret, fingerprintKey, "", 8)).toString("hex");

  const secretRefs = (rec: KeychainCredential | null | undefined) =>
    rec ? [rec.secretEnc, rec.refresh?.refreshTokenEnc, rec.refresh?.idTokenEnc] : [];

  async function deleteDroppedSecrets(
    previous: KeychainCredential | null | undefined,
    stored: KeychainCredential | null | undefined,
    written: readonly (string | undefined)[] = [],
  ) {
    await deleteReplacedSecrets(secrets, [...written, ...secretRefs(previous)], secretRefs(stored));
  }
  const oauthSkew = deps.oauthSkewMs ?? 60_000;
  const oauthRefreshMargin = Math.max(deps.oauthRefreshMarginMs ?? 10 * 60_000, oauthSkew);

  async function getOwned(ownerId: string, id: string): Promise<KeychainCredential | null> {
    const rec = await deps.creds.get(id);
    return rec && samePerson(rec.ownerId, ownerId) ? rec : null;
  }

  async function decryptToEnv(
    rec: KeychainCredential,
    extra?: { grantId: string; purpose: string },
  ): Promise<MaterializedEnvCred> {
    const raw = await secrets.get(rec.secretEnc);
    let env: Array<{ key: string; value: string; secret?: boolean }>;
    if (rec.fields) {
      const values = JSON.parse(raw) as Record<string, string>;
      env = rec.fields.map((f) => ({ key: f.envKey, value: values[f.envKey] ?? "", secret: f.secret }));
    } else {
      const envKey = rec.envKey ?? defaultEnvKey(rec.service);
      env = [{ key: envKey, value: raw }];
      const legacyUsername = (rec as { username?: string }).username;
      if (legacyUsername) env.push({ key: legacyUsernameEnvKey(envKey), value: legacyUsername, secret: false });
    }
    return {
      credentialId: rec.id,
      ownerId: rec.ownerId,
      service: rec.service,
      env,
      ...extra,
    };
  }

  async function decryptToFiles(
    rec: KeychainCredential,
    extra?: { grantId: string; purpose: string },
  ): Promise<MaterializedFileCred> {
    const raw = await secrets.get(rec.secretEnc);
    const files: CredentialFile[] = rec.targets
      ? (JSON.parse(raw) as CredentialFile[])
      : [{ path: keychainFilePath(rec.target ?? ""), contentBase64: Buffer.from(raw, "utf8").toString("base64") }];
    return {
      credentialId: rec.id,
      ownerId: rec.ownerId,
      service: rec.service,
      files,
      ...(rec.origin ? { origin: rec.origin } : {}),
      ...extra,
    };
  }

  async function tryDecrypt<T>(
    rec: KeychainCredential,
    fn: (rec: KeychainCredential) => T | Promise<T>,
  ): Promise<T | null> {
    try {
      return await fn(rec);
    } catch (err) {
      console.error(
        `[keychain] credential ${rec.id} (${rec.service}, owner ${rec.ownerId}) does not decrypt under the current key — skipped: ${errMessage(err)}`,
      );
      return null;
    }
  }

  async function getCredentials(ids: readonly string[]): Promise<Map<string, KeychainCredentialMeta>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const recs = await deps.creds.getMany(unique);
    return new Map(recs.map((rec) => [rec.id, toMeta(rec)]));
  }

  const grantsWhere = async (field: "audienceScopeId" | "credentialId", value: string) =>
    (await deps.grants.select({ where: { field, anyOfFold: [value] } })).filter((g) => g[field] === value);

  async function activeGrantsFor(scopeId: ScopeId): Promise<KeychainGrant[]> {
    const t = now();
    return (await grantsWhere("audienceScopeId", scopeId)).filter(
      (g) => g.status === "active" && !grantRefusal(g, scopeId, t),
    );
  }

  async function freshAsk(rec: KeychainAsk, t: number): Promise<KeychainAsk> {
    if (rec.status !== "pending" && rec.status !== "expired") return rec;
    const grant = await deps.grants.get(hashId([rec.credentialId, "ask", rec.id]));
    if (grant?.askId === rec.id) {
      return (
        (await deps.asks.update(rec.id, (current) =>
          current.status === "pending" || current.status === "expired"
            ? { ...current, status: "approved", resolvedAt: grant.createdAt, grantId: grant.id, notifiedAt: undefined }
            : current,
        )) ?? rec
      );
    }
    if (rec.status !== "pending" || rec.expiresAt >= t) return rec;
    return (
      (await deps.asks.update(rec.id, (current) =>
        current.status === "pending" && current.expiresAt < t
          ? { ...current, status: "expired", resolvedAt: t }
          : current,
      )) ?? rec
    );
  }

  const brokerId = (orgScopeId: string, slug: string) => credId(orgScopeId, slug, "broker");
  const orgIdOf = (orgScopeId: string) => orgScopeId.replace(/^org:/, "");

  function brokerToPublic(rec: KeychainCredential): PublicServiceCredential {
    const b = rec.broker ?? { name: rec.service, enabled: true };
    return {
      slug: rec.service,
      name: b.name,
      delivery: b.delivery ?? "broker",
      ...(b.envKey ? { envKey: b.envKey } : {}),
      host: rec.host ?? "",
      ...(b.injection ? { injection: b.injection } : {}),
      ...(b.allowedMethods ? { allowedMethods: b.allowedMethods } : {}),
      ...(b.allowedPathPrefixes ? { allowedPathPrefixes: b.allowedPathPrefixes } : {}),
      deployments: b.deployments !== false,
      enabled: b.enabled,
      hasSecret: !!rec.secretEnc,
      ...(b.updatedBy ? { updatedBy: b.updatedBy } : {}),
      updatedAt: rec.updatedAt,
    };
  }

  async function brokerRecord(orgScopeId: string, slug: string): Promise<KeychainCredential | null> {
    return deps.creds.get(brokerId(orgScopeId, slug));
  }

  function checkServiceCredentialInput(input: ServiceCredentialInput): void {
    const injectionError = credentialInjectionError(input.injection);
    if (injectionError) throw new Error(injectionError);
    if ((input.delivery ?? "broker") === "env") {
      if (!input.envKey || !isValidServiceCredentialEnvKey(input.envKey)) {
        throw new Error(
          `env-delivery credential ${input.slug} needs an UPPER_SNAKE_CASE envKey outside AGENT_* (got ${JSON.stringify(input.envKey ?? null)})`,
        );
      }
    } else if (input.envKey) {
      throw new Error(`broker-delivery credential ${input.slug} must not carry an envKey`);
    }
  }

  async function sealServiceSecret(orgScopeId: string, input: ServiceCredentialInput): Promise<string | undefined> {
    checkServiceCredentialInput(input);
    const trimmedSecret = input.secret?.trim();
    return trimmedSecret
      ? secrets.put(secretName(brokerId(orgScopeId, input.slug), "secret"), trimmedSecret)
      : undefined;
  }

  function serviceCredentialRecord(
    orgScopeId: string,
    input: ServiceCredentialInput,
    prior: KeychainCredential | null,
    sealedSecret: string | undefined,
  ): KeychainCredential {
    checkServiceCredentialInput(input);
    const trimmedSecret = input.secret?.trim();
    const replacement = trimmedSecret && sealedSecret;
    if (prior) {
      const error = serviceCredentialSecretError(brokerToPublic(prior), input, !!replacement);
      if (error) throw new Error(error);
    }
    const t = Math.max(now(), (prior?.updatedAt ?? 0) + 1);
    const delivery = input.delivery ?? "broker";
    return {
      id: brokerId(orgScopeId, input.slug),
      ownerId: orgScopeId,
      orgId: orgIdOf(orgScopeId),
      service: input.slug,
      kind: "broker",
      host: delivery === "broker" ? input.host : "",
      broker: {
        name: input.name,
        ...(delivery === "env" ? { delivery, envKey: input.envKey! } : {}),
        ...(delivery === "broker" && input.injection ? { injection: input.injection } : {}),
        ...(input.allowedMethods ? { allowedMethods: input.allowedMethods.map((m) => m.toUpperCase()) } : {}),
        ...(input.allowedPathPrefixes ? { allowedPathPrefixes: input.allowedPathPrefixes } : {}),
        ...(input.deployments === false ? { deployments: false } : {}),
        enabled: input.enabled !== false,
        ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
      },
      secretEnc: replacement || prior?.secretEnc || "",
      fingerprint: trimmedSecret ? fingerprintOf(trimmedSecret) : (prior?.fingerprint ?? ""),
      createdAt: prior?.createdAt ?? t,
      updatedAt: t,
    };
  }

  const oauthSlot = (accountType?: string) => `oauth:${accountType && accountType !== "default" ? accountType : ""}`;
  const oauthId = (host: string, principalId: string, accountType?: string) =>
    credId(principalId, host.toLowerCase(), oauthSlot(accountType));
  const inflightRefreshes = new Map<string, Promise<string | null>>();
  const inflightFileRefreshes = new Map<string, Promise<CredentialFile[]>>();

  const sameVersion = (a: KeychainCredential, b: KeychainCredential) =>
    a.updatedAt === b.updatedAt && a.fingerprint === b.fingerprint;

  interface SealedTokens {
    accessToken: string;
    refreshToken?: string;
    idToken?: string;
  }

  async function sealTokens(id: string, token: OAuthToken): Promise<SealedTokens> {
    const [accessToken, refreshToken, idToken] = await Promise.all([
      secrets.put(secretName(id, "secret"), token.accessToken),
      token.refreshToken
        ? secrets.put(secretName(id, "refresh-token"), token.refreshToken)
        : Promise.resolve(undefined),
      token.idToken ? secrets.put(secretName(id, "id-token"), token.idToken) : Promise.resolve(undefined),
    ]);
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(idToken ? { idToken } : {}),
    };
  }

  function connectorRec(
    id: string,
    host: string,
    principalId: string,
    token: OAuthToken,
    sealed: SealedTokens,
    accountType: string | undefined,
    prior: KeychainCredential | null,
  ): KeychainCredential {
    const t = now();
    const at = token.accountType ?? accountType;
    return {
      id,
      ownerId: principalId,
      orgId: token.orgId ?? configOrgId(),
      service: host.toLowerCase(),
      kind: "env",
      host: host.toLowerCase(),
      managed: "connector",
      secretEnc: sealed.accessToken,
      fingerprint: fingerprintOf(token.accessToken),
      origin: "connector-oauth",
      ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
      refresh: {
        ...(sealed.refreshToken ? { refreshTokenEnc: sealed.refreshToken } : {}),
        ...(sealed.idToken ? { idTokenEnc: sealed.idToken } : {}),
        ...(token.accountId ? { accountId: token.accountId } : {}),
        ...(at ? { accountType: at } : {}),
        ...(token.clientRef ? { clientRef: token.clientRef } : {}),
        ...(token.grantedScopes ? { grantedScopes: token.grantedScopes } : {}),
        ...(token.orgId ? { orgId: token.orgId } : {}),
      },
      createdAt: prior?.createdAt ?? t,
      updatedAt: t,
    };
  }

  async function putConnectorToken(
    host: string,
    principalId: string,
    token: OAuthToken,
    accountType?: string,
  ): Promise<KeychainCredential> {
    const prior = await connectorRecord(host, principalId, accountType);
    const ownerId = prior?.ownerId ?? canonicalPerson(principalId);
    const id = prior?.id ?? oauthId(host, ownerId, accountType);
    const rec = connectorRec(id, host, ownerId, token, await sealTokens(id, token), accountType, prior);
    await deps.creds.put(id, rec);
    await deleteDroppedSecrets(prior, rec);
    return rec;
  }

  async function connectorRecord(
    host: string,
    principalId: string,
    accountType?: string,
  ): Promise<KeychainCredential | null> {
    const ids = [...new Set([principalId, ...personIds(principalId)])].map((id) => oauthId(host, id, accountType));
    const recs = await deps.creds.getMany(ids);
    return ids.map((id) => recs.find((rec) => rec.id === id)).find((rec) => rec !== undefined) ?? null;
  }

  async function recToOAuthToken(rec: KeychainCredential): Promise<OAuthToken> {
    const [accessToken, refreshToken, idToken] = await Promise.all([
      secrets.get(rec.secretEnc),
      rec.refresh?.refreshTokenEnc ? secrets.get(rec.refresh.refreshTokenEnc) : Promise.resolve(undefined),
      rec.refresh?.idTokenEnc ? secrets.get(rec.refresh.idTokenEnc) : Promise.resolve(undefined),
    ]);
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(idToken ? { idToken } : {}),
      ...(rec.refresh?.accountId ? { accountId: rec.refresh.accountId } : {}),
      ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
      ...(rec.refresh?.grantedScopes ? { grantedScopes: rec.refresh.grantedScopes } : {}),
      ...(rec.refresh?.clientRef ? { clientRef: rec.refresh.clientRef } : {}),
      ...(rec.refresh?.accountType ? { accountType: rec.refresh.accountType } : {}),
      ...(rec.refresh?.orgId ? { orgId: rec.refresh.orgId } : {}),
    };
  }

  function storedRefreshError(e: unknown): string {
    const msg = errMessage(e).replace(/\s+/g, " ").trim();
    return msg.length > 500 ? `${msg.slice(0, 497)}...` : msg;
  }

  const refreshDue = ({ expiresAt }: { expiresAt?: number }) =>
    expiresAt !== undefined && now() >= expiresAt - oauthRefreshMargin;
  const accessTokenOf = (rec: KeychainCredential) => tryDecrypt(rec, (r) => secrets.get(r.secretEnc));
  const unexpiredAccessToken = async (rec: KeychainCredential) =>
    oauthExpired(rec, now(), oauthSkew) ? null : accessTokenOf(rec);

  async function withStoredFiles<T>(
    source: Pick<FileCredentialSource, "credentialId" | "ownerId">,
    use: (current: KeychainCredential, files: CredentialFile[]) => Promise<T>,
  ): Promise<T> {
    return lock.withLock(`keychain-file-update:${source.credentialId}`, async () => {
      const current = await deps.creds.get(source.credentialId);
      if (!current) throw new KeychainError(410, "Credential was removed during execution");
      if (current.kind !== "file" || !samePerson(current.ownerId, source.ownerId))
        throw new KeychainError(409, "Credential changed during execution");
      return use(current, (await decryptToFiles(current)).files);
    });
  }

  async function storeFiles(current: KeychainCredential, files: CredentialFile[]): Promise<void> {
    const secret = JSON.stringify(files);
    const secretEnc = await secrets.put(secretName(current.id, "secret"), secret);
    const written = await deps.creds.update(current.id, (latest) => ({
      ...latest,
      targets: files.map((file) => file.path),
      secretEnc,
      fingerprint: fingerprintOf(secret),
      updatedAt: now(),
    }));
    await deleteDroppedSecrets(current, written, [secretEnc]);
    if (!written) throw new KeychainError(410, "Credential was removed during execution");
  }

  async function refreshAndStore(id: string, host: string, refresh: OAuthRefresh): Promise<string | null> {
    return lock.withLock(`keychain-connector-refresh:${id}`, async () => {
      const rec = await deps.creds.get(id);
      if (!rec) return null;
      if (!refreshDue(rec)) return accessTokenOf(rec);
      const stored = await tryDecrypt(rec, recToOAuthToken);
      if (!stored?.refreshToken) return unexpiredAccessToken(rec);
      try {
        const fresh = await refresh(host, stored, {
          ...(stored.accountType ? { accountType: stored.accountType } : {}),
          ...(stored.clientRef ? { clientRef: stored.clientRef } : {}),
        });
        if (!fresh.accessToken) throw new Error("refresh returned an empty access token");
        const merged: OAuthToken = {
          ...(stored.clientRef ? { clientRef: stored.clientRef } : {}),
          ...(stored.accountType ? { accountType: stored.accountType } : {}),
          ...(stored.orgId ? { orgId: stored.orgId } : {}),
          ...(stored.idToken ? { idToken: stored.idToken } : {}),
          ...(stored.accountId ? { accountId: stored.accountId } : {}),
          ...fresh,
        };
        const sealed = await sealTokens(id, merged);
        let replaced = false;
        const written = await deps.creds.update(id, (current) => {
          if (!sameVersion(current, rec)) return current;
          replaced = true;
          return connectorRec(id, host, rec.ownerId, merged, sealed, rec.refresh?.accountType, current);
        });
        await deleteDroppedSecrets(replaced ? rec : null, written, [
          sealed.accessToken,
          sealed.refreshToken,
          sealed.idToken,
        ]);
        return written ? accessTokenOf(written) : null;
      } catch (e) {
        const message = storedRefreshError(e);
        console.error(`[keychain] connector token refresh failed for ${host}: ${message}`);
        const t = now();
        try {
          await deps.creds.update(id, (current) =>
            sameVersion(current, rec)
              ? { ...current, refresh: { ...current.refresh, refreshFailedAt: t, refreshError: message }, updatedAt: t }
              : current,
          );
        } catch (writeErr) {
          console.error(
            `[keychain] connector token refresh failure metadata write failed for ${host}: ${errMessage(writeErr)}`,
          );
        }
        return unexpiredAccessToken(rec);
      }
    });
  }

  function joinRefresh<T>(inflight: Map<string, Promise<T>>, id: string, start: () => Promise<T>): Promise<T> {
    const key = `${currentTenant()}\0${id}`;
    const running = inflight.get(key);
    if (running) return running;
    const started = start().finally(() => inflight.delete(key));
    inflight.set(key, started);
    return started;
  }

  async function connectorTokenForRecord(rec: KeychainCredential): Promise<string | null> {
    const refresh = deps.refreshConnector;
    if (refresh && rec.refresh?.refreshTokenEnc && rec.host && refreshDue(rec)) {
      return joinRefresh(inflightRefreshes, rec.id, () =>
        refreshAndStore(rec.id, rec.host!, refresh).catch((e) => {
          console.error(`[keychain] connector token refresh could not run for ${rec.host}: ${errMessage(e)}`);
          return unexpiredAccessToken(rec);
        }),
      );
    }
    return unexpiredAccessToken(rec);
  }

  async function credentialRecord(input: SaveCredentialInput) {
    const service = keychainService(input.service);
    if (!service) throw new KeychainError(400, "service required");
    const acting = actingScope(input.ownerId);
    if (acting && parseScopeId(acting).kind === "persona")
      throw new KeychainError(403, "a persona can't own a credential; a person saves it and grants it to the persona");
    let files: CredentialFile[] | undefined;
    if (input.files?.length) {
      files = checkedFiles(input.files.map((f) => ({ ...f, path: keychainFilePath(f.path) })));
    } else if (input.target && input.secret) {
      files = [
        {
          path: keychainFilePath(input.target),
          contentBase64: Buffer.from(input.secret, "utf8").toString("base64"),
        },
      ];
    }
    const kind: CredentialKind = files ? "file" : "env";
    const fields =
      !files && input.fields?.length
        ? input.fields.map((f) => ({ envKey: f.envKey.trim(), value: f.value, secret: f.secret !== false }))
        : undefined;
    if (fields) {
      if (fields.some((f) => !isPersonalCredentialEnvKey(f.envKey)))
        throw new KeychainError(400, "each credential field needs a valid environment-variable envKey outside AGENT_*");
      if (fields.some((f) => !f.value || !f.value.trim()))
        throw new KeychainError(400, "each credential field needs a value");
      if (new Set(fields.map((f) => f.envKey)).size !== fields.length)
        throw new KeychainError(400, "credential field envKeys must be unique");
    }
    let secret = input.secret;
    if (files) secret = JSON.stringify(files);
    else if (fields) secret = JSON.stringify(Object.fromEntries(fields.map((f) => [f.envKey, f.value])));
    if (!secret || !secret.trim()) throw new KeychainError(400, "empty secret");
    const envKey = kind === "env" && !fields ? input.envKey?.trim() || defaultEnvKey(service) : undefined;
    if (envKey && !isPersonalCredentialEnvKey(envKey))
      throw new KeychainError(400, `envKey ${envKey} must be a valid environment-variable name outside AGENT_*`);
    const fieldsMeta = fields?.map((f) => ({ envKey: f.envKey, secret: f.secret }));
    const targets = files?.map((f) => f.path);
    const t = now();
    const ownerId = canonicalPerson(input.ownerId);
    const id =
      kind === "file"
        ? credId(ownerId, service, "file")
        : envCredentialId(ownerId, service, fields ? fields.map((f) => f.envKey) : [envKey!]);
    const secretEnc = await secrets.put(secretName(id, "secret"), secret);
    const buildRec = (prior?: KeychainCredential | null): KeychainCredential => {
      return {
        id,
        ownerId,
        orgId: configOrgId(),
        service,
        kind,
        ...(envKey ? { envKey } : {}),
        ...(fieldsMeta ? { fields: fieldsMeta } : {}),
        ...(targets ? { targets } : {}),
        ...(input.host ? { host: input.host } : {}),
        ...(input.accountLabel ? { accountLabel: input.accountLabel } : {}),
        secretEnc,
        fingerprint: fingerprintOf(secret),
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(prior?.writer ? { writer: prior.writer } : {}),
        createdAt: prior?.createdAt ?? t,
        updatedAt: t,
      };
    };
    return { id, buildRec };
  }

  async function saveCredential(input: SaveCredentialInput): Promise<KeychainCredentialMeta> {
    const { id, buildRec } = await credentialRecord(input);
    let previous: KeychainCredential | null = null;
    const [rec] = await deps.creds.mutateMany([
      {
        id,
        apply: (prior) => {
          previous = prior;
          return buildRec(prior);
        },
      },
    ]);
    await deleteDroppedSecrets(previous, rec);
    return toMeta(rec!);
  }

  async function materializeConnectorEnv(
    cred: KeychainCredential,
    extra?: { grantId: string; purpose: string },
  ): Promise<KeychainMaterial> {
    const value = cred.host ? await connectorTokenForRecord(cred) : null;
    if (!value || !cred.host) {
      throw new KeychainError(
        410,
        "connector token expired and could not be refreshed — its owner must reconnect the app",
      );
    }
    return {
      kind: "env",
      credential: toMeta(cred),
      credentialId: cred.id,
      ownerId: cred.ownerId,
      service: cred.service,
      env: [{ key: connectorEnvKey(cred.host), value }],
      ...extra,
    };
  }

  async function materializeDecrypted(
    cred: KeychainCredential,
    extra?: { grantId: string; purpose: string },
  ): Promise<KeychainMaterial> {
    if (isBackendCredential(cred))
      throw new KeychainError(403, "Composio keys stay in the backend; use /v1/composio through the agent API");
    const materialized = await tryDecrypt(cred, async (c): Promise<KeychainMaterial> =>
      c.kind === "file"
        ? { kind: "file" as const, credential: toMeta(c), ...(await decryptToFiles(c, extra)) }
        : { kind: "env" as const, credential: toMeta(c), ...(await decryptToEnv(c, extra)) },
    );
    if (!materialized) {
      throw new KeychainError(422, "credential does not decrypt under the current key");
    }
    return materialized;
  }

  async function claimOnceGrant(grant: KeychainGrant, scopeId: ScopeId, usedBy: string): Promise<void> {
    if (grant.mode !== "once") return;
    const usedAt = now();
    const claimed = await deps.grants.update(grant.id, (current) => {
      const refusal = grantRefusal(current, scopeId, usedAt);
      if (refusal) throw refusal;
      return { ...current, status: "used", usedAt, usedBy };
    });
    if (!claimed) throw new KeychainError(404, "unknown grant");
  }

  async function authorizedGrant(grantId: string, scopeId: ScopeId) {
    const grant = await deps.grants.get(grantId);
    if (!grant) throw new KeychainError(404, "unknown grant");
    const refusal = grantRefusal(grant, scopeId, now());
    if (refusal) throw refusal;
    const cred = await deps.creds.get(grant.credentialId);
    if (!cred) throw new KeychainError(404, "credential no longer exists");
    if (cred.kind === "broker") {
      throw new KeychainError(403, "broker credentials are not grantable — they are used via the credential broker");
    }
    if (cred.managed !== "connector" && credExpired(cred, now())) {
      throw new KeychainError(410, "credential is expired");
    }
    return { grant, cred };
  }

  async function prepareMaterialize(grantId: string, scopeId: ScopeId, usedBy: string) {
    const { grant, cred } = await authorizedGrant(grantId, scopeId);
    const extra = { grantId: grant.id, purpose: grant.purpose };
    const materialized =
      cred.managed === "connector"
        ? await materializeConnectorEnv(cred, extra)
        : await materializeDecrypted(cred, extra);
    const version = cred.managed === "connector" ? await deps.creds.get(cred.id) : cred;
    if (
      !version ||
      (cred.managed === "connector" &&
        (materialized.kind !== "env" || (await accessTokenOf(version)) !== materialized.env[0]!.value))
    )
      throw new KeychainError(409, "credential changed while preparing execution; request it again");
    return {
      materialized,
      singleUse: grant.mode === "once",
      commit: async () => {
        const current = await authorizedGrant(grantId, scopeId);
        if (current.cred.updatedAt !== version.updatedAt || current.cred.secretEnc !== version.secretEnc) {
          throw new KeychainError(409, "credential changed while preparing execution; request it again");
        }
        await claimOnceGrant(current.grant, scopeId, usedBy);
      },
    };
  }

  async function grantableCredential(ownerId: string, credentialId: string): Promise<KeychainCredentialMeta> {
    const cred = await deps.creds.get(credentialId);
    if (!cred) throw new KeychainError(404, "unknown credential");
    if (cred.kind === "broker") {
      throw new KeychainError(400, "broker credentials are org-owned and used via the credential broker, not grants");
    }
    if (!samePerson(cred.ownerId, ownerId)) {
      throw new KeychainError(
        403,
        "only the credential's owner can grant it — and only on a turn the owner themself sent",
      );
    }
    if (!cred.managed && credExpired(cred, now())) throw new KeychainError(410, "credential is expired");
    return toMeta(cred);
  }

  async function mintGrant(input: CreateGrantInput): Promise<KeychainGrant> {
    const cred = await grantableCredential(input.ownerId, input.credentialId);
    const purpose = input.purpose.trim();
    if (!purpose) throw new KeychainError(400, "purpose required — record the owner's approval verbatim");
    const t = now();
    const grant: KeychainGrant = {
      id: input.askId
        ? hashId([cred.id, "ask", input.askId])
        : hashId([cred.id, input.audienceScopeId, String(t), purpose]),
      credentialId: cred.id,
      ownerId: cred.ownerId,
      orgId: cred.orgId,
      audienceScopeId: input.audienceScopeId,
      mode: input.mode,
      purpose,
      status: "active",
      createdAt: t,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.askId ? { askId: input.askId } : {}),
      ...(input.botActor ? { botActor: true } : {}),
    };
    if (input.askId) return deps.grants.putIfAbsent(grant.id, grant);
    await deps.grants.put(grant.id, grant);
    return grant;
  }

  const revoked = (current: KeychainGrant): KeychainGrant =>
    current.status === "active" ? { ...current, status: "revoked", revokedAt: now() } : current;
  const revokeActiveGrant = (id: string) => deps.grants.update(id, revoked);

  async function deleteCredential(id: string): Promise<void> {
    const active = (await grantsWhere("credentialId", id)).filter((g) => g.status === "active");
    await deps.grants.mutateMany(active.map((g) => ({ id: g.id, apply: (current) => current && revoked(current) })));
    await deleteDroppedSecrets(await deps.creds.take(id), null);
  }

  return {
    save: saveCredential,

    async create(input) {
      const { id, buildRec } = await credentialRecord(input);
      const rec = buildRec();
      if (await deps.creds.insertIfAbsent(id, rec)) return toMeta(rec);
      await deleteDroppedSecrets(null, null, [rec.secretEnc]);
      return null;
    },

    async claimWriter(ownerId, id, writer) {
      let claimed: boolean | null = null;
      await deps.creds.update(id, (current) => {
        if (!samePerson(current.ownerId, ownerId)) return current;
        claimed = !current.writer || current.writer.holder === writer.holder || current.writer.until <= now();
        return claimed ? { ...current, writer } : current;
      });
      return claimed;
    },

    async releaseWriter(ownerId, id, holder) {
      let released: boolean | null = null;
      await deps.creds.update(id, (current) => {
        if (!samePerson(current.ownerId, ownerId)) return current;
        released = !current.writer || current.writer.holder === holder || current.writer.until <= now();
        if (!released) return current;
        const { writer: _, ...rest } = current;
        return rest;
      });
      return released;
    },

    async updateFiles(materialized, files) {
      const unchanged = { overruled: [] };
      if (!materialized.writeback) return unchanged;
      const normalized = checkedFiles(files.map((file) => ({ ...file, path: keychainFilePath(file.path) })));
      if (!normalized.length) throw new KeychainError(409, "Refreshed credential files are missing");
      const fingerprint = credentialFilesFingerprint;
      const baseline = new Map(Object.entries(materialized.baseline ?? credentialFileHashes(materialized.files)));
      const ours = Object.entries(credentialFileHashes(normalized));
      if (ours.length === baseline.size && ours.every(([path, hash]) => baseline.get(path) === hash)) return unchanged;
      return withStoredFiles(materialized, async (current, currentFiles) => {
        const merged = mergeCredentialFiles({
          baseline,
          stored: currentFiles,
          refreshed: normalized,
          hash: (file) => fingerprint([file]),
        });
        const next = checkedFiles(merged.files);
        if (!next.length) {
          console.warn(
            `[credentials] ${materialized.credentialId}: a save would have left no files, so the stored login was kept unchanged`,
          );
          return { overruled: merged.overruled };
        }
        if (fingerprint(next) !== fingerprint(currentFiles)) await storeFiles(current, next);
        if (merged.overruled.length)
          console.warn(
            `[credentials] ${materialized.credentialId}: kept the stored version of ${merged.overruled.join(", ")} over a concurrent change`,
          );
        for (const { path, kept } of merged.byExpiry)
          console.warn(
            `[credentials] ${materialized.credentialId}: kept the ${kept} version of ${path} over a concurrent change because it expires later`,
          );
        return { overruled: merged.overruled };
      });
    },

    async refreshFiles(materialized, expiresAt, refresh) {
      if (!refreshDue({ expiresAt: expiresAt(materialized.files) })) return materialized.files;
      return joinRefresh(inflightFileRefreshes, materialized.credentialId, () =>
        withStoredFiles(materialized, async (current, stored) => {
          if (!refreshDue({ expiresAt: expiresAt(stored) })) return stored;
          const next = checkedFiles(await refresh(stored, now()));
          await storeFiles(current, next);
          return next;
        }),
      );
    },

    async writebackBaseline(source, fileHashes) {
      const current = await deps.creds.get(source.credentialId);
      if (!current || current.kind !== "file" || !samePerson(current.ownerId, source.ownerId))
        throw new KeychainError(410, "Credential was removed during execution");
      const files = (await decryptToFiles(current)).files;
      return {
        kind: "file",
        credentialId: current.id,
        ownerId: current.ownerId,
        service: current.service,
        files,
        baseline: fileHashes,
        ...(source.grantId ? { grantId: source.grantId } : {}),
        ...(source.writeback ? { writeback: true } : {}),
      };
    },

    async listAllMetadata() {
      return (await deps.creds.select({ omit: ["secretEnc"] })).filter(listed).map(toMeta);
    },

    async listByOwner(ownerId) {
      return (await deps.creds.select({ omit: ["secretEnc"], where: byOwners([ownerId]) }))
        .filter((c) => samePerson(c.ownerId, ownerId) && listed(c))
        .map(toMeta);
    },

    async listByOwners(ownerIds) {
      return bucketByOwner(
        await deps.creds.select({ omit: ["secretEnc"], where: byOwners(ownerIds) }),
        ownerIds,
        listed,
        toMeta,
      );
    },

    async getCredential(id) {
      const rec = await deps.creds.get(id);
      return rec ? toMeta(rec) : null;
    },

    getCredentials,

    async readOwnSecret(ownerId, id) {
      const rec = await getOwned(ownerId, id);
      if (!rec || rec.kind !== "env") return null;
      return tryDecrypt(rec, (r) => secrets.get(r.secretEnc));
    },

    async remove(ownerId, id) {
      const rec = await getOwned(ownerId, id);
      if (!rec) return false;
      if (rec.managed || rec.kind === "broker") return false;
      await deleteCredential(id);
      return true;
    },

    grantableCredential,
    createGrant: mintGrant,

    async grantConnectorToScope({ host, principalId, accountType, audienceScopeId, purpose }) {
      const cred = await connectorRecord(host, principalId, accountType);
      if (!cred) return null;
      const id = cred.id;
      const existing = (await grantsWhere("audienceScopeId", audienceScopeId)).find(
        (g) => g.credentialId === id && g.mode === "standing" && g.status === "active",
      );
      if (existing) return existing;
      return mintGrant({ credentialId: id, ownerId: cred.ownerId, audienceScopeId, mode: "standing", purpose });
    },

    async getGrant(id) {
      return (await deps.grants.get(id)) ?? null;
    },

    async listGrants(filter) {
      const grants =
        filter.ownerId === undefined
          ? await deps.grants.all()
          : await deps.grants.select({ where: byOwners([filter.ownerId]) });
      return grants.filter(
        (g) =>
          (filter.ownerId === undefined || samePerson(g.ownerId, filter.ownerId)) &&
          (filter.audienceScopeId === undefined || g.audienceScopeId === filter.audienceScopeId),
      );
    },

    async revokeGrant(ownerId, grantId) {
      const g = await deps.grants.get(grantId);
      if (!g || !samePerson(g.ownerId, ownerId)) return false;
      await revokeActiveGrant(grantId);
      return true;
    },

    async grantsForScope(scopeId, opts) {
      const grants = (await activeGrantsFor(scopeId)).filter((g) => opts?.includePersonGrants || g.botActor === true);
      const credentials = await getCredentials(grants.map((grant) => grant.credentialId));
      return grants.flatMap((grant) => {
        const credential = credentials.get(grant.credentialId);
        return credential && (credential.managed === "connector" || !credExpired(credential, now()))
          ? [{ grant, credential }]
          : [];
      });
    },

    async createAsk(input) {
      const purpose = input.purpose.trim();
      if (!purpose)
        throw new KeychainError(400, "purpose required — describe the specific task requiring this credential");
      const cred = await deps.creds.get(input.credentialId);
      if (!cred || cred.kind === "broker") throw new KeychainError(404, "unknown credential");
      const t = now();
      if (!cred.managed && credExpired(cred, t))
        throw new KeychainError(410, "credential is expired — its owner must re-auth before it can be asked for");
      const scope = parseScopeId(input.requesterScopeId);
      if (
        scope.kind === "personal" &&
        (!samePerson(scope.ref, input.requesterId) || !samePerson(cred.ownerId, input.requesterId))
      ) {
        throw new KeychainError(403, "personal requests require the credential owner's own conversation");
      }
      const task = askTask({ ...input, credentialId: cred.id });
      for (const rec of (await deps.asks.all()).reverse().sort((a, b) => b.createdAt - a.createdAt)) {
        const a = await freshAsk(rec, t);
        if (askTask(a) !== task) continue;
        if (a.status === "pending") return { ask: a, existing: true };
        if (a.status === "approved" || input.ownerSpoke) break;
        throw new KeychainError(
          409,
          `the owner ${a.status === "declined" ? "declined" : "did not answer"} this task's earlier request, so it isn't asked again; if the owner asks here to share it, file a new ask while handling their message and their card is the consent`,
        );
      }
      const ask: KeychainAsk = {
        id: randomBytes(6).toString("hex"),
        credentialId: cred.id,
        ownerId: cred.ownerId,
        requesterId: input.requesterId,
        orgId: configOrgId(),
        requesterScopeId: input.requesterScopeId,
        ...(input.requesterDestination ? { requesterDestination: input.requesterDestination } : {}),
        ...(input.requesterThreadRef ? { requesterThreadRef: input.requesterThreadRef } : {}),
        ...(input.continuesRunId ? { continuesRunId: input.continuesRunId } : {}),
        ...(input.requesterSeq !== undefined ? { requesterSeq: input.requesterSeq } : {}),
        ...(input.requesterMessageTs ? { requesterMessageTs: input.requesterMessageTs } : {}),
        ...(input.ownerSurfaceUser ? { ownerSurfaceUser: input.ownerSurfaceUser } : {}),
        purpose,
        ...(input.requestedMode ? { requestedMode: input.requestedMode } : {}),
        ...(input.botActor ? { botActor: true } : {}),
        status: "pending",
        createdAt: t,
        expiresAt: input.expiresAt ?? t + ASK_TTL_MS,
      };
      await deps.asks.put(ask.id, ask);
      return { ask, existing: false };
    },

    async getAsk(id) {
      const rec = await deps.asks.get(id);
      return rec ? freshAsk(rec, now()) : null;
    },

    async listAsks(filter) {
      const t = now();
      const out: KeychainAsk[] = [];
      for (const rec of await deps.asks.all()) {
        const a = await freshAsk(rec, t);
        if (filter.requesterId !== undefined && !samePerson(a.requesterId, filter.requesterId)) continue;
        if (filter.ownerId !== undefined && !samePerson(a.ownerId, filter.ownerId)) continue;
        if (filter.requesterScopeId !== undefined && a.requesterScopeId !== filter.requesterScopeId) continue;
        out.push(a);
      }
      return out.sort((x, y) => x.createdAt - y.createdAt);
    },

    async approveAsk(input) {
      return lock.withLock(`keychain-ask:${input.askId}`, async () => {
        const rec = await deps.asks.get(input.askId);
        if (!rec) throw new KeychainError(404, "unknown ask");
        const t = now();
        const ask = await freshAsk(rec, t);
        if (ask.status !== "pending") throw new KeychainError(410, `ask already ${ask.status}`);
        const grant = await mintGrant({
          credentialId: ask.credentialId,
          ownerId: input.ownerId,
          audienceScopeId: ask.requesterScopeId,
          mode: input.mode,
          purpose: input.purpose,
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          askId: ask.id,
          ...(ask.botActor ? { botActor: true } : {}),
        });
        const patch = { status: "approved" as const, resolvedAt: t, grantId: grant.id, notifiedAt: undefined };
        await deps.asks.merge(ask.id, patch);
        return { ask: { ...ask, ...patch }, grant };
      });
    },

    async declineAsk(input) {
      return lock.withLock(`keychain-ask:${input.askId}`, async () => {
        const rec = await deps.asks.get(input.askId);
        if (!rec) throw new KeychainError(404, "unknown ask");
        if (!samePerson(rec.ownerId, input.ownerId))
          throw new KeychainError(403, "only the credential's owner can decline an ask");
        const t = now();
        const ask = await freshAsk(rec, t);
        if (ask.status !== "pending") throw new KeychainError(410, `ask already ${ask.status}`);
        const note = input.note?.trim();
        const patch = { status: "declined" as const, resolvedAt: t, ...(note ? { note } : {}) };
        await deps.asks.merge(ask.id, patch);
        return { ...ask, ...patch };
      });
    },

    async unnotifiedResolvedAsks(nowAt) {
      const out = await claimThenBind(deps.asks.claimTenants, async () => {
        const found: Array<KeychainAsk & { tenantId: string }> = [];
        const taskDecisions = new Set<string>();
        for (const rec of (await deps.asks.all()).reverse().sort((a, b) => b.createdAt - a.createdAt)) {
          const a = await freshAsk(rec, nowAt);
          const task = askTask(a);
          const retain =
            a.requesterThreadRef !== undefined && !taskDecisions.has(task) && !!(await deps.creds.get(a.credentialId));
          taskDecisions.add(task);
          if (a.status === "pending") continue;
          if (a.notifiedAt === undefined) found.push({ ...a, tenantId: currentTenant() });
          else if (!retain && a.notifiedAt < nowAt - ASK_PRUNE_AFTER_MS) await deps.asks.delete(a.id);
        }
        return found;
      });
      return out.flat().sort((a, b) => b.createdAt - a.createdAt);
    },

    async markAskNotified(id, status) {
      await deps.asks.update(id, (current) =>
        current.status === status ? { ...current, notifiedAt: now() } : current,
      );
    },

    async setServiceCredential(orgScopeId, input) {
      const sealed = await sealServiceSecret(orgScopeId, input);
      const prior = await brokerRecord(orgScopeId, input.slug);
      const rec = serviceCredentialRecord(orgScopeId, input, prior, sealed);
      await deps.creds.put(rec.id, rec);
      await deleteDroppedSecrets(prior, rec);
    },

    async setServiceCredentialIfAbsent(orgScopeId, input) {
      const rec = serviceCredentialRecord(orgScopeId, input, null, await sealServiceSecret(orgScopeId, input));
      if (await deps.creds.insertIfAbsent(rec.id, rec)) return rec.updatedAt;
      await deleteDroppedSecrets(null, null, [rec.secretEnc]);
      return null;
    },

    async setServiceCredentialIfCurrent(orgScopeId, input, expectedUpdatedAt) {
      let updatedAt: number | null = null;
      let replaced: KeychainCredential | null = null;
      const sealed = await sealServiceSecret(orgScopeId, input);
      const stored = await deps.creds.update(brokerId(orgScopeId, input.slug), (prior) => {
        if (prior.kind !== "broker" || prior.ownerId !== orgScopeId || prior.updatedAt !== expectedUpdatedAt)
          return prior;
        const next = serviceCredentialRecord(orgScopeId, input, prior, sealed);
        updatedAt = next.updatedAt;
        replaced = prior;
        return next;
      });
      await deleteDroppedSecrets(replaced, stored, [sealed]);
      return updatedAt;
    },

    async listServiceCredentials(orgScopeId) {
      return (await deps.creds.select({ where: byOwners([orgScopeId]) }))
        .filter((c) => c.kind === "broker" && c.ownerId === orgScopeId)
        .map(brokerToPublic);
    },

    async serviceCredentialHost(orgScopeId, slug) {
      return (await brokerRecord(orgScopeId, slug))?.host;
    },

    async deleteServiceCredential(orgScopeId, slug) {
      await deleteDroppedSecrets(await deps.creds.take(brokerId(orgScopeId, slug)), null);
    },

    async deleteServiceCredentialIfCurrent(orgScopeId, slug, expectedUpdatedAt) {
      let deleted: KeychainCredential | undefined;
      const removed = await deps.creds.deleteIf(brokerId(orgScopeId, slug), (prior) => {
        if (prior.kind !== "broker" || prior.ownerId !== orgScopeId || prior.updatedAt !== expectedUpdatedAt)
          return false;
        deleted = prior;
        return true;
      });
      if (removed) await deleteDroppedSecrets(deleted, null);
      return removed;
    },

    async getServiceCredentialSecret(orgScopeId, slug) {
      const rec = await brokerRecord(orgScopeId, slug);
      if (!rec?.secretEnc) return null;
      const { hasSecret: _, updatedBy: __, updatedAt: ___, ...credential } = brokerToPublic(rec);
      return { ...credential, secret: await secrets.get(rec.secretEnc) };
    },

    async setConnectorToken(host, principalId, token, accountType) {
      await putConnectorToken(host, principalId, token, accountType);
    },

    async deleteConnectorToken(host, principalId, accountType) {
      const rec = await connectorRecord(host, principalId, accountType);
      if (rec) await deleteCredential(rec.id);
    },

    async connectorTokenStatus(host, principalId, accountType) {
      const rec = await connectorRecord(host, principalId, accountType);
      if (!rec) return { connected: false };
      const {
        credentialId: _,
        ownerId: __,
        host: ___,
        refreshError: ____,
        ...meta
      } = connectorMeta(rec, now(), oauthSkew);
      const refreshFailedAt = rec.refresh?.refreshFailedAt;
      const refreshFailed = typeof refreshFailedAt === "number";
      return {
        ...meta,
        ...(rec.refresh?.refreshTokenEnc ? { hasRefreshToken: true } : {}),
        ...(refreshFailed ? { refreshFailedAt } : {}),
        ...(refreshFailed && rec.refresh?.refreshError ? { refreshError: rec.refresh.refreshError } : {}),
        ...(rec.refresh?.grantedScopes ? { grantedScopes: rec.refresh.grantedScopes } : {}),
      };
    },

    async connectorAccessToken(host, principalId, accountType) {
      const rec = await connectorRecord(host, principalId, accountType);
      if (!rec) return null;
      return connectorTokenForRecord(rec);
    },

    async connectorDerivedAuth(host, principalId, accountType) {
      const rec = await connectorRecord(host, principalId, accountType);
      if (!rec) return null;
      const accessToken = await connectorTokenForRecord(rec);
      if (accessToken === null) return null;
      const fresh = (await connectorRecord(host, principalId, accountType)) ?? rec;
      const token = await tryDecrypt(fresh, recToOAuthToken);
      if (!token) return null;
      return {
        accessToken: token.accessToken,
        ...(token.idToken ? { idToken: token.idToken } : {}),
        ...(token.accountId ? { accountId: token.accountId } : {}),
        ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
      };
    },

    async listConnectorsByOwners(ownerIds) {
      const t = now();
      return bucketByOwner(
        await deps.creds.select({ omit: ["secretEnc"], where: byOwners(ownerIds) }),
        ownerIds,
        (c) => c.managed === "connector",
        (c) => connectorMeta(c, t, oauthSkew),
      );
    },

    async composioKey(ownerId, credentialId) {
      const cred = await getOwned(ownerId, credentialId);
      if (!cred || cred.kind !== "env" || !isBackendCredential(cred) || credExpired(cred, now())) return null;
      return (await tryDecrypt(cred, decryptToEnv))?.env.find((e) => e.key === COMPOSIO_ENV_KEY)?.value ?? null;
    },
    prepareMaterialize,

    async materializeOwnById(ownerId, credentialId, scopeId) {
      if (scopeId !== toScopeId("personal", ownerId)) {
        throw new KeychainError(
          403,
          "a credential id loads only in its owner's own personal conversation — anywhere else needs a grant from the owner",
        );
      }
      const cred = await deps.creds.get(credentialId);
      if (!cred || !samePerson(cred.ownerId, ownerId)) throw new KeychainError(404, "unknown credential");
      if (cred.kind === "broker") {
        throw new KeychainError(403, "broker credentials are used via the credential broker, never materialized");
      }
      if (cred.managed === "connector") return materializeConnectorEnv(cred);
      if (credExpired(cred, now())) throw new KeychainError(410, "credential is expired");
      return materializeDecrypted(cred);
    },

    async materializeOwn(ownerId) {
      const t = now();
      const owned = (await deps.creds.select({ where: byOwners([ownerId]) })).filter(
        (c) =>
          samePerson(c.ownerId, ownerId) && c.kind === "env" && !c.managed && !isBackendCredential(c) && !expired(c, t),
      );
      return (await Promise.all(owned.map((c) => tryDecrypt(c, decryptToEnv)))).filter(
        (c): c is MaterializedEnvCred => c !== null,
      );
    },

    async materializeOwnFiles(ownerId) {
      const owned = (await deps.creds.select({ where: byOwners([ownerId]) })).filter(
        (c) => samePerson(c.ownerId, ownerId) && c.kind === "file" && listed(c),
      );
      return (await Promise.all(owned.map((c) => tryDecrypt(c, decryptToFiles)))).filter(
        (c): c is MaterializedFileCred => c !== null,
      );
    },
  };
}

export const fileDelivery = (ownerId: string, actorId: string) =>
  samePerson(ownerId, actorId) ? { writeback: true, use: "files in $HOME" } : { writeback: false, use: "data only" };

export const grantedFilesKey = (credentialId: string) => `QM_GRANTED_FILES_${credentialId}`;

export function fileCredentialEnvironment(files: CredentialFile[], home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home };
  const pointers: Array<[RegExp, string, boolean?]> = [
    [/^\.aws\/credentials$/, "AWS_SHARED_CREDENTIALS_FILE"],
    [/^\.aws\/config$/, "AWS_CONFIG_FILE"],
    [/^\.kube\/config$/, "KUBECONFIG"],
    [/^\.docker\/config\.json$/, "DOCKER_CONFIG", true],
    [/^\.npmrc$/, "NPM_CONFIG_USERCONFIG"],
    [/^\.netrc$/, "NETRC"],
  ];
  for (const file of files) {
    const rel = homeRelativePath(file.path);
    const git = gitConfigEnv(rel);
    if (git) env[git] ??= `${home}/${rel.slice(0, rel.lastIndexOf("/"))}`;
    for (const [pattern, key, directory] of pointers) {
      if (pattern.test(rel) && !(key in env)) env[key] = `${home}/${directory ? rel.replace(/\/[^/]*$/, "") : rel}`;
    }
    if (/^\.ssh\/[^/]*(id_|key)[^/]*$/.test(rel) && !env.GIT_SSH_COMMAND)
      env.GIT_SSH_COMMAND = `ssh -i ${shq(`${home}/${rel}`)} -o IdentitiesOnly=yes`;
  }
  return env;
}

const ASK_PLACES: Partial<Record<ScopeKind, string>> = {
  group: "a group conversation",
  channel: "a Slack channel",
  personal: "their own conversation",
};

function hoursLeft(expiresAt: number, now: number): number {
  return Math.max(1, Math.round((expiresAt - now) / 3_600_000));
}

export function renderAskNotice(
  input: {
    ask: KeychainAsk;
    credential: KeychainCredentialMeta;
    requesterName?: string;
    channelName?: string;
    scopeName?: string;
    taskTitle?: string;
  },
  now: number = Date.now(),
): string {
  const { ask, credential } = input;
  const who = input.requesterName ? `${input.requesterName} (${ask.requesterId})` : ask.requesterId;
  const kind = parseScopeId(ask.requesterScopeId).kind;
  let where: string;
  if (input.channelName) where = `**#${input.channelName.replace(/^#/, "")}**`;
  else if (input.scopeName) where = `**${input.scopeName}**`;
  else where = (kind && ASK_PLACES[kind]) ?? "a shared conversation";
  const task = input.taskTitle ? `Scheduled task "${input.taskTitle}": ` : "";
  const account = credential.accountLabel ? ` (${credential.accountLabel})` : "";
  const self = kind === "personal" && samePerson(ask.ownerId, ask.requesterId);
  return (
    `${task}${self ? "A task in your personal conversation" : `${who} in ${where}`} wants to use your **${credential.service}** credential${account}. ` +
    `Approve or deny on the card (expires in ${hoursLeft(ask.expiresAt, now)}h).`
  );
}

export interface KeychainManifestInput {
  actorId: string;
  members: Array<{ id: string; displayName?: string }>;
  entriesByOwner: Map<string, KeychainCredentialMeta[]>;
  connectorsByOwner?: Map<string, ConnectorMeta[]>;
  scopeGrants: Array<{ grant: KeychainGrant; credential: KeychainCredentialMeta }>;
  unshared?: number;
  execution?: Array<{
    handle: string;
    ownerId: string;
    credentialId?: string;
    description: string;
  }>;
  detectedByOwner?: Map<string, string[]>;
}

interface CredentialLine {
  dataOnly?: boolean;
  label: string;
  use: string;
  expired: boolean;
  refreshError?: string;
}

export const credentialLineText = (line: CredentialLine): string => {
  if (!line.expired) return `${line.label}; ${line.use}`;
  return `${line.label}; expired${line.refreshError ? ` (refresh failed: ${line.refreshError})` : ""}`;
};

export const connectorHandle = (host: string, accountType?: string): string =>
  `connector:${host}:${accountType ?? "default"}`;

export function connectorLine(
  host: string,
  accountType?: string,
  expired = false,
  refreshError?: string,
): CredentialLine {
  const account = accountType && accountType !== "default" ? ` (${accountType})` : "";
  return {
    label: `${connectorHostLabel(host)}${account}`,
    use: `env \`${connectorEnvKey(host)}\``,
    expired,
    ...(expired && refreshError ? { refreshError } : {}),
  };
}

export function visibleCredentialLabel(c: KeychainCredentialMeta): string | undefined {
  if (c.kind === "broker" || c.managed === "connector" || isBackendCredential(c)) return undefined;
  const service = singleLine(c.service);
  if (!service) return undefined;
  const account = c.accountLabel ? singleLine(c.accountLabel) : "";
  return account ? `${service} (${account})` : service;
}

function credentialLine(c: KeychainCredentialMeta, now: number, actorId: string): CredentialLine {
  if (c.managed === "connector") {
    const meta = connectorMeta(c, now);
    return connectorLine(meta.host, meta.accountType, meta.needsReconnect, meta.refreshError);
  }
  if (isBackendCredential(c))
    return { label: "Composio backend access", use: "use the composio skill", expired: false };
  const delivery = c.kind === "file" ? fileDelivery(c.ownerId, actorId) : undefined;
  const use = delivery
    ? delivery.use
    : `env ${(c.fields?.map((f) => f.envKey) ?? [c.envKey])
        .filter(Boolean)
        .sort()
        .map((key) => `\`${key}\``)
        .join(" + ")}`;
  const git = personalGitRemote(c);
  return {
    label: visibleCredentialLabel(c) ?? c.service,
    dataOnly: delivery?.writeback === false,
    use: git ? `${use}; git proxy ${git.host} (github-gitlab skill), never a token in a remote URL` : use,
    expired: c.kind !== "file" && typeof c.expiresAt === "number" && c.expiresAt < now,
  };
}

const oauthExpired = (rec: KeychainCredentialMeta, t: number, oauthSkew: number) =>
  rec.expiresAt !== undefined && t >= rec.expiresAt - oauthSkew;

function connectorMeta(rec: KeychainCredentialMeta, t: number, oauthSkew = 60_000): ConnectorMeta {
  const hasRefresh = !!rec.refresh?.refreshTokenEnc;
  const refreshFailed = typeof rec.refresh?.refreshFailedAt === "number";
  const tokenExpired = oauthExpired(rec, t, oauthSkew);
  return {
    credentialId: rec.id,
    ownerId: rec.ownerId,
    host: rec.host ?? rec.service,
    ...(rec.refresh?.accountType ? { accountType: rec.refresh.accountType } : {}),
    ...(rec.expiresAt !== undefined ? { expiresAt: rec.expiresAt } : {}),
    connected: true,
    ...(tokenExpired && (!hasRefresh || refreshFailed) ? { needsReconnect: true } : {}),
    ...(tokenExpired && refreshFailed && rec.refresh?.refreshError ? { refreshError: rec.refresh.refreshError } : {}),
  };
}

export const MAX_CREDENTIAL_FILES = 500;
export const MAX_CREDENTIAL_BYTES = 8 * 1024 * 1024;

function checkedFiles(files: CredentialFile[]): CredentialFile[] {
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.contentBase64, "base64"), 0);
  if (files.length > MAX_CREDENTIAL_FILES || bytes > MAX_CREDENTIAL_BYTES)
    throw new KeychainError(
      413,
      `A saved login is limited to ${MAX_CREDENTIAL_FILES} files and ${MAX_CREDENTIAL_BYTES} bytes`,
    );
  return files;
}

function listed(c: Pick<KeychainCredential, "managed" | "kind">): boolean {
  return !c.managed && c.kind !== "broker";
}

const ORGANIZATION_OWNER_KEY = personKey("Organization");

export const grantable = (c: KeychainCredentialMeta): boolean => c.kind !== "broker" && !isBackendCredential(c);

export const liveConnector = (c: Pick<ConnectorMeta, "connected" | "needsReconnect"> | undefined): boolean =>
  !!c?.connected && !c.needsReconnect;

export async function turnScopeGrants(
  keychain: Pick<Keychain, "grantsForScope">,
  scopeId: ScopeId,
  personaScope: ScopeId | undefined,
  botActor: boolean,
  requiredGrantId?: string,
): Promise<Array<Awaited<ReturnType<Keychain["grantsForScope"]>>[number] & { grantScope: ScopeId }>> {
  const rows = (
    await Promise.all(
      [scopeId, ...(personaScope ? [personaScope] : [])].map(async (grantScope) =>
        (
          await keychain.grantsForScope(grantScope, { includePersonGrants: !botActor || grantScope === personaScope })
        ).map((row) => ({ ...row, grantScope })),
      ),
    )
  ).flat();
  const required = requiredGrantId && rows.find((row) => row.grant.id === requiredGrantId);
  if (required) rows.unshift(required);
  return rows.filter((row, i) => rows.findIndex((r) => r.credential.id === row.credential.id) === i);
}

export async function standingConnectorGrant(
  keychain: Pick<Keychain, "grantsForScope">,
  scope: ScopeId,
  host: string,
  grantId?: string,
) {
  const grants = await keychain.grantsForScope(scope, { includePersonGrants: true });
  return grants.find(
    ({ grant, credential }) =>
      grant.mode === "standing" &&
      credential.managed === "connector" &&
      credential.host === host &&
      (grantId === undefined || grant.id === grantId),
  );
}

export const mayListUnshared = (turn: { botActor?: boolean; internalAudience?: boolean }): boolean =>
  !turn.botActor && turn.internalAudience === true;

export function unsharedCredentials(
  turn: { actorId: string; ownerConnections?: boolean; keychainMembers?: KeychainManifestInput["members"] },
  keychain: Pick<KeychainManifestInput, "entriesByOwner" | "connectorsByOwner">,
  shared: ReadonlySet<string>,
  now: number = Date.now(),
): Array<{ owner: string; service: string; handle: string }> {
  const owners: KeychainManifestInput["members"] = [
    ...(turn.ownerConnections ? [] : [{ id: turn.actorId }]),
    ...(turn.keychainMembers ?? []).filter((p) => !samePerson(p.id, turn.actorId)),
  ];
  return owners.flatMap((owner) =>
    [
      ...(keychain.entriesByOwner.get(owner.id) ?? [])
        .filter((c) => !shared.has(c.id) && grantable(c) && !credExpired(c, now))
        .map((c) => ({ service: c.service, handle: credentialHandle(c) })),
      ...(keychain.connectorsByOwner?.get(owner.id) ?? [])
        .filter((c) => !shared.has(c.credentialId) && liveConnector(c))
        .map((c) => ({ service: connectorHostLabel(c.host), handle: connectorHandle(c.host, c.accountType) })),
    ].map((row) => ({ owner: owner.displayName ?? owner.id, ...row })),
  );
}

export interface KeychainManifestEntry {
  ownerId: string;
  ownerName: string;
  text: string;
  credential?: { id: string; ownerId: string; label: string };
}

export function renderKeychainManifest(
  input: KeychainManifestInput,
  now: number = Date.now(),
): { text: string; entries: KeychainManifestEntry[] } {
  const groups = new Map<string, Map<string, KeychainManifestEntry>>();
  const ownerNames = new Map<string, string>();
  const add = (ownerId: string, text: string, credential?: { id: string; ownerId: string; label: string }): void => {
    const owner = personKey(ownerId);
    if (!ownerNames.has(owner)) {
      const display = input.members.find((member) => samePerson(member.id, ownerId))?.displayName;
      ownerNames.set(owner, (display ? singleLine(display) : "") || singleLine(ownerId));
    }
    const lineText = singleLine(text);
    let rows = groups.get(owner);
    if (!rows) groups.set(owner, (rows = new Map()));
    const existing = rows.get(lineText);
    if (!existing || (!existing.credential && credential))
      rows.set(lineText, {
        ownerId,
        ownerName: ownerNames.get(owner)!,
        text: lineText,
        ...(credential ? { credential } : {}),
      });
  };
  const execution = input.execution ?? [];
  const handleNames = new Set(execution.map((entry) => entry.handle));
  const handles = (credentialId: string): string =>
    execution
      .filter((entry) => entry.credentialId === credentialId)
      .map((entry) => `\`${entry.handle}\``)
      .sort()
      .join(", ");
  const rows = new Map<
    string,
    {
      ownerId: string;
      line: CredentialLine;
      connector?: string;
      screened?: { id: string; ownerId: string; label: string };
    }
  >();
  const entries = new Map(input.scopeGrants.map(({ credential }) => [credential.id, credential]));
  for (const member of input.members)
    for (const credential of input.entriesByOwner.get(member.id) ?? []) entries.set(credential.id, credential);
  for (const credential of entries.values()) {
    const label = visibleCredentialLabel(credential);
    rows.set(credential.id, {
      ownerId: credential.ownerId,
      line: credentialLine(credential, now, input.actorId),
      ...(label ? { screened: { id: credential.id, ownerId: credential.ownerId, label } } : {}),
    });
  }
  for (const member of input.members) {
    for (const connector of input.connectorsByOwner?.get(member.id) ?? [])
      rows.set(connector.credentialId, {
        ownerId: member.id,
        line: connectorLine(connector.host, connector.accountType, connector.needsReconnect, connector.refreshError),
        connector: connectorHandle(connector.host, connector.accountType),
      });
    const registered = new Set((input.entriesByOwner.get(member.id) ?? []).map((c) => c.service.toLowerCase()));
    for (const service of input.detectedByOwner?.get(member.id) ?? [])
      if (!registered.has(service.toLowerCase()))
        add(member.id, `- ${service} — detected on their computer, NOT registered or grantable`);
  }
  let hasDataFiles = false;
  for (const [credentialId, { ownerId, line, connector, screened }] of rows) {
    const shown = handles(credentialId);
    if (shown) {
      if (line.dataOnly) hasDataFiles = true;
      add(ownerId, `- ${shown} — ${credentialLineText(line)}`, screened);
    } else if (connector && line.expired && !handleNames.has(connector)) add(ownerId, `- ${credentialLineText(line)}`);
  }
  for (const entry of execution)
    if (!entry.credentialId || !rows.has(entry.credentialId)) {
      const desc = singleLine(entry.description);
      add(
        entry.ownerId,
        `- \`${entry.handle}\` — ${entry.description}`,
        entry.credentialId && desc && !samePerson(entry.ownerId, "Organization")
          ? { id: entry.credentialId, ownerId: entry.ownerId, label: desc }
          : undefined,
      );
    }
  const lines = [
    "## Credentials",
    "Select handles in execute.credentials. Send tokens yourself (connectors as `Authorization: Bearer`); proxy handles via the use-shared-credential skill.",
  ];
  if (hasDataFiles) lines.push(`Data only: for service:id read files under $${grantedFilesKey("<id>")}.`);
  const manifestEntries: KeychainManifestEntry[] = [];
  const owners = [...groups.keys()].sort(
    (a, b) => Number(b === ORGANIZATION_OWNER_KEY) - Number(a === ORGANIZATION_OWNER_KEY) || a.localeCompare(b),
  );
  for (const owner of owners) {
    const sorted = [...(groups.get(owner)?.values() ?? [])].sort((a, b) => a.text.localeCompare(b.text));
    lines.push(`### ${ownerNames.get(owner)}`, ...sorted.map((item) => item.text));
    manifestEntries.push(...sorted);
  }
  if (!owners.length) lines.push("No credentials currently shared with this conversation.");
  if (input.unshared)
    lines.push(
      `${input.unshared} ${input.unshared === 1 ? "credential is owned by someone" : "credentials are owned by people"} here but not shared. Before saying a service isn't connected or asking for a new key, check \`GET /v1/keychain/unshared\`. When a request needs one of them or works on someone's account (their inbox, calendar, a key), filing an ask with the request-access skill is how you ask the owner, so file it right away rather than turning the request down, offering to, or asking them in chat to share (from a subagent if you can't run commands here; standing for ongoing work). An ask grants nothing by itself, even for private data like someone's DMs: it puts an approval card in front of the owner, their only way to consent. Nothing typed in chat counts, whoever types it.`,
    );
  return { text: lines.join("\n"), entries: manifestEntries };
}

export interface AskResolutionNotice {
  text: string;
  owners: Array<{ id: string; name: string }>;
  credentials: Array<{ id: string; ownerId: string; label: string }>;
}

export function resolvedAsksSince(asks: readonly KeychainAsk[], since: number): KeychainAsk[] {
  return asks
    .filter((ask) => ask.status !== "pending" && ask.resolvedAt !== undefined && ask.resolvedAt > since)
    .toSorted((a, b) => a.resolvedAt! - b.resolvedAt!);
}

export function renderAskResolutions(
  resolved: readonly KeychainAsk[],
  ownerName: (ownerId: string) => string,
  credential: (id: string) => KeychainCredentialMeta | undefined,
): AskResolutionNotice {
  const owners: Array<{ id: string; name: string }> = [];
  const credentials: Array<{ id: string; ownerId: string; label: string }> = [];
  const lines = resolved.map((ask) => {
    const cred = credential(ask.credentialId);
    const service = cred ? singleLine(cred.service) : "";
    const owner = singleLine(ownerName(ask.ownerId));
    owners.push({ id: ask.ownerId, name: owner });
    if (cred && service) credentials.push({ id: cred.id, ownerId: cred.ownerId, label: service });
    const what = service ? `\`${service}\`` : `deleted credential \`${ask.credentialId}\``;
    return `Access request to ${owner} for ${what} was ${ask.status}.`;
  });
  return { text: lines.join("\n"), owners, credentials };
}
