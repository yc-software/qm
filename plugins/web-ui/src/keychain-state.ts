import { CONNECTOR_LABELS } from "./connector-link.ts";

export interface KeychainProvider {
  mcpLabel?: string;
  connected?: boolean;
  needsReconnect?: boolean;
  refreshError?: string;
  available?: boolean;
  hosts?: Array<{ host?: string } | string>;
}

export interface KeychainCredential {
  id: string;
  service: string;
  kind?: string;
  envKey?: string;
  fields?: Array<{ envKey: string }>;
  targets?: string[];
  accountLabel?: string;
  credentialHandle?: string;
  expiresAt?: number;
  createdAt?: number;
}

interface KeychainConnectorCredential {
  credentialId: string;
  host: string;
  accountType?: string;
}

interface KeychainGrant {
  id: string;
  credentialId: string;
  audienceScopeId: string;
  mode: "once" | "standing";
  purpose: string;
  status: string;
  expiresAt?: number;
}

interface KeychainAsk {
  id: string;
  credentialId: string;
  requesterScopeId: string;
  purpose: string;
  requestedMode?: "once" | "standing";
  expiresAt: number;
}

export interface KeychainData {
  providers: Record<string, KeychainProvider>;
  credentials: KeychainCredential[];
  connectorCredentials: KeychainConnectorCredential[];
  grants: KeychainGrant[];
  asks: KeychainAsk[];
  scopeNames: Record<string, string>;
}

export interface KeychainAccess {
  grantId: string;
  audience: string;
  purpose: string;
  once: boolean;
  expiresAt?: number;
  via?: string;
}

export interface KeychainRequest {
  audience: string;
  purpose: string;
  once: boolean;
  expiresAt: number;
}

type KeychainItemState = "reconnect" | "expired" | "connected" | "stored" | "available";

export interface KeychainItem {
  id: string;
  account: boolean;
  name: string;
  detail: string;
  code: string;
  state: KeychainItemState;
  connectable: boolean;
  access: KeychainAccess[];
  requests: KeychainRequest[];
  credential?: KeychainCredential;
  refreshError?: string;
}

export interface KeychainGrantState {
  credentialId: string;
  status: string;
  expiresAt?: number;
}

export interface KeychainCredentialState {
  id: string;
  kind?: string;
  expiresAt?: number;
}

export function isExpiredCredential(credential: KeychainCredentialState, at = Date.now()): boolean {
  return (
    credential.kind !== "file" &&
    credential.kind !== "connector" &&
    credential.expiresAt !== undefined &&
    credential.expiresAt < at
  );
}

export function isActiveGrant(
  grant: KeychainGrantState,
  credential: KeychainCredentialState | undefined,
  at = Date.now(),
): boolean {
  return (
    credential !== undefined &&
    !isExpiredCredential(credential, at) &&
    grant.status === "active" &&
    (grant.expiresAt === undefined || grant.expiresAt > at)
  );
}

export interface KeychainMutation {
  token: symbol;
  epoch: number;
}

export class KeychainOperations {
  private latestLoad = 0;
  private epoch = 0;
  private mutation: symbol | null = null;
  private dropEpoch: number | null = null;

  reset(): void {
    this.latestLoad++;
    this.epoch++;
    this.mutation = null;
    this.dropEpoch = null;
  }

  beginLoad(): number {
    return ++this.latestLoad;
  }

  isCurrentLoad(load: number): boolean {
    return load === this.latestLoad;
  }

  isCurrentEpoch(epoch: number): boolean {
    return epoch === this.epoch;
  }

  captureEpoch(): number {
    return this.epoch;
  }

  beginMutation(): KeychainMutation | null {
    if (this.mutation) return null;
    const token = Symbol();
    this.mutation = token;
    return { token, epoch: this.epoch };
  }

  finishMutation(operation: KeychainMutation): boolean {
    if (!this.isCurrentEpoch(operation.epoch) || this.mutation !== operation.token) return false;
    this.mutation = null;
    return true;
  }

  beginDrop(): number | null {
    if (this.dropEpoch !== null) return null;
    this.dropEpoch = this.epoch;
    return this.epoch;
  }

  finishDrop(epoch: number): void {
    if (this.isCurrentEpoch(epoch) && this.dropEpoch === epoch) this.dropEpoch = null;
  }

  get dropInFlight(): boolean {
    return this.dropEpoch !== null;
  }

  get mutationInFlight(): boolean {
    return this.mutation !== null;
  }
}

export function connectorName(id: string, provider?: KeychainProvider): string {
  return CONNECTOR_LABELS[id]?.name ?? provider?.mcpLabel ?? id;
}

function scopeLabel(scope: string, names: Record<string, string>): string {
  const resolved = names[scope];
  if (resolved) return resolved;
  const [kind, ...rest] = scope.split(":");
  const ref = rest.join(":");
  switch (kind) {
    case "personal":
      return ref || "a personal DM";
    case "channel":
      return ref ? `a Slack channel (${ref})` : "a Slack channel";
    case "group":
      return "a group DM";
    case "team":
      return ref ? `a team (${ref})` : "a team";
    case "org":
      return "the whole org";
    default:
      return scope;
  }
}

export function credentialKeys(credential: KeychainCredential): string[] {
  return credential.fields?.map((field) => field.envKey) ?? (credential.envKey ? [credential.envKey] : []);
}

function credentialCode(credential: KeychainCredential): string {
  const keys = credentialKeys(credential);
  const [first, ...more] = keys.length ? keys : (credential.targets ?? []);
  if (!first) return "";
  return more.length ? `${first} +${more.length}` : first;
}

function providerHosts(provider: KeychainProvider): Set<string> {
  return new Set(
    (provider.hosts ?? [])
      .map((entry) => (typeof entry === "string" ? entry : entry.host))
      .filter((host): host is string => Boolean(host)),
  );
}

const STATE_ORDER: KeychainItemState[] = ["reconnect", "expired", "connected", "stored", "available"];

export function keychainItems(data: KeychainData, at = Date.now()): KeychainItem[] {
  const access = (credentialIds: Map<string, string | undefined>, live: KeychainCredentialState): KeychainAccess[] =>
    data.grants
      .filter((grant) => credentialIds.has(grant.credentialId) && isActiveGrant(grant, live, at))
      .map((grant) => ({
        grantId: grant.id,
        audience: scopeLabel(grant.audienceScopeId, data.scopeNames),
        purpose: grant.purpose,
        once: grant.mode === "once",
        expiresAt: grant.expiresAt,
        via: credentialIds.get(grant.credentialId),
      }))
      .sort((a, b) => a.audience.localeCompare(b.audience));
  const requests = (credentialIds: Map<string, string | undefined>): KeychainRequest[] =>
    data.asks
      .filter((ask) => credentialIds.has(ask.credentialId))
      .map((ask) => ({
        audience: scopeLabel(ask.requesterScopeId, data.scopeNames),
        purpose: ask.purpose,
        once: ask.requestedMode === "once",
        expiresAt: ask.expiresAt,
      }));
  const accounts = Object.entries(data.providers).map(([id, provider]): KeychainItem => {
    const hosts = providerHosts(provider);
    const linked = data.connectorCredentials.filter((credential) => hosts.has(credential.host));
    const several = new Set(linked.map((credential) => credential.host)).size > 1;
    const ids = new Map(
      linked.map((credential) => [
        credential.credentialId,
        [several ? credential.host : "", credential.accountType === "default" ? "" : credential.accountType]
          .filter(Boolean)
          .join(" · ") || undefined,
      ]),
    );
    let state: KeychainItemState = "available";
    if (provider.needsReconnect) state = "reconnect";
    else if (provider.connected) state = "connected";
    return {
      id,
      account: true,
      name: connectorName(id, provider),
      detail: CONNECTOR_LABELS[id]?.hosts ?? [...hosts].join(", "),
      code: "",
      state,
      connectable: Boolean(provider.available),
      access: access(ids, { id, kind: "connector" }),
      requests: requests(ids),
      refreshError: provider.refreshError,
    };
  });
  const credentials = data.credentials.map((credential): KeychainItem => {
    const ids = new Map([[credential.id, undefined]]);
    return {
      id: credential.id,
      account: false,
      name: credential.service,
      detail: credential.accountLabel ?? "",
      code: credentialCode(credential),
      state: isExpiredCredential(credential, at) ? "expired" : "stored",
      connectable: false,
      access: access(ids, credential),
      requests: requests(ids),
      credential,
    };
  });
  return [...accounts, ...credentials].sort(
    (a, b) =>
      STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) ||
      Number(b.requests.length > 0) - Number(a.requests.length > 0) ||
      a.name.localeCompare(b.name),
  );
}

export function hasPage(item: KeychainItem): boolean {
  return item.state !== "available" || item.access.length > 0 || item.requests.length > 0;
}

export function keychainAudiences(item: KeychainItem, query = ""): string[] {
  const names = [...new Set(item.access.map((entry) => entry.audience))];
  if (!query) return names;
  return names.sort((a, b) => Number(b.toLowerCase().includes(query)) - Number(a.toLowerCase().includes(query)));
}

export function keychainMatches(item: KeychainItem, query: string): boolean {
  const texts = [
    item.name,
    item.detail,
    item.code,
    ...[...item.access, ...item.requests].map((entry) => entry.audience),
  ];
  return !query || texts.some((text) => text.toLowerCase().includes(query));
}
