import type { CommandPolicy, EgressPolicy, ScopeId } from "../types.ts";
import { scopeId } from "../types.ts";
import { defaultOrgPolicy } from "../policy/command-policy.ts";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DurableMap } from "../persistence/durable-map.ts";
import { createKeyedQueue } from "../util/async.ts";
import { perTenant, tenantListeners } from "../tenants/cache.ts";
import DataLoader from "dataloader";
import { composeSecurityPosture, type SecurityPosture } from "../security/security-posture.ts";
import { composeSharingPostures, type SharingPosture } from "./sharing-posture.ts";
import type { ApprovalGrantModes } from "../types.ts";
import type { SpendLimit } from "../ratelimit/spend-limits.ts";
import type { ActivitySeeds } from "../../plugins/chassis/src/suggested-activities.ts";
import {
  deriveConnectorKey,
  toPublicConnectorClient,
  type StoredConnectorClient,
  type ConnectorClientInput,
  type PublicConnectorClient,
  type DecryptedConnectorClient,
} from "../connectors/connector-client-store.ts";
import {
  createEncryptedSecretStore,
  deleteReplacedSecrets,
  type SecretStoreFactory,
} from "../credentials/secret-store.ts";

export interface PersistedSoul {
  scopeId: ScopeId;
  content: string;
  version: number;
  updatedAt?: number;
  updatedBy?: string;
  history?: PersistedSoulRevision[];
  mutationId?: string;
}
export interface PersistedSoulRevision {
  scopeId: ScopeId;
  content: string;
  version: number;
  updatedAt: number;
  updatedBy?: string;
  sessionId?: string;
}
type SoulSnapshot = PersistedSoul | null;
type ScopedRow<K extends string, V> = { scopeId: ScopeId } & Record<K, V>;
export type PersistedSecurityPosture = ScopedRow<"posture", SecurityPosture>;
export type PersistedSharingPosture = ScopedRow<"posture", SharingPosture>;
export type PersistedApprovalGrantModes = ScopedRow<"modes", ApprovalGrantModes>;
export type PersistedEgressPolicy = ScopedRow<"policy", EgressPolicy>;
export type ModelAccount = "company" | "personal" | "anthropic" | "openai";

interface PersistedModelAccount extends PersistedScopedFlag {
  provider?: "anthropic" | "openai";
}

export type PersistedScopedFlag = ScopedRow<"on", boolean>;
export interface PersistedBaseModel {
  scopeId: ScopeId;
  embeddingModelId?: string;
  compactionKeepPercent?: number;
  historyBudgetTokens?: number;
  modelId?: string;
  cronRuntime?: RuntimeSelection;
  subagentRuntime?: RuntimeSelection;
  fallbackRuntime?: RuntimeSelection;
  appEditRuntime?: RuntimeSelection;
  orgRevision?: number;
  revision?: number;
  effortLevel?: string;
  fastMode?: boolean;
}
type RuntimePurpose = "cron" | "subagent" | "fallback" | "appEdit";
const ORG_MODEL_FIELDS = [
  "embeddingModelId",
  "compactionKeepPercent",
  "historyBudgetTokens",
  "cronRuntime",
  "subagentRuntime",
  "fallbackRuntime",
  "appEditRuntime",
] as const satisfies readonly (keyof PersistedBaseModel)[];
export type TurnRuntimePurpose = RuntimePurpose | "infrequentCron";

interface RuntimeSelection {
  modelId: string;
  effortLevel?: string;
  fastMode?: boolean;
}
interface ScopedRuntimeSelection extends RuntimeSelection {
  orgRevision: number;
  revision?: number;
}
interface PersistedSlackEmojiCatalog {
  scopeId: ScopeId;
  emoji: Record<string, string>;
  updatedAt: number;
}

export interface OrgBranding {
  accent?: string;
  mark?: string;
  markUrl?: string;
  selfLabel?: string;
  orgName?: string;
  supportSlackUrl?: string;
}
export interface PersistedDeploymentIdentity {
  orgId: string;
}
export type CompactionSettings = { keepPercent: number | null; historyBudgetTokens: number | null };

const compactionSettingsOf = (row: PersistedBaseModel | null | undefined): CompactionSettings => ({
  keepPercent: row?.compactionKeepPercent ?? null,
  historyBudgetTokens: row?.historyBudgetTokens ?? null,
});

export interface ScopedConfigStore {
  refreshSecurity(ids: ScopeId[]): Promise<void>;
  getSoul(id: ScopeId): string | null;
  setSoul(id: ScopeId, content: string, updatedBy?: string, sessionId?: string): Promise<number>;
  setSoulIfVersion(
    id: ScopeId,
    expectedVersion: number,
    content: string,
    updatedBy?: string,
    sessionId?: string,
  ): Promise<number | null>;
  soulVersion(id: ScopeId): number;
  soulHistory(id: ScopeId): PersistedSoulRevision[];
  captureSoulSnapshot(id: ScopeId): Promise<SoulSnapshot>;
  restoreSoulCacheSnapshot(id: ScopeId, snapshot: SoulSnapshot): void;
  getCommandPolicy(id: ScopeId): CommandPolicy | null;
  setCommandPolicy(id: ScopeId, policy: CommandPolicy): Promise<void>;
  getSecurityPostureDurable(id: ScopeId): Promise<SecurityPosture>;
  setSecurityPosture(id: ScopeId, posture: SecurityPosture): Promise<void>;
  getSharingPostureDurable(id: ScopeId): Promise<SharingPosture>;
  getSharingPostureOwnDurable(id: ScopeId): Promise<SharingPosture | null>;
  resolveSharingPostureDurable(personalId: ScopeId, targetId: ScopeId): Promise<SharingPosture>;
  resolveSharingPosturesDurable(
    personalId: ScopeId,
    targetIds: readonly ScopeId[],
  ): Promise<Map<ScopeId, SharingPosture>>;
  setSharingPosture(id: ScopeId, posture: SharingPosture): Promise<void>;
  clearSharingPosture(id: ScopeId): Promise<void>;
  getApprovalGrantModesDurable(id: ScopeId): Promise<ApprovalGrantModes>;
  setApprovalGrantModes(id: ScopeId, modes: ApprovalGrantModes): Promise<void>;
  getEgress(id: ScopeId): EgressPolicy | null;
  setEgress(id: ScopeId, policy: EgressPolicy): Promise<void>;
  setExternalSlackParticipants(id: ScopeId, on: boolean): Promise<void>;
  getExternalSlackParticipantsDurable(id: ScopeId): Promise<boolean>;
  getChannelHeaderPin(id: ScopeId): boolean;
  setChannelHeaderPin(id: ScopeId, on: boolean | null): Promise<void>;
  getChannelHeaderPinDurable(id: ScopeId): Promise<boolean>;
  getChannelHeaderPinOverrideDurable(id: ScopeId): Promise<boolean | null>;
  getChannelHeaderPinDefaultDurable(): Promise<boolean>;
  onChannelHeaderPinChanged(listener: (id: ScopeId) => void): void;
  getPurposeRuntime(purpose: RuntimePurpose): RuntimeSelection | undefined;
  getPurposeRuntimeDurable(purpose: TurnRuntimePurpose): Promise<RuntimeSelection | undefined>;
  setPurposeRuntime(purpose: RuntimePurpose, selection: RuntimeSelection): Promise<void>;
  clearPurposeRuntime(purpose: RuntimePurpose): Promise<void>;
  getBaseModel(id: ScopeId): string | null;
  setBaseModel(id: ScopeId, modelId: string | null): Promise<void>;
  getRuntimeSelection(id: ScopeId): ScopedRuntimeSelection | null;
  setRuntimeSelection(id: ScopeId, selection: RuntimeSelection | null): Promise<void>;
  acknowledgeRuntimeSelection(id: ScopeId): Promise<void>;
  getRuntimeSelectionDurable(id: ScopeId): Promise<ScopedRuntimeSelection | null>;
  onRuntimeSelectionChanged(listener: (id: ScopeId) => void): void;
  getOrgAmbient(): boolean;
  setOrgAmbient(on: boolean): Promise<void>;
  getOrgAmbientDurable(): Promise<boolean>;
  getInteractiveFastMode(): boolean;
  setInteractiveFastMode(on: boolean): Promise<void>;
  getInteractiveFastModeDurable(): Promise<boolean>;
  getIndividualModelAuth(): boolean;
  setIndividualModelAuth(on: boolean): Promise<void>;
  getIndividualModelAuthDurable(principalId?: string): Promise<boolean>;
  setPersonalModelAuth(principalId: string, on: boolean, provider?: "anthropic" | "openai"): Promise<void>;
  getModelAccountDurable(principalId: string): Promise<ModelAccount>;
  getBaseModelOwnDurable(id: ScopeId): Promise<string | null>;
  getWebuiModels(id: ScopeId): string[] | null;
  setWebuiModels(id: ScopeId, ids: string[] | null): Promise<void>;
  getBaseModelDurable(id: ScopeId): Promise<string | null>;
  getWebuiModelsDurable(id: ScopeId): Promise<string[] | null>;
  getAckEmoji(id: ScopeId): string[] | null;
  setAckEmoji(id: ScopeId, names: string[] | null): Promise<void>;
  getAckEmojiDurable(id: ScopeId): Promise<string[] | null>;
  setSlackEmojiCatalog(id: ScopeId, emoji: Record<string, string>): Promise<void>;
  getSlackEmojiCatalogDurable(id: ScopeId): Promise<PersistedSlackEmojiCatalog | null>;
  getBranding(id: ScopeId): OrgBranding | null;
  setBranding(id: ScopeId, branding: OrgBranding | null): Promise<void>;
  getBrandingDurable(id: ScopeId): Promise<OrgBranding | null>;
  getActivitySeeds(id: ScopeId): Promise<ActivitySeeds | null>;
  setActivitySeeds(id: ScopeId, seeds: ActivitySeeds | null): Promise<void>;
  getSpendLimitDurable(id: ScopeId): Promise<SpendLimit | null>;
  setSpendLimit(id: ScopeId, limit: SpendLimit | null): Promise<void>;
  getBrowseMaxSteps(id: ScopeId): number | null;
  setBrowseMaxSteps(id: ScopeId, steps: number | null): Promise<void>;
  getCompactionSettings(): CompactionSettings;
  getCompactionSettingsDurable(): Promise<CompactionSettings>;
  setCompactionKeepPercent(percent: number | null): Promise<void>;
  setHistoryBudgetTokens(tokens: number | null): Promise<void>;
  getEmbeddingModelDurable(): Promise<string | null>;
  setEmbeddingModel(modelId: string | null): Promise<void>;
  setConnectorClient(id: ScopeId, provider: string, input: ConnectorClientInput): Promise<void>;
  listConnectorClients(id: ScopeId): Promise<PublicConnectorClient[]>;
  deleteConnectorClient(id: ScopeId, provider: string): Promise<void>;
  getConnectorClientSecret(id: ScopeId, provider: string): Promise<DecryptedConnectorClient | null>;
  refreshScope(id: ScopeId): Promise<void>;
  hydrate?(): Promise<void>;
}

export interface ConfigStoreMaps {
  connectorClients?: DurableMap<StoredConnectorClient>;
  souls?: DurableMap<PersistedSoul>;
  soulHistory?: DurableMap<PersistedSoulRevision>;
  commandPolicies?: DurableMap<ScopedRow<"policy", CommandPolicy>>;
  securityPostures?: DurableMap<PersistedSecurityPosture>;
  sharingPostures?: DurableMap<PersistedSharingPosture>;
  approvalGrantModes?: DurableMap<PersistedApprovalGrantModes>;
  egressPolicies?: DurableMap<PersistedEgressPolicy>;
  externalSlackParticipants?: DurableMap<PersistedScopedFlag>;
  channelHeaderPin?: DurableMap<PersistedScopedFlag>;
  baseModels?: DurableMap<PersistedBaseModel>;
  orgAmbient?: DurableMap<PersistedScopedFlag>;
  interactiveFastMode?: DurableMap<PersistedScopedFlag>;
  individualModelAuth?: DurableMap<PersistedModelAccount>;
  webuiModels?: DurableMap<ScopedRow<"ids", string[]>>;
  ackEmoji?: DurableMap<ScopedRow<"names", string[]>>;
  slackEmojiCatalog?: DurableMap<PersistedSlackEmojiCatalog>;
  branding?: DurableMap<ScopedRow<"branding", OrgBranding>>;
  activitySeeds?: DurableMap<ScopedRow<"seeds", ActivitySeeds>>;
  browseMaxSteps?: DurableMap<ScopedRow<"steps", number>>;
  spendLimits?: DurableMap<ScopedRow<"limit", SpendLimit>>;
  deploymentIdentity?: DurableMap<PersistedDeploymentIdentity>;
}

const CONFIG_STORE_TABLES: Record<keyof ConfigStoreMaps, string> = {
  connectorClients: "connector_clients",
  souls: "soul_configs",
  soulHistory: "soul_history",
  commandPolicies: "command_policies",
  securityPostures: "security_postures",
  sharingPostures: "sharing_postures",
  approvalGrantModes: "approval_grant_modes",
  egressPolicies: "egress_policies",
  externalSlackParticipants: "external_slack_participants_flag",
  channelHeaderPin: "channel_header_pin_flag",
  baseModels: "base_model_configs",
  orgAmbient: "org_ambient_flag",
  interactiveFastMode: "interactive_fast_mode_flag",
  individualModelAuth: "individual_model_auth_flag",
  webuiModels: "webui_model_configs",
  ackEmoji: "ack_emoji",
  slackEmojiCatalog: "slack_emoji_catalog",
  branding: "branding_configs",
  activitySeeds: "activity_seeds_configs",
  browseMaxSteps: "browse_max_steps_configs",
  spendLimits: "spend_limit_configs",
  deploymentIdentity: "deployment_identity",
};

const scopedRows = <R>(store: DurableMap<R>) =>
  new DataLoader<ScopeId, R | null>(
    async (ids) => {
      const rows = new Map((await store.getMany(ids)).map((row) => [(row as { scopeId: ScopeId }).scopeId, row]));
      return ids.map((id) => rows.get(id) ?? null);
    },
    { cache: false },
  );

export const configStoreMaps = (map: (table: string) => DurableMap<never>): Required<ConfigStoreMaps> =>
  Object.fromEntries(
    Object.entries(CONFIG_STORE_TABLES).map(([key, table]) => [key, map(table)]),
  ) as unknown as Required<ConfigStoreMaps>;

export function createConfigStore(
  orgId: string,
  opts: Required<ConfigStoreMaps> & {
    connectorSecretKey?: Buffer | string;
    secrets?: SecretStoreFactory;
    defaultSecurityPosture?: SecurityPosture;
    defaultSharingPosture?: SharingPosture;
  },
): ScopedConfigStore {
  const tenantState = perTenant<{
    souls: Map<ScopeId, { content: string; version: number }>;
    soulHistory: Map<ScopeId, PersistedSoulRevision[]>;
    legacySoulHistory: Map<ScopeId, PersistedSoulRevision[]>;
    baseModels: Map<ScopeId, PersistedBaseModel>;
    soulRows: DataLoader<ScopeId, PersistedSoul | null>;
    hydrated?: Promise<void>;
  }>(() => ({
    souls: new Map([[org, defaultOrgSoul]]),
    soulHistory: new Map(),
    legacySoulHistory: new Map(),
    baseModels: new Map(),
    soulRows: scopedRows(opts.souls),
  }));
  const soulStore = opts.souls;
  const soulHistoryStore = opts.soulHistory;
  const baseModelStore = opts.baseModels;
  const slackEmojiCatalogStore = opts.slackEmojiCatalog;
  const deploymentIdentity = opts.deploymentIdentity;
  const writeQueue = createKeyedQueue();
  const save = (key: string, write: () => Promise<unknown>, apply: () => void): Promise<void> =>
    writeQueue(key, async () => {
      await write();
      apply();
    });
  type SettingKey = Exclude<keyof ConfigStoreMaps, "connectorClients">;
  type Row<M extends SettingKey> = NonNullable<ConfigStoreMaps[M]> extends DurableMap<infer R> ? R : never;
  const setting = <M extends SettingKey, T>(
    name: M,
    read: (row: Row<M>) => T,
    toRow: (id: ScopeId, value: T) => Row<M>,
    orgOnly = false,
  ) => {
    const store = opts[name] as DurableMap<Row<M>>;
    const cache = perTenant(() => ({ values: new Map<ScopeId, T>(), rows: scopedRows(store) }));
    const load = (id: ScopeId, row: Row<M> | null) =>
      row ? cache().values.set(id, read(row)) : cache().values.delete(id);
    const refresh = async (id: ScopeId) => {
      if (!orgOnly || id === org) load(id, await cache().rows.load(id));
    };
    return {
      store,
      refresh,
      reload: (id: ScopeId) => writeQueue(`${name}:${id}`, () => refresh(id)),
      get: (id: ScopeId) => cache().values.get(id),
      durable: async (id: ScopeId) => {
        const row = await store.get(id);
        return row ? read(row) : undefined;
      },
      set(id: ScopeId, value: T | null) {
        const row = value === null ? null : toRow(id, value);
        return save(
          `${name}:${id}`,
          () => (row ? store.put(id, row) : store.delete(id)),
          () => load(id, row),
        );
      },
      async hydrate() {
        if (orgOnly) await refresh(org);
        else for (const row of await store.all()) load((row as { scopeId: ScopeId }).scopeId, row);
      },
    };
  };
  const field = <M extends SettingKey, K extends Exclude<keyof Row<M>, "scopeId">>(name: M, key: K, orgOnly = false) =>
    setting(
      name,
      (row) => row[key],
      (id, value: Row<M>[K]) => ({ scopeId: id, [key]: value }) as Row<M>,
      orgOnly,
    );
  const settings = {
    commandPolicies: field("commandPolicies", "policy"),
    securityPostures: field("securityPostures", "posture"),
    sharingPostures: field("sharingPostures", "posture"),
    approvalGrantModes: field("approvalGrantModes", "modes"),
    egressPolicies: field("egressPolicies", "policy"),
    externalSlackParticipants: field("externalSlackParticipants", "on"),
    channelHeaderPin: field("channelHeaderPin", "on"),
    orgAmbient: field("orgAmbient", "on", true),
    interactiveFastMode: field("interactiveFastMode", "on", true),
    individualModelAuth: field("individualModelAuth", "on", true),
    webuiModels: field("webuiModels", "ids"),
    ackEmoji: field("ackEmoji", "names"),
    branding: field("branding", "branding"),
    activitySeeds: field("activitySeeds", "seeds"),
    browseMaxSteps: field("browseMaxSteps", "steps"),
    spendLimits: field("spendLimits", "limit"),
  } satisfies Partial<Record<SettingKey, unknown>>;
  const allSettings = Object.values(settings);
  const channelHeaderPinListeners = tenantListeners<[ScopeId]>("config channel-header-pin");
  const noteChannelHeaderPinChanged = channelHeaderPinListeners.emit;
  const runtimeSelectionListeners = tenantListeners<[ScopeId]>("config runtime-selection");
  const noteRuntimeSelectionChanged = runtimeSelectionListeners.emit;
  const connectorClients = opts.connectorClients;
  const connectorSecrets = (opts.secrets ?? createEncryptedSecretStore)(
    deriveConnectorKey(opts.connectorSecretKey ?? randomBytes(32), "connector-clients"),
  );
  const connectorMapKey = (id: ScopeId, provider: string) => `${id}|${provider}`;

  const org = scopeId("org", orgId);
  const purposeFields = (id: ScopeId, row?: PersistedBaseModel | null): Partial<PersistedBaseModel> =>
    id === org && row
      ? Object.fromEntries(ORG_MODEL_FIELDS.filter((key) => row[key]).map((key) => [key, row[key]]))
      : {};
  const withoutRuntime = (id: ScopeId, row: PersistedBaseModel | null): PersistedBaseModel => ({
    scopeId: id,
    ...purposeFields(id, row),
  });
  const updateBaseModelRow = async (
    id: ScopeId,
    fn: (row: PersistedBaseModel | null) => PersistedBaseModel,
  ): Promise<PersistedBaseModel | null> => {
    for (;;) {
      let saved = await baseModelStore.update(id, fn);
      if (!saved) {
        const fresh = fn(null);
        if (Object.keys(fresh).length <= 1) return null;
        if (!(await baseModelStore.insertIfAbsent(id, fresh))) continue;
        saved = fresh;
      }
      if (Object.keys(saved).length > 1) return saved;
      await baseModelStore.deleteIf(id, (row) => Object.keys(row).length <= 1);
      return null;
    }
  };
  const runtimeSelection = (row: PersistedBaseModel | null | undefined): ScopedRuntimeSelection | null => {
    if (row?.orgRevision === undefined || !row.modelId) return null;
    return {
      modelId: row.modelId,
      orgRevision: row.orgRevision ?? 0,
      ...(row.revision !== undefined ? { revision: row.revision } : {}),
      ...(row.effortLevel !== undefined ? { effortLevel: row.effortLevel } : {}),
      ...(row.fastMode !== undefined ? { fastMode: row.fastMode } : {}),
    };
  };
  const cacheBaseModel = (id: ScopeId, row: PersistedBaseModel | null): void => {
    if (row) tenantState().baseModels.set(id, row);
    else tenantState().baseModels.delete(id);
  };
  const setOrgModelField = async <K extends (typeof ORG_MODEL_FIELDS)[number]>(
    key: K,
    value: PersistedBaseModel[K] | null,
  ) => {
    await writeQueue(`model:${org}`, async () => {
      const saved = await updateBaseModelRow(org, (current) => {
        const row: PersistedBaseModel = { ...current, scopeId: org };
        if (value) row[key] = value;
        else delete row[key];
        return row;
      });
      cacheBaseModel(org, saved);
    });
  };
  const setPurposeRuntime = (purpose: RuntimePurpose, selection?: RuntimeSelection) =>
    setOrgModelField(`${purpose}Runtime`, selection ? { ...selection } : null);
  const defaultSecurityPosture = opts.defaultSecurityPosture ?? "auto";
  const defaultSharingPosture = opts.defaultSharingPosture ?? "isolated";
  const orgDefaultPolicy = defaultOrgPolicy();
  const orgDefaultEgress: EgressPolicy = { allowedHosts: [], deniedHosts: [] };
  const DEFAULT_APPROVAL_GRANT_MODES: ApprovalGrantModes = { session: true, always: true };
  const composeApprovalGrantModes = (orgModes: ApprovalGrantModes, scope?: ApprovalGrantModes): ApprovalGrantModes => ({
    session: orgModes.session && (scope?.session ?? true),
    always: orgModes.always && (scope?.always ?? true),
  });
  const defaultOrgSoul = {
    content:
      "You are a helpful internal assistant for this organization. Be concise, accurate, and respect data boundaries: never reveal information to people who are not party to the current conversation.",
    version: 1,
  };

  const loadSoulCache = (id: ScopeId, soul: PersistedSoul | null): void => {
    if (soul) tenantState().souls.set(id, { content: soul.content, version: soul.version });
    else if (id === org) tenantState().souls.set(org, defaultOrgSoul);
    else tenantState().souls.delete(id);
    if (soul?.history) tenantState().soulHistory.set(id, soul.history);
    else tenantState().soulHistory.delete(id);
  };
  const cloneSoul = (soul: PersistedSoul | null): SoulSnapshot => (soul ? structuredClone(soul) : null);
  const mergeSoulHistory = (
    embedded: readonly PersistedSoulRevision[] | undefined,
    legacy: readonly PersistedSoulRevision[],
  ): PersistedSoulRevision[] => {
    const byVersion = new Map<number, PersistedSoulRevision>();
    for (const revision of legacy) byVersion.set(revision.version, revision);
    for (const revision of embedded ?? []) byVersion.set(revision.version, revision);
    return [...byVersion.values()].sort((a, b) => b.version - a.version);
  };
  const historyIncludingCurrent = (
    current: PersistedSoul,
    legacy: readonly PersistedSoulRevision[],
  ): PersistedSoulRevision[] => {
    const history = mergeSoulHistory(current.history, legacy);
    if (!history.some((revision) => revision.version === current.version)) {
      history.push({
        scopeId: current.scopeId,
        content: current.content,
        version: current.version,
        updatedAt: current.updatedAt ?? 0,
        ...(current.updatedBy ? { updatedBy: current.updatedBy } : {}),
      });
      history.sort((a, b) => b.version - a.version);
    }
    return history;
  };

  return {
    async refreshSecurity(ids) {
      await Promise.all(
        ids.flatMap((id) => [
          writeQueue(`soul:${id}`, async () => {
            const soul = await tenantState().soulRows.load(id);
            if (soul) tenantState().souls.set(id, { content: soul.content, version: soul.version });
            else if (id !== org) tenantState().souls.delete(id);
          }),
          settings.commandPolicies.reload(id),
          settings.egressPolicies.reload(id),
        ]),
      );
    },
    hydrate() {
      const state = tenantState();
      if (!state.hydrated) {
        const { souls, soulHistory, legacySoulHistory, baseModels } = state;
        state.hydrated = (async () => {
          const identity = await deploymentIdentity.putIfAbsent("singleton", { orgId });
          if (identity.orgId !== orgId) throw new Error(`database belongs to org ${identity.orgId}, not ${orgId}`);
          for (const r of await soulStore.all()) {
            souls.set(r.scopeId, { content: r.content, version: r.version });
            if (r.history?.length) soulHistory.set(r.scopeId, r.history);
          }
          for (const r of await soulHistoryStore.all()) {
            const legacyRevisions = legacySoulHistory.get(r.scopeId) ?? [];
            if (!legacyRevisions.some((revision) => revision.version === r.version)) legacyRevisions.push(r);
            legacySoulHistory.set(r.scopeId, legacyRevisions);
            const revisions = soulHistory.get(r.scopeId) ?? [];
            if (!revisions.some((revision) => revision.version === r.version)) revisions.push(r);
            soulHistory.set(r.scopeId, revisions);
          }
          for (const revisions of legacySoulHistory.values()) revisions.sort((a, b) => b.version - a.version);
          for (const revisions of soulHistory.values()) revisions.sort((a, b) => b.version - a.version);
          for (const r of await baseModelStore.all()) baseModels.set(r.scopeId, r);
          await Promise.all(allSettings.map((setting) => setting.hydrate()));
        })();
        const hydrating = state.hydrated;
        hydrating.catch(() => {
          if (state.hydrated === hydrating) state.hydrated = undefined;
        });
      }
      return state.hydrated;
    },
    getSoul: (id) => tenantState().souls.get(id)?.content ?? null,
    setSoul(id, content, updatedBy, sessionId) {
      return writeQueue(`soul:${id}`, async () => {
        const legacy = tenantState().legacySoulHistory.get(id) ?? [];
        const append = (current: PersistedSoul): PersistedSoul => {
          const revision: PersistedSoulRevision = {
            scopeId: id,
            content,
            version: current.version + 1,
            updatedAt: Date.now(),
            ...(updatedBy ? { updatedBy } : {}),
            ...(sessionId ? { sessionId } : {}),
          };
          return {
            ...revision,
            history: [revision, ...historyIncludingCurrent(current, current.history === undefined ? legacy : [])],
            mutationId: randomBytes(12).toString("hex"),
          };
        };
        let saved = await soulStore.update(id, append);
        if (!saved) {
          const baseVersion = tenantState().souls.get(id)?.version ?? 0;
          const revision: PersistedSoulRevision = {
            scopeId: id,
            content,
            version: baseVersion + 1,
            updatedAt: Date.now(),
            ...(updatedBy ? { updatedBy } : {}),
            ...(sessionId ? { sessionId } : {}),
          };
          const mutationId = randomBytes(12).toString("hex");
          const candidate: PersistedSoul = { ...revision, history: [revision], mutationId };
          const canonical = await soulStore.putIfAbsent(id, candidate);
          saved = canonical.mutationId === mutationId ? canonical : await soulStore.update(id, append);
        }
        if (!saved) throw new Error("SOUL disappeared during atomic update");
        tenantState().legacySoulHistory.delete(id);
        loadSoulCache(id, saved);
        return saved.version;
      });
    },
    async setSoulIfVersion(id, expectedVersion, content, updatedBy, sessionId) {
      return writeQueue(`soul:${id}`, async () => {
        const version = expectedVersion + 1;
        const revision: PersistedSoulRevision = {
          scopeId: id,
          content,
          version,
          updatedAt: Date.now(),
          ...(updatedBy ? { updatedBy } : {}),
          ...(sessionId ? { sessionId } : {}),
        };
        const legacyHistory = tenantState().legacySoulHistory.get(id) ?? [];
        const mutationId = randomBytes(12).toString("hex");
        const candidate: PersistedSoul = { ...revision, history: [revision], mutationId };
        const durable = await soulStore.get(id);
        let saved: PersistedSoul;
        if (!durable) {
          if ((tenantState().souls.get(id)?.version ?? 0) !== expectedVersion) return null;
          const canonical = await soulStore.putIfAbsent(id, candidate);
          if (canonical.mutationId !== mutationId) return null;
          saved = canonical;
        } else {
          let accepted = false;
          const updated = await soulStore.update(id, (current) => {
            if (current.version !== expectedVersion) return current;
            accepted = true;
            return {
              ...candidate,
              history: [
                revision,
                ...historyIncludingCurrent(current, current.history === undefined ? legacyHistory : []),
              ],
            };
          });
          if (!accepted || !updated) return null;
          saved = updated;
        }
        tenantState().souls.set(id, { content: saved.content, version: saved.version });
        tenantState().soulHistory.set(id, saved.history ?? [revision]);
        tenantState().legacySoulHistory.delete(id);
        return saved.version;
      });
    },
    soulVersion: (id) => tenantState().souls.get(id)?.version ?? 0,
    soulHistory: (id) => (tenantState().soulHistory.get(id) ?? []).slice(0, 25),
    captureSoulSnapshot(id) {
      return writeQueue(`soul:${id}`, async () => cloneSoul(await soulStore.get(id)));
    },
    restoreSoulCacheSnapshot(id, snapshot) {
      loadSoulCache(id, cloneSoul(snapshot));
    },
    getCommandPolicy: (id) => settings.commandPolicies.get(id) ?? (id === org ? orgDefaultPolicy : null),
    setCommandPolicy: (id, policy) => settings.commandPolicies.set(id, policy),
    async getSecurityPostureDurable(id) {
      const orgPosture = (await settings.securityPostures.durable(org)) ?? defaultSecurityPosture;
      if (id === org) return orgPosture;
      return composeSecurityPosture(orgPosture, await settings.securityPostures.durable(id));
    },
    async setSecurityPosture(id, posture) {
      const effective =
        id === org
          ? posture
          : composeSecurityPosture((await settings.securityPostures.durable(org)) ?? defaultSecurityPosture, posture);
      await settings.securityPostures.set(id, effective);
    },
    async getSharingPostureDurable(id) {
      const orgPosture = (await settings.sharingPostures.durable(org)) ?? defaultSharingPosture;
      return id === org ? orgPosture : composeSharingPostures(orgPosture, [await settings.sharingPostures.durable(id)]);
    },
    getSharingPostureOwnDurable: async (id) => (await settings.sharingPostures.durable(id)) ?? null,
    async resolveSharingPosturesDurable(personalId, targetIds) {
      const uniqueTargets = [...new Set(targetIds)];
      if (!uniqueTargets.length) return new Map();
      const lookupIds = [...new Set([org, personalId, ...uniqueTargets])];
      const rows = new Map(
        (await settings.sharingPostures.store.getMany(lookupIds)).map((row) => [row.scopeId, row.posture]),
      );
      const orgPosture = rows.get(org) ?? defaultSharingPosture;
      const personalPosture = personalId === org ? undefined : rows.get(personalId);
      return new Map(
        uniqueTargets.map((targetId) => [
          targetId,
          composeSharingPostures(orgPosture, [
            personalPosture,
            targetId === org || targetId === personalId ? undefined : rows.get(targetId),
          ]),
        ]),
      );
    },
    async resolveSharingPostureDurable(personalId, targetId) {
      return (await this.resolveSharingPosturesDurable(personalId, [targetId])).get(targetId)!;
    },
    setSharingPosture: (id, posture) => settings.sharingPostures.set(id, posture),
    clearSharingPosture: (id) => settings.sharingPostures.set(id, null),
    async getApprovalGrantModesDurable(id) {
      const orgModes = (await settings.approvalGrantModes.durable(org)) ?? DEFAULT_APPROVAL_GRANT_MODES;
      if (id === org) return { ...orgModes };
      return composeApprovalGrantModes(orgModes, await settings.approvalGrantModes.durable(id));
    },
    setApprovalGrantModes: (id, modes) =>
      settings.approvalGrantModes.set(id, { session: !!modes.session, always: !!modes.always }),
    getEgress: (id) => settings.egressPolicies.get(id) ?? (id === org ? orgDefaultEgress : null),
    setEgress: (id, policy) => settings.egressPolicies.set(id, policy),
    setExternalSlackParticipants: (id, on) => settings.externalSlackParticipants.set(id, on),
    getExternalSlackParticipantsDurable: async (id) =>
      ((await settings.externalSlackParticipants.durable(org)) ?? false) ||
      ((await settings.externalSlackParticipants.durable(id)) ?? false),
    getChannelHeaderPin: (id) => settings.channelHeaderPin.get(id) ?? settings.channelHeaderPin.get(org) ?? false,
    async setChannelHeaderPin(id, on) {
      await settings.channelHeaderPin.set(id, on);
      noteChannelHeaderPinChanged(id);
    },
    getChannelHeaderPinDurable: async (id) =>
      (await settings.channelHeaderPin.durable(id)) ??
      (id === org ? false : ((await settings.channelHeaderPin.durable(org)) ?? false)),
    getChannelHeaderPinOverrideDurable: async (id) => (await settings.channelHeaderPin.durable(id)) ?? null,
    getChannelHeaderPinDefaultDurable: async () => (await settings.channelHeaderPin.durable(org)) ?? false,
    onChannelHeaderPinChanged(listener) {
      channelHeaderPinListeners.add(listener);
    },
    getPurposeRuntime: (purpose) => {
      const selection = tenantState().baseModels.get(org)?.[`${purpose}Runtime`];
      return selection ? { ...selection } : undefined;
    },
    getPurposeRuntimeDurable: async (purpose) => {
      if (purpose === "infrequentCron") return undefined;
      const selection = (await baseModelStore.get(org))?.[`${purpose}Runtime`];
      return selection ? { ...selection } : undefined;
    },
    setPurposeRuntime,
    clearPurposeRuntime: (purpose) => setPurposeRuntime(purpose),
    getBaseModel: (id) => tenantState().baseModels.get(id)?.modelId ?? null,
    async setBaseModel(id, modelId) {
      await writeQueue(`model:${id}`, async () => {
        const saved = await updateBaseModelRow(id, (current) => {
          if (modelId === null) return withoutRuntime(id, current);
          return { ...current, scopeId: id, modelId };
        });
        cacheBaseModel(id, saved);
      });
      noteRuntimeSelectionChanged(id);
    },
    getRuntimeSelection: (id) => runtimeSelection(tenantState().baseModels.get(id)),
    async setRuntimeSelection(id, selection) {
      await writeQueue(`model:${id}`, async () => {
        if (selection === null) {
          cacheBaseModel(id, await updateBaseModelRow(id, (row) => withoutRuntime(id, row)));
          return;
        }
        const orgRevision = id === org ? 0 : ((await baseModelStore.get(org))?.revision ?? 0);
        const saved = await updateBaseModelRow(id, (row) => {
          if (id !== org) return { scopeId: id, ...selection, orgRevision };
          const revision = (row?.revision ?? 0) + 1;
          return { scopeId: id, ...purposeFields(id, row), ...selection, revision, orgRevision: revision };
        });
        cacheBaseModel(id, saved);
      });
      noteRuntimeSelectionChanged(id);
    },
    async acknowledgeRuntimeSelection(id) {
      if (id === org) return;
      await writeQueue(`model:${id}`, async () => {
        const orgRevision = (await baseModelStore.get(org))?.revision ?? 0;
        const saved = await baseModelStore.merge(id, { orgRevision });
        if (saved) tenantState().baseModels.set(id, saved);
      });
    },
    onRuntimeSelectionChanged(listener) {
      runtimeSelectionListeners.add(listener);
    },
    getRuntimeSelectionDurable: async (id) => runtimeSelection(await baseModelStore.get(id)),
    getOrgAmbient: () => settings.orgAmbient.get(org) ?? true,
    setOrgAmbient: (on) => settings.orgAmbient.set(org, on),
    getOrgAmbientDurable: async () => (await settings.orgAmbient.durable(org)) ?? true,
    getInteractiveFastMode: () => settings.interactiveFastMode.get(org) ?? false,
    setInteractiveFastMode: (on) => settings.interactiveFastMode.set(org, on),
    getInteractiveFastModeDurable: async () => (await settings.interactiveFastMode.durable(org)) ?? false,
    getIndividualModelAuth: () => settings.individualModelAuth.get(org) ?? false,
    setIndividualModelAuth: (on) => settings.individualModelAuth.set(org, on),
    async getIndividualModelAuthDurable(principalId) {
      if (await settings.individualModelAuth.durable(org)) return true;
      return principalId
        ? ((await settings.individualModelAuth.durable(scopeId("personal", principalId))) ?? false)
        : false;
    },
    async getModelAccountDurable(principalId) {
      const row = await settings.individualModelAuth.store.get(scopeId("personal", principalId));
      if (row?.on) return row.provider ?? "personal";
      return (await settings.individualModelAuth.durable(org)) ? "personal" : "company";
    },
    async setPersonalModelAuth(principalId, on, provider) {
      const id = scopeId("personal", principalId);
      await settings.individualModelAuth.store.put(id, { scopeId: id, on, ...(on && provider ? { provider } : {}) });
    },
    getBaseModelOwnDurable: async (id) => (await baseModelStore.get(id))?.modelId ?? null,
    getBaseModelDurable: async (id) =>
      (await baseModelStore.get(id))?.modelId ??
      (id === org ? null : ((await baseModelStore.get(org))?.modelId ?? null)),
    getWebuiModels: (id) => settings.webuiModels.get(id) ?? null,
    setWebuiModels: (id, ids) => settings.webuiModels.set(id, ids?.length ? ids : null),
    getWebuiModelsDurable: async (id) =>
      (await settings.webuiModels.durable(id)) ?? (await settings.webuiModels.durable(org)) ?? null,
    getAckEmoji: (id) => settings.ackEmoji.get(id) ?? null,
    setAckEmoji: (id, names) => settings.ackEmoji.set(id, names?.length ? names : null),
    getAckEmojiDurable: async (id) => (await settings.ackEmoji.durable(id)) ?? null,
    async setSlackEmojiCatalog(id, emoji) {
      await writeQueue(`slackEmojiCatalog:${id}`, () =>
        slackEmojiCatalogStore.put(id, { scopeId: id, emoji, updatedAt: Date.now() }),
      );
    },
    getSlackEmojiCatalogDurable: async (id) => (await slackEmojiCatalogStore.get(id)) ?? null,
    getBranding: (id) => settings.branding.get(id) ?? null,
    setBranding: (id, value) => settings.branding.set(id, value),
    getBrandingDurable: async (id) => (await settings.branding.durable(id)) ?? null,
    getActivitySeeds: async (id) => (await settings.activitySeeds.durable(id)) ?? null,
    setActivitySeeds: (id, seeds) => settings.activitySeeds.set(id, seeds),
    getSpendLimitDurable: async (id) => (await settings.spendLimits.durable(id)) ?? null,
    setSpendLimit: (id, limit) => settings.spendLimits.set(id, limit),
    getBrowseMaxSteps: (id) => settings.browseMaxSteps.get(id) ?? null,
    setBrowseMaxSteps: (id, steps) => settings.browseMaxSteps.set(id, steps),
    getCompactionSettings: () => compactionSettingsOf(tenantState().baseModels.get(org)),
    getCompactionSettingsDurable: async () => compactionSettingsOf(await baseModelStore.get(org)),
    setCompactionKeepPercent: (percent) => setOrgModelField("compactionKeepPercent", percent),
    setHistoryBudgetTokens: (tokens) => setOrgModelField("historyBudgetTokens", tokens),
    getEmbeddingModelDurable: async () => (await baseModelStore.get(org))?.embeddingModelId ?? null,
    setEmbeddingModel: (modelId) => setOrgModelField("embeddingModelId", modelId),
    async setConnectorClient(id, provider, input) {
      const previous = await connectorClients.get(connectorMapKey(id, provider));
      const rec: StoredConnectorClient = {
        scopeId: id,
        provider,
        clientId: input.clientId,
        secretEnc: await connectorSecrets.put(`connector-clients/${connectorMapKey(id, provider)}`, input.clientSecret),
        ...(input.scopes ? { scopes: input.scopes } : {}),
        ...(input.redirectAllowlist ? { redirectAllowlist: input.redirectAllowlist } : {}),
        ...(input.consentMode ? { consentMode: input.consentMode } : {}),
        ...(input.hostedDomain ? { hostedDomain: input.hostedDomain } : {}),
        enabled: input.enabled !== false,
        ...(input.updatedBy ? { updatedBy: input.updatedBy } : {}),
        updatedAt: Date.now(),
      };
      await connectorClients.put(connectorMapKey(id, provider), rec);
      await deleteReplacedSecrets(connectorSecrets, [previous?.secretEnc], [rec.secretEnc]);
    },
    listConnectorClients: async (id) =>
      (await connectorClients.all()).filter((r) => r.scopeId === id).map(toPublicConnectorClient),
    async deleteConnectorClient(id, provider) {
      const rec = await connectorClients.take(connectorMapKey(id, provider));
      if (rec?.secretEnc) await connectorSecrets.delete(rec.secretEnc);
    },
    async getConnectorClientSecret(id, provider) {
      const rec = await connectorClients.get(connectorMapKey(id, provider));
      if (!rec) return null;
      return {
        clientId: rec.clientId,
        clientSecret: await connectorSecrets.get(rec.secretEnc),
        ...(rec.scopes ? { scopes: rec.scopes } : {}),
        ...(rec.redirectAllowlist ? { redirectAllowlist: rec.redirectAllowlist } : {}),
        ...(rec.consentMode ? { consentMode: rec.consentMode } : {}),
        ...(rec.hostedDomain ? { hostedDomain: rec.hostedDomain } : {}),
        enabled: rec.enabled,
      };
    },
    async refreshScope(id) {
      const [soul, baseModel] = await Promise.all([
        soulStore.get(id),
        baseModelStore.get(id),
        ...allSettings.map((setting) => setting.refresh(id)),
      ]);
      let refreshedSoul = soul;
      const legacyHistory = tenantState().legacySoulHistory.get(id) ?? [];
      if (soul && soul.history === undefined && legacyHistory.length) {
        const mergedHistory = mergeSoulHistory(soul.history, legacyHistory);
        if (!isDeepStrictEqual(mergedHistory, soul.history ?? [])) {
          refreshedSoul = soulStore.update
            ? await soulStore.update(id, (current) =>
                current.history !== undefined
                  ? current
                  : { ...current, history: mergeSoulHistory(current.history, legacyHistory) },
              )
            : { ...soul, history: mergedHistory };
        }
        tenantState().legacySoulHistory.delete(id);
      } else if (soul?.history !== undefined) {
        tenantState().legacySoulHistory.delete(id);
      }
      loadSoulCache(id, refreshedSoul);
      if (baseModel) tenantState().baseModels.set(id, baseModel);
      else tenantState().baseModels.delete(id);
    },
  };
}
