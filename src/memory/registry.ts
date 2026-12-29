import { perTenant } from "../tenants/cache.ts";
import { isDnsLabel } from "../../plugins/chassis/src/dns-label.ts";
import { orgScope } from "../config.ts";
import { decryptSecret, encryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import { createEncryptedSecretStore, deleteReplacedSecrets, type SecretStore } from "../credentials/secret-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { parseScopeId, scopeId, type ScopeId, scopeLabel } from "../types.ts";
import { hashId } from "../util/crypto.ts";
import { errMessage } from "../util/errors.ts";
import { trimTrailing } from "../util/text.ts";
import {
  isPrivateHost,
  MEMORY_PROVIDER_ID,
  parseMemoryProviderConfig,
  type MemoryProviderConfig,
} from "./provider-config.ts";
import type { MemoryCapturePolicy, MemoryProviderRoute } from "./provider-router.ts";

export const MEMORY_REGISTRY_TABLE = "memory_registry";
const RECORD_ID = "org";

const PERSONAL_PRESET = "gbrain-v1";
const SCOPE_PRESET = "gbrain-scope-v5";
const knownPreset = (preset: unknown): preset is string => preset === PERSONAL_PRESET || preset === SCOPE_PRESET;

export interface RegistryBrain {
  id: string;
  preset: string;
  url: string;
  auth: { clientId: string; clientSecretEnc?: string };
  owner?: string;
  timeoutMs?: number;
  label: string;
  updatedAt: number;
  updatedBy: string;
  updatedByAgent?: true;
}

interface RegistryBinding {
  id: string;
  brain: string;
  scope: ScopeId;
  sourceId?: string;
  capture: Exclude<MemoryCapturePolicy, "automatic">;
  recall: boolean;
  failOpen: boolean;
  label: string;
  updatedAt: number;
  updatedBy: string;
}

export interface MemoryRegistry {
  schema: 1 | 2 | 3;
  memberBrains?: boolean;
  brains: RegistryBrain[];
  bindings: RegistryBinding[];
}

export const EMPTY_MEMORY_REGISTRY: MemoryRegistry = { schema: 1, brains: [], bindings: [] };

type RegistryDisabledCode = "secret_missing" | "preset_unknown" | "id_taken" | "invalid_config" | "member_brains_off";

export interface DisabledRegistryRoute extends Pick<MemoryProviderRoute, "provider" | "scopes" | "recall" | "capture"> {
  binding: string;
  code: RegistryDisabledCode;
  detail?: string;
}

export const REGISTRY_ERRORS = { 400: "bad_request", 403: "forbidden", 404: "not_found", 409: "conflict" } as const;

export const AGENT_SECRET_REFUSAL =
  'a brain\'s client secret never goes through the agent: register the brain without clientSecret, then mint a link for it with POST /v1/keychain/drops {"memoryBrain":"<brain id>","purpose":"…"}';

export class MemoryRegistryError extends Error {
  readonly status: keyof typeof REGISTRY_ERRORS;
  constructor(status: keyof typeof REGISTRY_ERRORS, message: string) {
    super(message);
    this.status = status;
  }
}

const invalid = (message: string) => new MemoryRegistryError(400, message);
const conflict = (message: string) => new MemoryRegistryError(409, message);

function bindingOptions(
  brain: RegistryBrain,
  scope: string,
  capture: unknown,
  sourceId: unknown,
): Pick<RegistryBinding, "capture" | "sourceId"> {
  const { kind, ref } = parseScopeId(scope);
  if (brain.preset === SCOPE_PRESET) {
    if (
      scope !== "org" &&
      scope !== orgScope() &&
      !(
        (kind === "channel" || kind === "group" || kind === "team" || kind === "persona") &&
        ref.trim() &&
        !ref.includes("*")
      )
    )
      throw invalid("a scope brain serves the org or one concrete channel, group, team or persona scope");
    if (capture !== "off") throw invalid('a scope brain requires capture "off"');
    if (typeof sourceId !== "string" || sourceId.length > 32 || !isDnsLabel(sourceId))
      throw invalid("sourceId must be 1–32 lowercase letters or digits with optional interior hyphens");
    return { capture, sourceId };
  }
  if (sourceId !== undefined) throw invalid("sourceId is only available on a scope brain");
  if (scope !== "personal" && !(kind === "personal" && ref.length > 0))
    throw invalid(`${scope} isn't a personal scope (brain ${brain.id} serves personal memory)`);
  if (brain.owner && scope !== scopeId("personal", brain.owner))
    throw invalid(`brain ${brain.id} belongs to ${brain.owner} and serves only their own personal memory`);
  if (capture === "automatic")
    throw invalid('automatic capture into a brain isn\'t available yet; use "off" or "explicit"');
  if (capture !== "off" && capture !== "explicit") throw invalid('capture must be "off" or "explicit"');
  return { capture };
}

function brainProvider(brain: RegistryBrain, clientSecret: string) {
  const credentials = { clientIdEnv: "QM_BRAIN_CLIENT_ID", clientSecretEnv: "QM_BRAIN_CLIENT_SECRET" };
  const config = parseMemoryProviderConfig(
    JSON.stringify({
      providers: [
        {
          id: brain.id,
          type: "mcp",
          url: brain.url,
          timeoutMs: brain.timeoutMs,
          attestActor: true,
          read: { tool: "memory_recall", queryArg: "query", maxCharsArg: "max_chars", ...credentials },
          ...(brain.preset === PERSONAL_PRESET
            ? { write: { tool: "memory_write", factsArg: "facts", idempotencyArg: "idempotency_key", ...credentials } }
            : {}),
        },
      ],
      routes: [],
    }),
    { QM_BRAIN_CLIENT_ID: brain.auth.clientId, QM_BRAIN_CLIENT_SECRET: clientSecret },
  )!;
  const provider = config.providers[0]!;
  if (provider.type !== "mcp") throw invalid("registry brains must be MCP providers");
  return brain.preset === SCOPE_PRESET
    ? { ...provider, scopeRead: true as const }
    : {
        ...provider,
        read: { ...provider.read, pagesTool: "query" },
        forget: { tool: "forget_fact", idempotencyArg: "request_id", auth: provider.read.auth },
      };
}

export function readRegistry(value: unknown): MemoryRegistry {
  if (value === null || value === undefined) return EMPTY_MEMORY_REGISTRY;
  const record = value as Partial<MemoryRegistry>;
  if (
    (record.schema !== 1 && record.schema !== 2 && record.schema !== 3) ||
    !Array.isArray(record.brains) ||
    !Array.isArray(record.bindings)
  )
    throw conflict("the memory registry record has a shape this QM build doesn't know");
  return record as MemoryRegistry;
}

function brainBlock(
  brain: RegistryBrain,
  record: MemoryRegistry,
  overlayIds: ReadonlySet<string>,
): RegistryDisabledCode | undefined {
  if (brain.preset === SCOPE_PRESET && (record.schema !== 3 || brain.owner !== undefined)) return "invalid_config";
  if (brain.owner && !memberBrainsOn(record)) return "member_brains_off";
  if (overlayIds.has(brain.id)) return "id_taken";
  if (!brain.auth?.clientSecretEnc) return "secret_missing";
  return undefined;
}

export interface RegistryContext {
  overlayIds: ReadonlySet<string>;
  overlayClients?: ReadonlySet<string>;
  key: SecretKey;
  secrets?: SecretStore;
}

function clientKey(url: string, clientId: string): string {
  const endpoint = URL.parse(url);
  if (!endpoint) return "";
  endpoint.hostname = trimTrailing(endpoint.hostname, (ch) => ch === ".");
  return JSON.stringify([endpoint.origin, clientId]);
}

function registeredClients(record: MemoryRegistry, overlayClients?: ReadonlySet<string>) {
  const personal = new Set(overlayClients);
  const scoped = new Set<string>();
  for (const brain of record.brains)
    (brain.preset === SCOPE_PRESET ? scoped : personal).add(clientKey(brain.url, brain.auth?.clientId));
  return { personal, scoped };
}

function checkClient(brain: RegistryBrain, clients: ReturnType<typeof registeredClients>): void {
  const opposite = brain.preset === SCOPE_PRESET ? clients.personal : clients.scoped;
  if (opposite.has(clientKey(brain.url, brain.auth.clientId)))
    throw conflict("personal and scope brains must use distinct OAuth clients on the same origin");
}

async function openBrainSecrets(
  record: MemoryRegistry,
  { secrets }: RegistryContext,
): Promise<ReadonlyMap<string, string | Error>> {
  const opened = new Map<string, string | Error>();
  if (!secrets) return opened;
  await Promise.all(
    record.brains.map(async ({ auth }) => {
      const clientSecretEnc = auth?.clientSecretEnc;
      if (!clientSecretEnc) return;
      try {
        opened.set(clientSecretEnc, await secrets.get(clientSecretEnc));
      } catch (error) {
        opened.set(clientSecretEnc, error instanceof Error ? error : new Error(errMessage(error)));
      }
    }),
  );
  return opened;
}

export function resolveMemoryRegistry(
  record: MemoryRegistry,
  { overlayIds, overlayClients, key }: RegistryContext,
  opened?: ReadonlyMap<string, string | Error>,
): { config: MemoryProviderConfig; disabled: DisabledRegistryRoute[] } {
  const config: MemoryProviderConfig = { providers: [], routes: [] };
  const disabled: DisabledRegistryRoute[] = [];
  const brains = new Map(record.brains.map((brain) => [brain.id, brain]));
  const clients = registeredClients(record, overlayClients);
  const served = new Set<string>();
  for (const binding of record.bindings) {
    const brain = brains.get(binding.brain);
    const disable = (code: RegistryDisabledCode, detail?: string) =>
      disabled.push({
        provider: binding.brain,
        binding: binding.id,
        scopes: [binding.scope],
        recall: binding.recall,
        capture: binding.capture,
        code,
        ...(detail ? { detail } : {}),
      });
    if (!brain) {
      disable("invalid_config", `brain ${binding.brain} isn't registered`);
      continue;
    }
    if (!knownPreset(brain.preset)) {
      disable("preset_unknown");
      continue;
    }
    try {
      bindingOptions(brain, binding.scope, binding.capture, binding.sourceId);
      if (typeof binding.recall !== "boolean" || typeof binding.failOpen !== "boolean")
        throw invalid("recall and failOpen must be booleans");
      checkClient(brain, clients);
    } catch (error) {
      disable("invalid_config", errMessage(error));
      continue;
    }
    const code = brainBlock(brain, record, overlayIds);
    if (code) {
      disable(code);
      continue;
    }
    let clientSecret: string;
    try {
      const open = opened?.get(brain.auth.clientSecretEnc!);
      if (open instanceof Error) throw open;
      clientSecret = open ?? decryptSecret(brain.auth.clientSecretEnc!, key);
    } catch (error) {
      disable(
        "invalid_config",
        `brain ${brain.id}'s client secret can't be decrypted with this instance's CONNECTOR_SECRET_KEY; set it again (${errMessage(error)})`,
      );
      continue;
    }
    try {
      if (!served.has(brain.id)) config.providers.push(brainProvider(brain, clientSecret));
      served.add(brain.id);
      config.routes.push({
        provider: brain.id,
        scopes: [binding.scope],
        capture: binding.capture,
        recall: binding.recall,
        manage: false,
        failOpen: binding.failOpen,
        label: binding.label,
        ...(binding.sourceId === undefined ? {} : { sourceId: binding.sourceId }),
      });
    } catch (error) {
      disable("invalid_config", errMessage(error));
    }
  }
  return { config, disabled };
}

export interface RegistryChange extends RegistryContext {
  actor: string;
  now: number;
  clientSecretRef?: string;
  viaAgent?: boolean;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("body must be a JSON object");
  return value as Record<string, unknown>;
}

function nonBlank(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw invalid(`${field} must be a non-empty string`);
  return value;
}

const text = (value: unknown, field: string): string => nonBlank(value, field).trim();

function flag(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw invalid(`${field} must be true or false`);
  return value;
}

function publicUrl(url: string): void {
  if (!URL.canParse(url)) throw invalid("url is not a valid URL");
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" || isPrivateHost(hostname))
    throw invalid(
      `url (${protocol}//${hostname}) must use HTTPS at a public address: QM never calls a registry brain on a private network`,
    );
}

export function putBrain(
  record: MemoryRegistry,
  id: string,
  input: unknown,
  change: RegistryChange,
  owner?: string,
): MemoryRegistry {
  if (change.overlayIds.has(id)) throw conflict(`${id} comes from MEMORY_PROVIDER_CONFIG, which the API can't change`);
  const body = object(input);
  const existing = record.brains.find((brain) => brain.id === id);
  const brainOwner = existing ? existing.owner : owner;
  const preset = body.preset ?? existing?.preset;
  if (!knownPreset(preset)) throw invalid(`preset must be one of: ${PERSONAL_PRESET}, ${SCOPE_PRESET}`);
  if (preset === SCOPE_PRESET && (brainOwner !== undefined || body.owner !== undefined))
    throw invalid("a scope brain cannot have a personal owner");
  if (existing && existing.preset !== preset && record.bindings.some((binding) => binding.brain === id))
    throw conflict("delete the brain's bindings before changing its preset");
  const url = text(body.url ?? existing?.url, "url");
  publicUrl(url);
  const clientSecret = body.clientSecret === undefined ? undefined : nonBlank(body.clientSecret, "clientSecret");
  if (clientSecret !== undefined && (body.url === undefined || body.url === null))
    throw invalid("a request that sets clientSecret must restate url, so the secret goes only to a url it names");
  const kept = url === existing?.url && existing.preset === preset ? existing.auth.clientSecretEnc : undefined;
  const clientSecretEnc =
    clientSecret === undefined ? kept : (change.clientSecretRef ?? encryptSecret(clientSecret, change.key));
  const timeoutMs = body.timeoutMs ?? existing?.timeoutMs;
  const brain: RegistryBrain = {
    id,
    preset,
    url,
    auth: {
      clientId: nonBlank(body.clientId ?? existing?.auth.clientId, "clientId"),
      ...(clientSecretEnc ? { clientSecretEnc } : {}),
    },
    ...(brainOwner ? { owner: brainOwner } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs: timeoutMs as number }),
    label: text(body.label ?? existing?.label, "label"),
    updatedAt: change.now,
    updatedBy: change.actor,
    ...(change.viaAgent ? { updatedByAgent: true as const } : {}),
  };
  checkClient(brain, registeredClients(record, change.overlayClients));
  try {
    brainProvider(brain, clientSecret ?? "unset");
  } catch (error) {
    throw invalid(errMessage(error));
  }
  return versioned({
    ...record,
    brains: existing ? record.brains.map((entry) => (entry.id === id ? brain : entry)) : [...record.brains, brain],
  });
}

export function deleteBrain(record: MemoryRegistry, id: string): MemoryRegistry {
  if (!record.brains.some((brain) => brain.id === id)) throw new MemoryRegistryError(404, `no brain ${id}`);
  const bound = record.bindings.find((binding) => binding.brain === id);
  if (bound) throw conflict(`brain ${id} still serves binding ${bound.id}; delete it first`);
  return versioned({ ...record, brains: record.brains.filter((brain) => brain.id !== id) });
}

export function putBinding(record: MemoryRegistry, id: string, input: unknown, change: RegistryChange): MemoryRegistry {
  if (!MEMORY_PROVIDER_ID.test(id))
    throw invalid("binding id must be up to 63 lowercase letters, digits or hyphens, starting with a letter");
  const body = object(input);
  const existing = record.bindings.find((binding) => binding.id === id);
  const brainId = body.brain ?? existing?.brain;
  const brain = record.brains.find((entry) => entry.id === brainId);
  if (!brain) throw new MemoryRegistryError(404, `no brain ${String(brainId)}`);
  const scope = text(body.scope ?? existing?.scope, "scope");
  const capture =
    brain.preset === SCOPE_PRESET && body.capture === null ? null : (body.capture ?? existing?.capture ?? "off");
  const options = bindingOptions(
    brain,
    scope,
    capture,
    body.sourceId === undefined && existing?.brain === brain.id ? existing.sourceId : body.sourceId,
  );
  const twin = record.bindings.find(
    (binding) =>
      binding.id !== id &&
      binding.brain === brain.id &&
      (binding.scope === scope ||
        binding.scope === "personal" ||
        scope === "personal" ||
        (binding.scope === "org" && scope === orgScope()) ||
        (scope === "org" && binding.scope === orgScope())),
  );
  if (twin) throw conflict(`${scopeLabel(twin.scope)} is already bound to brain ${brain.id} by binding ${twin.id}`);
  const binding: RegistryBinding = {
    id,
    brain: brain.id,
    scope,
    ...options,
    recall: flag(body.recall, "recall", existing?.recall ?? true),
    failOpen: flag(body.failOpen, "failOpen", existing?.failOpen ?? true),
    label: text(body.label ?? existing?.label ?? brain.label, "label"),
    updatedAt: change.now,
    updatedBy: change.actor,
  };
  return {
    ...record,
    bindings: existing
      ? record.bindings.map((entry) => (entry.id === id ? binding : entry))
      : [...record.bindings, binding],
  };
}

export function deleteBinding(record: MemoryRegistry, id: string): MemoryRegistry {
  if (!record.bindings.some((binding) => binding.id === id)) throw new MemoryRegistryError(404, `no binding ${id}`);
  return { ...record, bindings: record.bindings.filter((binding) => binding.id !== id) };
}

const RFC_9110_URI_LENGTH = 8_000;

export function setBrainSecret(
  record: MemoryRegistry,
  target: Pick<RegistryBrain, "id" | "url">,
  clientSecret: string,
  change: RegistryChange,
): MemoryRegistry {
  const brain = record.brains.find((entry) => entry.id === target.id);
  if (!brain || brain.url !== target.url)
    throw conflict(
      `brain ${target.id} changed after this link was made, so the secret wasn't saved; ask for a fresh link`,
    );
  if (brain.owner && clientSecret.length > RFC_9110_URI_LENGTH)
    throw invalid(
      `this brain's client secret can be at most ${RFC_9110_URI_LENGTH} characters, the request-target length RFC 9110 asks HTTP software to accept`,
    );
  return putBrain(record, target.id, { clientSecret, url: target.url }, change);
}

const MEMBER_BRAIN_FIELDS = new Set(["url", "clientId", "label"]);

export const memberBrainsOn = (record: MemoryRegistry): boolean => record.memberBrains !== false;

export const memberBrainId = (owner: string): string => `member-${hashId([owner])}`;

const memberBrainsOff = () =>
  new MemoryRegistryError(403, "member brains are turned off for this org; an org admin can turn them back on");

export function putMemberBrain(
  record: MemoryRegistry,
  owner: string,
  input: unknown,
  change: RegistryChange,
): MemoryRegistry {
  if (!memberBrainsOn(record)) throw memberBrainsOff();
  const body = object(input);
  if (body.clientSecret !== undefined) throw invalid(AGENT_SECRET_REFUSAL);
  const extra = Object.keys(body).filter((key) => !MEMBER_BRAIN_FIELDS.has(key));
  if (extra.length)
    throw invalid(`your brain takes only ${[...MEMBER_BRAIN_FIELDS].join(", ")}, not ${extra.join(", ")}`);
  const id = memberBrainId(owner);
  const existing = record.brains.find((brain) => brain.id === id);
  if (existing && existing.owner !== owner) throw conflict(`brain id ${id} is taken by another brain`);
  const stored: Record<string, unknown> = {
    url: existing?.url,
    clientId: existing?.auth.clientId,
    label: existing?.label,
  };
  const saved = Object.values({ ...stored, ...body }).reduce<number>(
    (total, value) => total + String(value ?? "").length,
    0,
  );
  if (saved > RFC_9110_URI_LENGTH)
    throw invalid(
      `your brain's ${[...MEMBER_BRAIN_FIELDS].join(", ")} together can be at most ${RFC_9110_URI_LENGTH} characters, the request-target length RFC 9110 asks HTTP software to accept`,
    );
  if (
    existing &&
    record.bindings.some((binding) => binding.id === id) &&
    Object.keys(body).every((key) => body[key] === stored[key])
  )
    return record;
  const defaults = existing ? {} : { preset: PERSONAL_PRESET, label: "Personal memory" };
  const withBrain = putBrain(record, id, { ...defaults, ...body }, change, owner);
  return withBrain.bindings.some((binding) => binding.id === id)
    ? withBrain
    : putBinding(withBrain, id, { brain: id, scope: scopeId("personal", owner), capture: "explicit" }, change);
}

export function deleteMemberBrain(record: MemoryRegistry, owner: string): MemoryRegistry {
  const id = memberBrainId(owner);
  if (!record.brains.some((brain) => brain.id === id && brain.owner === owner))
    throw new MemoryRegistryError(404, "you have no brain connected");
  return versioned({
    ...record,
    brains: record.brains.filter((brain) => brain.id !== id),
    bindings: record.bindings.filter((binding) => binding.brain !== id),
  });
}

export function setMemberBrains(record: MemoryRegistry, input: unknown): MemoryRegistry {
  const { enabled } = object(input);
  if (typeof enabled !== "boolean") throw invalid("enabled must be true or false");
  return { ...record, memberBrains: enabled };
}

export function brainRefusal(
  record: MemoryRegistry,
  brain: Pick<RegistryBrain, "id" | "owner">,
  principalId: string,
  standing: "inactive" | "org_admin" | "owner" | "member",
): string | undefined {
  if (standing === "org_admin") return undefined;
  if (standing === "owner" && !brain.owner) return undefined;
  if ((standing === "member" || standing === "owner") && brain.owner === principalId)
    return memberBrainsOn(record) ? undefined : memberBrainsOff().message;
  return `only an org admin or the brain's owner can set brain ${brain.id}'s secret`;
}

export function redactBrain({ auth, ...rest }: RegistryBrain) {
  return { ...rest, auth: { clientId: auth.clientId, hasClientSecret: !!auth.clientSecretEnc } };
}

function versioned(record: MemoryRegistry): MemoryRegistry {
  if (record.brains.some((brain) => brain.preset === SCOPE_PRESET)) return { ...record, schema: 3 };
  return { ...record, schema: record.brains.some((brain) => brain.owner) ? 2 : 1 };
}

const brainSecretName = (id: string) => `memory-brains/${id}`;

const brainSecretRefs = (registry: MemoryRegistry) => registry.brains.map((brain) => brain.auth.clientSecretEnc);

export interface MemoryRegistryStore extends RegistryContext {
  current(): Promise<{ version: string; record: unknown }>;
  resolve(record: MemoryRegistry): Promise<{ config: MemoryProviderConfig; disabled: DisabledRegistryRoute[] }>;
  update(
    change: (record: MemoryRegistry, clientSecretRef?: string) => MemoryRegistry,
    secret?: { brainId: string; value: string },
  ): Promise<MemoryRegistry>;
}

export function createMemoryRegistryStore(opts: {
  map: DurableMap<MemoryRegistry>;
  key: SecretKey;
  secrets?: SecretStore;
  overlay?: MemoryProviderConfig;
}): MemoryRegistryStore {
  const caches = perTenant<{ cached?: { version: string; record: unknown } }>(() => ({}));
  const current = async () => {
    const slot = caches();
    const version = await opts.map.version();
    if (slot.cached?.version !== version) slot.cached = { version, record: await opts.map.get(RECORD_ID) };
    return slot.cached;
  };
  const secrets = opts.secrets ?? createEncryptedSecretStore(opts.key);
  const ctx: RegistryContext = {
    overlayIds: new Set(opts.overlay?.providers.map(({ id }) => id) ?? []),
    overlayClients: new Set(
      opts.overlay?.providers.flatMap((provider) =>
        provider.type === "mcp" && provider.attestActor
          ? [provider.read, provider.write, provider.forget].flatMap((op) =>
              op ? [clientKey(provider.url, op.auth.clientId)] : [],
            )
          : [],
      ),
    ),
    key: opts.key,
    secrets,
  };
  return {
    ...ctx,
    current,
    async resolve(record) {
      return resolveMemoryRegistry(record, ctx, await openBrainSecrets(record, ctx));
    },
    async update(change, secret) {
      const clientSecretRef = secret ? await secrets.put(brainSecretName(secret.brainId), secret.value) : undefined;
      let previous: MemoryRegistry | undefined;
      let next: MemoryRegistry | undefined;
      try {
        const seen = readRegistry((await current()).record);
        if (change(seen, clientSecretRef) === seen) return seen;
        [next] = await opts.map.mutateMany([
          {
            id: RECORD_ID,
            apply: (stored) => {
              previous = readRegistry(stored);
              return versioned(change(previous, clientSecretRef));
            },
          },
        ]);
        return next!;
      } finally {
        await deleteReplacedSecrets(
          secrets,
          next ? [clientSecretRef, ...(previous ? brainSecretRefs(previous) : [])] : [clientSecretRef],
          next ? brainSecretRefs(next) : [],
        );
      }
    },
  };
}
