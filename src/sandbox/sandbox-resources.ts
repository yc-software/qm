import { tenantSandboxChoice } from "./tenant-sandbox-shape.ts";
import { perTenant } from "../tenants/cache.ts";
import { withSpeakerMembership } from "../resolution/scope-membership.ts";
import { personOrOwningBot } from "../auth/capability-token.ts";
import { webhookMark } from "../core/turn-origin.ts";
import { samePerson } from "../directory/person.ts";
import { randomUUID } from "node:crypto";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import {
  isSystemActor,
  parseScopeId,
  personalScope,
  type CommandPolicy,
  type EgressPolicy,
  type Principal,
  type Resolution,
  type ScopeId,
} from "../types.ts";
import type { ScopedConfigStore } from "../resolution/config-store.ts";
import type { IsCurrentSharedScopeMember } from "../resolution/scope-membership.ts";
import { intersectEgressPolicies } from "../resolution/egress-policy.ts";
import { isOpenScopeMember } from "../resolution/sharing-access.ts";
import {
  NoDefaultSandboxError,
  requireTenantSeparation,
  tenantMayUse,
  type SandboxBackendName,
  type SandboxBackends,
} from "./sandbox-routing.ts";
import type {
  Sandbox,
  AgentComputerSpec,
  ProvisionOptions,
  ComputerStatus,
  EgressEnforcement,
  LiveComputerLimit,
} from "./sandbox.ts";
import type { SandboxImages } from "./sandbox-settings.ts";
import type { Destination } from "../types.ts";
import { JOB_COMPUTER_SCOPE_PREFIX } from "./home-snapshot.ts";
import { claimThenBind } from "../tenants/claim.ts";
import type { LoadSample } from "./load-probe.ts";
import type { SwarmService } from "../swarms/swarm-service.ts";
import { errMessage, errText, swallow, swallowAs } from "../util/errors.ts";

export interface SandboxResource {
  id: string;
  backend: string;
  ownerScopeId: ScopeId;
  backingScopeId: string;
  name: string;
  createdBy: string;
  createdAt: string;
  legacy: boolean;
  state: "unverified" | "provisioning" | "ready" | "failed" | "retired";
  availableActions?: string[];
  cleanupPending?: boolean;
  holders?: string[];
  spec?: AgentComputerSpec;
  error?: string;
  jobOnly?: boolean;
  memoryGb?: number;
  image?: string;
  restarts?: number;
  swarmId?: string;
  personUsed?: true;
  actsAsCreator?: true;
  internalOnly?: true;
  origin?: Destination;
}

export interface SandboxAccessPlan {
  readonly resource: SandboxResource;
  readonly crossScope: boolean;
  readonly egress: EgressPolicy;
  readonly commandPolicy: CommandPolicy | null;
  readonly credentialScopeId?: ScopeId;
}

export interface SandboxDefault {
  sandboxId: string | null;
}

interface SandboxProviderProfile {
  name: string;
  spec?: AgentComputerSpec;
  egressEnforcement?: EgressEnforcement;
  sizesMemory?: boolean;
  images?: string[];
  actions: string[];
}

type OpenedComputer = Pick<SandboxResource, "id" | "backend">;

export interface SandboxResources {
  profiles(): SandboxProviderProfile[];
  forTurn(turn: { actorId: string; scopeId: ScopeId; isCurrent: () => Promise<boolean> }): SandboxResources;
  initialize(): Promise<void>;
  list(
    actorId: string,
    scopeId: ScopeId,
  ): Promise<{
    sandboxes: SandboxResource[];
    defaultSandboxId: string | null;
    defaultMode: "none" | "selected";
    providers: SandboxProviderProfile[];
  }>;
  create(
    actorId: string,
    scopeId: ScopeId,
    backend: string,
    name?: string,
    reservationId?: string,
    jobOnly?: boolean,
    machine?: { memoryGb?: number; image?: string },
    swarmId?: string,
    personUsed?: boolean,
    turn?: MemberTurn,
    origin?: Destination,
  ): Promise<SandboxResource>;
  eachJobComputer(work: (computer: SandboxResource) => Promise<void>): Promise<void>;
  retireJobComputer(id: string, seenState: SandboxResource["state"]): Promise<void>;
  access(actorId: string, id: string): Promise<SandboxResource>;
  status(actorId: string, id: string): Promise<ComputerStatus>;
  restart(actorId: string, id: string, memoryGb?: number, image?: string | null): Promise<void>;
  restartMachine(record: SandboxResource): Promise<void>;
  imageFor(backingScopeId: string, sandboxId?: string): Promise<string | undefined>;
  ownerOf(backingScopeId: string): Promise<ScopeId>;
  creatorOf(backingScopeId: string): Promise<string | undefined>;
  createdBy(backingScopeId: string): Promise<string | undefined>;
  retire(actorId: string, id: string): Promise<void>;
  notePersonUse(id: string): Promise<SandboxResource>;
  use<T>(computer: OpenedComputer, action: () => Promise<T>, lock?: "shared" | "exclusive"): Promise<T>;
  hold(id: string, runId: string): Promise<void>;
  recordLoad(id: string, sample: LoadSample): Promise<void>;
  load(id: string): Promise<LoadSample | null>;
  release(id: string, runId: string | undefined, isLive: (runId: string) => Promise<boolean>): Promise<boolean>;
  setDefault(actorId: string, scopeId: ScopeId, id: string | null): Promise<void>;
  resolve(scopeId: ScopeId): Promise<SandboxResource | null>;
  get(id: string): Promise<SandboxResource>;
  getMany(ids: readonly string[]): Promise<SandboxResource[]>;
  defaultBackend(): Promise<SandboxBackendName>;
}

export interface MemberTurn {
  actsAsMember: boolean;
  internalAudience: boolean;
  webhook: boolean;
}

export class SandboxAccessError extends Error {}

export class BotComputerRefusedError extends SandboxAccessError {
  constructor() {
    super("a Slack bot's turn can use only a computer it made that no person has used");
  }
}

const JOB_ONLY_REFUSAL =
  "this computer belongs to a background job that uses private credentials; only that job's own controls can reach it";

export const ACTS_AS_CREATOR_REFUSAL =
  "this kind of computer acts as the person who created it: its creator makes it in a turn they send themselves, and then any of the organization's own members can use it, but only from the conversation it was made in (a direct conversation's stays with its owner), never by webhook work, including a cron, loop or swarm that a webhook or connection watch created, changed or ran (if it only ran a cron or loop, or touched one loop item, your own later runs and other items can still use it; if it created or changed the cron or loop, delete that and make it again yourself; start a swarm in another thread of the same channel or direct conversation), and it is never a default, background-job or swarm computer";

const OUTSIDE_AUDIENCE_REFUSAL =
  "this computer is only for conversations whose members are all the organization's own people; this conversation includes someone from outside, so use another computer";

const liveLimitRefusal = (where: string, max: number): string =>
  `${where} already has ${max} live computers of this kind, the most allowed; reuse one of them or retire one before creating another`;

const INTERNAL_ONLY_REFUSAL =
  "this computer takes commands only from the organization's own members, and this turn's sender is not one; a member must run this, or use another computer";

export const INTERNAL_ONLY_PLACEMENT_REFUSAL =
  "this computer takes commands only from the organization's own members, so it is never a default, background-job or swarm computer; name it with sandbox_id";

const actsAsAnother = (record: SandboxResource, actorId: string): boolean =>
  record.actsAsCreator === true &&
  parseScopeId(record.ownerScopeId).kind === "personal" &&
  !samePerson(record.createdBy, actorId);

const membersOnly = (record: { internalOnly?: boolean; actsAsCreator?: boolean }): boolean =>
  record.internalOnly === true || record.actsAsCreator === true;

function memberTurnRefusal(
  record: { internalOnly?: boolean; actsAsCreator?: boolean },
  actorId: string,
  turn: MemberTurn | undefined,
): string | undefined {
  if (!membersOnly(record)) return undefined;
  const refusal = record.actsAsCreator ? ACTS_AS_CREATOR_REFUSAL : INTERNAL_ONLY_REFUSAL;
  if (!turn?.actsAsMember || isSystemActor(actorId)) return refusal;
  if (!turn.internalAudience) return OUTSIDE_AUDIENCE_REFUSAL;
  if (record.actsAsCreator && turn.webhook) return ACTS_AS_CREATOR_REFUSAL;
  return undefined;
}

export function capabilityComputerRefusal(
  record: SandboxResource,
  capability: {
    actorId: string;
    scopeId: string;
    actAsActor?: boolean;
    botActor?: boolean;
    internalAudience?: boolean;
    origin?: string;
    webhookOrigin?: true;
  },
): string | undefined {
  if (record.actsAsCreator && record.ownerScopeId !== capability.scopeId) return ACTS_AS_CREATOR_REFUSAL;
  return memberTurnRefusal(record, capability.actorId, {
    actsAsMember: capability.actAsActor === true && capability.botActor !== true,
    internalAudience: capability.internalAudience === true,
    webhook: webhookMark(capability).webhookOrigin === true,
  });
}

export async function preferredBackend(resources: SandboxResources, scopeId: ScopeId): Promise<string> {
  const current = (await resources.resolve(scopeId))?.backend;
  const profile = resources.profiles().find(({ name }) => name === current);
  const closed = profile && !profile.actions.includes("create");
  return current && !closed ? current : resources.defaultBackend();
}

export function botMayUseComputers(
  swarms: Pick<SwarmService, "botMayUseComputer"> | undefined,
  turn: { actorId: string; threadRef: string; sessionId: string },
): (computer: SandboxResource) => Promise<boolean> {
  return async (computer) =>
    computer.swarmId
      ? !!swarms && (await swarms.botMayUseComputer(computer, turn))
      : personOrOwningBot(
          { actorId: turn.actorId, botActor: true },
          async () => !computer.personUsed && samePerson(computer.createdBy, turn.actorId),
        );
}

export async function accessConversationSandbox(
  resources: SandboxResources | undefined,
  actorId: string,
  id: string,
  canUseScope: (scope: ScopeId) => boolean | Promise<boolean>,
  botMayUse?: (resource: SandboxResource) => Promise<boolean>,
): Promise<SandboxResource> {
  if (!id.trim()) throw new SandboxAccessError("sandbox_id must be a non-empty sandbox ID");
  const resource = await resources?.access(actorId, id);
  const refusal = await sandboxRefusal(resource, canUseScope, botMayUse);
  if (refusal) throw refusal;
  return resource!;
}

function memoizedScopeCheck(check: (scope: ScopeId) => Promise<boolean>): (scope: ScopeId) => Promise<boolean> {
  const decisions = new Map<ScopeId, Promise<boolean>>();
  return (scope) => {
    let decision = decisions.get(scope);
    if (!decision) decisions.set(scope, (decision = check(scope)));
    return decision;
  };
}

async function sandboxRefusal(
  resource: SandboxResource | undefined,
  canUseScope: (scope: ScopeId) => boolean | Promise<boolean>,
  botMayUse?: (resource: SandboxResource) => Promise<boolean>,
): Promise<Error | undefined> {
  if (!resource || resource.state === "retired" || !(await canUseScope(resource.ownerScopeId)))
    return new SandboxAccessError("sandbox access is no longer authorized in this conversation");
  if (botMayUse && !(await botMayUse(resource))) return new BotComputerRefusedError();
}

export async function assertBotMayUseComputer(
  resources: Pick<SandboxResources, "get" | "resolve"> | undefined,
  scopeId: ScopeId,
  sandboxId: string | undefined,
  botMayUse: ((resource: SandboxResource) => Promise<boolean>) | undefined,
): Promise<void> {
  if (!botMayUse) return;
  if (!sandboxId) {
    await defaultComputer(resources, scopeId, botMayUse);
    return;
  }
  const resource = await resources?.get(sandboxId);
  if (resource && !(await botMayUse(resource))) throw new BotComputerRefusedError();
}

export async function defaultComputer(
  resources: Pick<SandboxResources, "resolve"> | undefined,
  scopeId: ScopeId,
  botMayUse: ((resource: SandboxResource) => Promise<boolean>) | undefined,
  createDefault?: () => Promise<SandboxResource>,
): Promise<SandboxResource | undefined> {
  if (!resources) return;
  const resource = (await resources.resolve(scopeId)) ?? (await createDefault?.());
  if (!resource) throw new NoDefaultSandboxError();
  if (botMayUse && !(await botMayUse(resource))) throw new BotComputerRefusedError();
  return resource;
}

export function createSandboxResources(opts: {
  upgrade?: () => Promise<void>;
  records: DurableMap<SandboxResource>;
  loads: DurableMap<LoadSample>;
  defaults: DurableMap<SandboxDefault>;
  backends: SandboxBackends;
  defaultBackend: SandboxBackendName;
  images?: SandboxImages;
  closedBackends?: SandboxBackendName[];
  provisionOptions?: (scopeId: string) => Promise<ProvisionOptions>;
  beforeDefaultChange?: (scopeId: string) => Promise<void>;
  beforeRetire?: (record: SandboxResource) => Promise<void>;
  lock: AdvisoryLock;
  canUseScope(actorId: string, scopeId: ScopeId): Promise<boolean>;
}): SandboxResources {
  const upgraded = perTenant<{ done?: Promise<void> }>(() => ({}));
  const initialize = async (): Promise<void> => {
    if (!opts.upgrade) return;
    const state = upgraded();
    state.done ??= opts.upgrade().catch((error: unknown) => {
      state.done = undefined;
      throw error;
    });
    await state.done;
  };
  const closed = new Set<string>(opts.closedBackends);
  const actionsFor = (backend: Sandbox | undefined, name: string): string[] => {
    if (!backend) return [];
    return [
      ...(closed.has(name) ? [] : ["create"]),
      ...(backend.computerStatus ? ["status"] : []),
      ...(backend.restartComputer ? ["restart"] : []),
      ...(backend.destroyScope ? ["retire"] : []),
    ];
  };
  const provider = (name: string): Sandbox | undefined => {
    if (!Object.hasOwn(opts.backends, name)) return undefined;
    requireTenantSeparation(name);
    return opts.backends[name];
  };
  const authorize = async (actorId: string, scopeId: ScopeId): Promise<void> => {
    if (!parseScopeId(scopeId).kind || !(await opts.canUseScope(actorId, scopeId)))
      throw new SandboxAccessError("sandbox access requires permission to use its owning scope");
  };
  const get = async (id: string): Promise<SandboxResource> => {
    await initialize();
    const record = await opts.records.get(id);
    if (!record) throw new SandboxAccessError(`sandbox not found: ${id}`);
    return record;
  };
  const agentRecord = async (actorId: string, id: string, retiring = false): Promise<SandboxResource> => {
    const record = await get(id);
    if (record.jobOnly) throw new SandboxAccessError(JOB_ONLY_REFUSAL);
    if (!retiring && actsAsAnother(record, actorId)) throw new SandboxAccessError(ACTS_AS_CREATOR_REFUSAL);
    await authorize(actorId, record.ownerScopeId);
    return record;
  };
  const destroy = async (current: SandboxResource): Promise<void> => {
    const backend = opts.backends[current.backend];
    if (!backend?.destroyScope) throw new Error(`sandbox retirement unavailable: ${current.backend}`);
    const retiring = { ...current, state: "retired" as const, cleanupPending: true };
    await opts.records.put(current.id, retiring);
    try {
      await backend.destroyScope(current.backingScopeId);
      await opts.records.put(current.id, { ...retiring, cleanupPending: false, error: undefined });
    } catch (error) {
      await opts.records.put(current.id, { ...retiring, error: String(error) });
      throw error;
    }
  };
  const use = async <T>(
    { id, backend }: OpenedComputer,
    action: () => Promise<T>,
    lock?: "shared" | "exclusive",
  ): Promise<T> => {
    const guarded = async (): Promise<T> => {
      const current = await get(id);
      if (current.state === "retired") throw new Error("sandbox has been retired");
      if (current.backend !== backend)
        throw new Error(`sandbox ${id} moved from ${backend} to ${current.backend}; open it again to use it`);
      return action();
    };
    if (!lock) return guarded();
    const key = `sandbox-resource:${id}`;
    return lock === "shared" ? opts.lock.withSharedLock(key, guarded) : opts.lock.withLock(key, guarded);
  };
  const profiles = (): SandboxProviderProfile[] =>
    Object.entries(opts.backends)
      .filter(([name, backend]) => !!backend && tenantMayUse(name))
      .map(([name, backend]) => ({
        name,
        ...(backend.profile.spec ? { spec: backend.profile.spec } : {}),
        ...(backend.profile.egressEnforcement ? { egressEnforcement: backend.profile.egressEnforcement } : {}),
        ...(backend.profile.sizesMemory ? { sizesMemory: true } : {}),
        ...(offered(name).length ? { images: offered(name) } : {}),
        actions: actionsFor(backend, name),
      }));
  const images = opts.images ?? {};
  const refOn = (image: string, backend: string): string | undefined =>
    Object.entries(images[image] ?? {}).find(([name]) => name === backend)?.[1];
  const offered = (backend: string): string[] => Object.keys(images).filter((name) => refOn(name, backend));
  const checkMemory = (backend: Sandbox, memoryGb: number | undefined): void => {
    if (memoryGb === undefined) return;
    if (!backend.profile.sizesMemory) throw new Error(`${backend.profile.backend} computers take no memory size`);
  };
  const imageRef = (
    { backend, image }: Pick<SandboxResource, "backend" | "image">,
    remedy = "",
  ): string | undefined => {
    if (image === undefined) return undefined;
    if (!Object.hasOwn(images, image))
      throw new Error(
        `unknown image ${image}; configured images: ${Object.keys(images).join(", ") || "none"}${remedy}`,
      );
    const ref = refOn(image, backend);
    if (ref) return ref;
    const elsewhere = Object.keys(opts.backends).filter((name) => offered(name).includes(image));
    const where = elsewhere.length ? `; it is available on ${elsewhere.join(", ")}` : "";
    throw new Error(`image ${image} is not set up for ${backend}${where}${remedy}`);
  };
  const recentlyUsed = async (record: SandboxResource): Promise<boolean> => {
    const idleMs = opts.backends[record.backend]?.profile.liveLimit?.idleMs;
    if (idleMs === undefined || Date.now() - Date.parse(record.createdAt) < idleMs) return true;
    return Date.now() - ((await opts.loads.get(record.id))?.sampledAt ?? 0) < idleMs;
  };
  const checkLiveLimit = async (limit: LiveComputerLimit, scopeId: ScopeId): Promise<void> => {
    const candidates = (await opts.records.all()).filter(
      (record) =>
        !record.jobOnly &&
        (record.state === "provisioning" || record.state === "ready" || record.state === "unverified") &&
        opts.backends[record.backend]?.profile.liveLimit?.group === limit.group,
    );
    const live = (
      await Promise.all(candidates.map(async (record) => ((await recentlyUsed(record)) ? record : null)))
    ).filter((record): record is SandboxResource => record !== null);
    if (
      limit.perScope !== undefined &&
      live.filter((record) => record.ownerScopeId === scopeId).length >= limit.perScope
    )
      throw new SandboxAccessError(liveLimitRefusal("this conversation", limit.perScope));
    if (limit.total !== undefined && live.length >= limit.total)
      throw new SandboxAccessError(liveLimitRefusal("the organization", limit.total));
  };
  const backedBy = async (backingScopeId: string): Promise<SandboxResource | undefined> => {
    const prefix = ["sandbox-", JOB_COMPUTER_SCOPE_PREFIX].find((p) => backingScopeId.startsWith(p));
    const record = prefix ? await opts.records.get(backingScopeId.slice(prefix.length)) : null;
    return record?.backingScopeId === backingScopeId ? record : undefined;
  };
  const restartMachine = async (record: SandboxResource, memoryGb?: number, image?: string | null): Promise<void> => {
    const backend = opts.backends[record.backend]!;
    const nextImage = image === undefined ? record.image : (image ?? undefined);
    if (backend.profile.changesImageOnRestart)
      imageRef({ backend: record.backend, image: nextImage }, "; restart with image null for the default");
    const countRestart = (patch: Partial<SandboxResource> = {}): Promise<unknown> =>
      opts.records.update(record.id, (current) => ({ ...current, ...patch, restarts: (current.restarts ?? 0) + 1 }));
    await use(
      record,
      async () => {
        await countRestart();
        try {
          await backend.restartComputer!(record.backingScopeId, memoryGb ?? record.memoryGb);
        } catch (error) {
          await countRestart().catch(swallowAs("sandbox-resources: count failed restart", undefined));
          throw error;
        }
        await countRestart({
          ...(memoryGb !== undefined ? { memoryGb } : {}),
          ...(image !== undefined ? { image: nextImage, spec: backend.profile.spec } : {}),
        });
      },
      "exclusive",
    );
  };
  return {
    profiles,
    restartMachine,
    async imageFor(backingScopeId, sandboxId) {
      const record = sandboxId ? await opts.records.get(sandboxId) : await backedBy(backingScopeId);
      return record ? imageRef(record) : undefined;
    },
    async ownerOf(backingScopeId) {
      const { kind, ref } = parseScopeId(backingScopeId);
      if (kind && ref) return backingScopeId;
      const record = await backedBy(backingScopeId);
      if (!record) throw new Error("Home snapshot needs a known computer owner");
      return record.ownerScopeId;
    },
    async creatorOf(backingScopeId) {
      const record = await backedBy(backingScopeId);
      return record?.actsAsCreator ? record.createdBy : undefined;
    },
    async createdBy(backingScopeId) {
      return (await backedBy(backingScopeId))?.createdBy;
    },
    forTurn: (turn) =>
      createSandboxResources({
        ...opts,
        canUseScope: async (actorId, scopeId) =>
          withSpeakerMembership(opts.canUseScope, { ...turn, verified: await turn.isCurrent() })(actorId, scopeId),
      }),
    async defaultBackend() {
      const choice = await tenantSandboxChoice({ backend: opts.defaultBackend, scopeBackends: {} });
      const backend = closed.has(choice.backend) ? opts.defaultBackend : choice.backend;
      if (!opts.backends[backend])
        throw new Error(`sandbox backend unavailable: ${backend}; this deployment does not run it`);
      return backend;
    },
    initialize,
    get,
    async getMany(ids) {
      await initialize();
      return opts.records.getMany(ids);
    },
    use,
    recordLoad: (id, sample) => opts.loads.put(id, sample),
    load: (id) => opts.loads.get(id),
    async hold(id, runId) {
      await opts.records.update(id, (current) =>
        current.holders?.includes(runId) ? current : { ...current, holders: [...(current.holders ?? []), runId] },
      );
    },
    async release(id, runId, isLive) {
      const record = runId
        ? await opts.records.update(id, (current) => ({
            ...current,
            holders: (current.holders ?? []).filter((holder) => holder !== runId),
          }))
        : await opts.records.get(id);
      const others = record?.holders ?? [];
      const live = await Promise.all(others.map(isLive));
      const ended = others.filter((_, index) => !live[index]);
      if (ended.length)
        await opts.records.update(id, (current) => ({
          ...current,
          holders: (current.holders ?? []).filter((holder) => !ended.includes(holder)),
        }));
      return live.includes(true);
    },
    async retire(actorId, id) {
      await initialize();
      const record = await agentRecord(actorId, id, true);
      await opts.lock.withLock(`sandbox-resource:${id}`, () =>
        opts.lock.withLock(`sandbox-default:${record.ownerScopeId}`, async () => {
          const current = await get(id);
          if (current.state === "retired" && !current.cleanupPending && !current.error) return;
          const selected = await opts.defaults.get(current.ownerScopeId);
          if (selected?.sandboxId === id)
            throw new Error("unset or change this scope's default before retiring its computer");
          await opts.beforeRetire?.(current);
          await destroy(current);
        }),
      );
    },
    async notePersonUse(id) {
      const record = await get(id);
      if (record.personUsed) return record;
      return (await opts.records.update(id, (current) => ({ ...current, personUsed: true }))) ?? record;
    },
    async eachJobComputer(work) {
      await claimThenBind(opts.records.claimTenants, async () => {
        await initialize();
        for (const record of await opts.records.all()) if (record.jobOnly) await work(record);
      });
    },
    async retireJobComputer(id, seenState) {
      await opts.lock.withLock(`sandbox-resource:${id}`, async () => {
        const current = await get(id);
        if (!current.jobOnly || current.state !== seenState) return;
        await destroy(current);
        await Promise.all([opts.records.delete(id), opts.loads.delete(id)]);
      });
    },
    access: agentRecord,
    async status(actorId, id) {
      const record = await agentRecord(actorId, id);
      const backend = provider(record.backend);
      if (!backend?.computerStatus) throw new Error(`sandbox status unavailable: ${record.backend}`);
      return use(record, () => backend.computerStatus!(record.backingScopeId));
    },
    async restart(actorId, id, memoryGb, image) {
      await initialize();
      const record = await agentRecord(actorId, id);
      if (record.state === "retired") throw new Error("sandbox has been retired");
      const backend = provider(record.backend);
      if (!backend?.restartComputer) throw new Error(`sandbox restart unavailable: ${record.backend}`);
      checkMemory(backend, memoryGb);
      if (image !== undefined && !backend.profile.changesImageOnRestart)
        throw new Error(
          `a restart cannot change the image on ${record.backend}; create another computer to use a different one`,
        );
      await restartMachine(record, memoryGb, image);
    },
    async resolve(scopeId) {
      await initialize();
      const route = await opts.defaults.get(scopeId);
      return route?.sandboxId ? get(route.sandboxId) : null;
    },
    async list(actorId, scopeId) {
      await authorize(actorId, scopeId);
      await initialize();
      const route = await opts.defaults.get(scopeId);
      const sandboxes: SandboxResource[] = [];
      const canUse = memoizedScopeCheck((scope) => opts.canUseScope(actorId, scope));
      for (const record of await opts.records.all()) {
        if (record.jobOnly || !(await canUse(record.ownerScopeId))) continue;
        const backend = opts.backends[record.backend];
        const mayUse = !actsAsAnother(record, actorId) && tenantMayUse(record.backend);
        let availableActions = actionsFor(backend, record.backend).filter(
          (action) => action !== "create" && (action === "retire" || mayUse),
        );
        if (record.state === "retired")
          availableActions = (record.cleanupPending || record.error) && backend?.destroyScope ? ["retire"] : [];
        sandboxes.push({ ...record, holders: undefined, origin: undefined, restarts: undefined, availableActions });
      }
      return {
        sandboxes,
        defaultSandboxId: route?.sandboxId ?? null,
        defaultMode: route?.sandboxId ? "selected" : "none",
        providers: profiles(),
      };
    },
    async create(actorId, scopeId, backend, name, reservationId, jobOnly, machine, swarmId, personUsed, turn, origin) {
      await initialize();
      await authorize(actorId, scopeId);
      const sandbox = provider(backend);
      if (!sandbox) throw new Error(`sandbox backend unavailable: ${backend}`);
      const actsAsCreator = sandbox.profile.actsAsCreator === true;
      const internalOnly = sandbox.profile.internalOnly === true;
      if (actsAsCreator && (jobOnly || swarmId)) throw new SandboxAccessError(ACTS_AS_CREATOR_REFUSAL);
      if (internalOnly && (jobOnly || swarmId)) throw new SandboxAccessError(INTERNAL_ONLY_PLACEMENT_REFUSAL);
      if (actsAsCreator || (internalOnly && turn)) {
        const refusal = memberTurnRefusal({ actsAsCreator, internalOnly }, actorId, turn);
        if (refusal) throw new SandboxAccessError(refusal);
      }
      const { memoryGb, image } = machine ?? {};
      checkMemory(sandbox, memoryGb);
      imageRef({ backend, image });
      if (jobOnly && !sandbox.destroyScope)
        throw new Error(
          `background jobs with private credentials need a computer that ${backend} can retire; run the command in the foreground`,
        );
      const id = reservationId ?? randomUUID();
      if (!/^[a-zA-Z0-9-]{1,80}$/.test(id)) throw new Error("invalid sandbox reservation");
      const record: SandboxResource = {
        id,
        backend,
        ownerScopeId: scopeId,
        backingScopeId: jobOnly ? `${JOB_COMPUTER_SCOPE_PREFIX}${id}` : `sandbox-${id}`,
        name: name?.trim().slice(0, 120) || backend,
        createdBy: actorId,
        createdAt: new Date().toISOString(),
        legacy: false,
        state: "provisioning",
        ...(jobOnly ? { jobOnly } : {}),
        ...(memoryGb ? { memoryGb } : {}),
        ...(image ? { image } : {}),
        ...(swarmId ? { swarmId } : {}),
        ...(personUsed ? { personUsed } : {}),
        ...(actsAsCreator ? { actsAsCreator } : {}),
        ...(internalOnly ? { internalOnly } : {}),
        ...(origin ? { origin } : {}),
      };
      return opts.lock.withLock(`sandbox-resource:${id}`, async () => {
        const existing = await opts.records.get(id);
        if (existing) {
          if (
            existing.ownerScopeId !== scopeId ||
            existing.backend !== backend ||
            (actsAsCreator && !samePerson(existing.createdBy, actorId))
          )
            throw new Error("sandbox reservation ownership mismatch");
          if (existing.state === "ready") return existing;
          if (existing.state === "retired") throw new Error("sandbox reservation is retired");
        }
        if (!existing && closed.has(backend))
          throw new Error(
            `${backend} takes no new computers here; existing ones keep working. Choose another provider`,
          );
        if (existing)
          await opts.records.update(id, (current) => ({
            ...current,
            ...record,
            createdBy: current.createdBy,
            error: undefined,
          }));
        else if (sandbox.profile.liveLimit)
          await opts.lock.withLock(`sandbox-live-limit:${sandbox.profile.liveLimit.group}`, async () => {
            await checkLiveLimit(sandbox.profile.liveLimit!, scopeId);
            await opts.records.put(id, record);
          });
        else await opts.records.put(id, record);
        try {
          await sandbox.provision(record.backingScopeId, {
            ...(await opts.provisionOptions?.(scopeId)),
            ...(memoryGb ? { memoryGb } : {}),
          });
          return (await opts.records.update(id, (current) => ({
            ...current,
            state: "ready",
            spec: sandbox.profile.spec,
          })))!;
        } catch (error) {
          console.error("%s", `[sandbox] resource ${id} failed:`, errMessage(error));
          await opts.records.update(id, (current) => ({
            ...current,
            state: "failed",
            error: errText(error),
          }));
          throw error;
        }
      });
    },
    async setDefault(actorId, scopeId, id) {
      await initialize();
      await authorize(actorId, scopeId);
      await opts.lock.withLock(`sandbox-default:${scopeId}`, async () => {
        if (id !== null) {
          const record = await agentRecord(actorId, id);
          if (record.state === "retired") throw new Error("sandbox has been retired");
          if (record.actsAsCreator) throw new SandboxAccessError(ACTS_AS_CREATOR_REFUSAL);
          if (record.internalOnly) throw new SandboxAccessError(INTERNAL_ONLY_PLACEMENT_REFUSAL);
          if (record.ownerScopeId !== scopeId)
            throw new Error(
              "the default sandbox must belong to this scope; use sandbox_id for another authorized scope",
            );
        }
        await opts.beforeDefaultChange?.(scopeId);
        await opts.defaults.put(scopeId, { sandboxId: id });
      });
    },
  };
}

export function createTurnSandboxAccess(ctx: {
  deps: {
    sandboxResources?: SandboxResources;
    config?: ScopedConfigStore;
    isCurrentSharedScopeMember?: IsCurrentSharedScopeMember;
  };
  actor: Principal;
  resolution: Resolution;
  scopeId: ScopeId;
  audienceScopeId?: ScopeId;
  openResourceAccess?: boolean;
  botActor?: boolean;
  botMayUse?: (resource: SandboxResource) => Promise<boolean>;
  internalAudience?: boolean;
  webhook?: boolean;
}) {
  const { deps, actor, resolution, scopeId, openResourceAccess, botMayUse } = ctx;
  const actsAsMember = actor.type === "internal" && !ctx.botActor;
  const memberTurn: MemberTurn = {
    actsAsMember,
    internalAudience: ctx.internalAudience === true,
    webhook: ctx.webhook === true,
  };
  const writableScopeId = resolution.writableScopeId;
  const canUseSandboxScope = async (target: ScopeId): Promise<boolean> => {
    if (target === writableScopeId || target === scopeId || target === resolution.personaScopeId) return true;
    if (!openResourceAccess || actor.type !== "internal" || !deps.config || !deps.isCurrentSharedScopeMember)
      return false;
    const personal = personalScope(actor.id);
    for (const scope of new Set([scopeId, target])) {
      if (scope === personal) {
        if ((await deps.config.resolveSharingPostureDurable(personal, scope)) !== "open") return false;
      } else if (
        !(await isOpenScopeMember({
          actorId: actor.id,
          scope,
          config: deps.config,
          isCurrentSharedScopeMember: deps.isCurrentSharedScopeMember,
        }))
      )
        return false;
    }
    return true;
  };
  const accessResource = async (id: string): Promise<SandboxAccessPlan> => {
    const resource = await accessConversationSandbox(
      deps.sandboxResources,
      actor.id,
      id,
      canUseSandboxScope,
      botMayUse,
    );
    const crossScope = resource.ownerScopeId !== writableScopeId && resource.ownerScopeId !== scopeId;
    if (resource.actsAsCreator && crossScope) throw new SandboxAccessError(ACTS_AS_CREATOR_REFUSAL);
    const refusal = memberTurnRefusal(resource, actor.id, memberTurn);
    if (refusal) throw new SandboxAccessError(refusal);
    if (!crossScope) return { resource, crossScope: false, egress: resolution.egress, commandPolicy: null };
    await deps.config!.refreshSecurity([resource.ownerScopeId]);
    const credentialScopeId = resource.ownerScopeId === personalScope(actor.id) ? resource.ownerScopeId : undefined;
    return {
      resource,
      crossScope: true,
      egress: intersectEgressPolicies(resolution.egress, deps.config!.getEgress(resource.ownerScopeId)),
      commandPolicy: deps.config!.getCommandPolicy(resource.ownerScopeId),
      ...(credentialScopeId ? { credentialScopeId } : {}),
    };
  };
  const usableResources = async (records: readonly SandboxResource[]): Promise<SandboxResource[]> => {
    const canUse = memoizedScopeCheck(canUseSandboxScope);
    const usable: SandboxResource[] = [];
    for (const record of records) {
      const refusal = await sandboxRefusal(record, canUse, botMayUse).catch(
        (error: unknown) => (swallow("sandbox inventory: access check", error), error),
      );
      const crossScope = record.ownerScopeId !== writableScopeId && record.ownerScopeId !== scopeId;
      if (
        !refusal &&
        !actsAsAnother(record, actor.id) &&
        !(record.actsAsCreator && crossScope) &&
        !memberTurnRefusal(record, actor.id, memberTurn)
      )
        usable.push(record);
    }
    return usable;
  };
  const jobComputerPlan = async (resource: SandboxResource): Promise<SandboxAccessPlan> => {
    if (botMayUse && !(await botMayUse(resource))) throw new BotComputerRefusedError();
    return { resource, crossScope: false, egress: resolution.egress, commandPolicy: null };
  };
  return { accessResource, usableResources, jobComputerPlan, memberTurn };
}
