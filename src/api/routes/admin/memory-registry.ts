import {
  AGENT_SECRET_REFUSAL,
  deleteBinding,
  deleteBrain,
  memberBrainsOn,
  MemoryRegistryError,
  putBinding,
  putBrain,
  readRegistry,
  redactBrain,
  REGISTRY_ERRORS,
  setMemberBrains,
  type MemoryRegistry,
  type MemoryRegistryStore,
  type RegistryChange,
} from "../../../memory/registry.ts";
import { sendJson } from "../../http.ts";
import type { ApiCtx } from "../route.ts";
import { actionApproved } from "../../action-approval.ts";
import { audit, authorizeAdmin, isObj, orgScope } from "../shared.ts";

async function registryAdmin(ctx: ApiCtx) {
  const actor = await authorizeAdmin(ctx, orgScope(ctx.deps));
  if (!actor) return null;
  return { actor, registry: ctx.deps.memoryRegistry };
}

function memberBrainIds(record: MemoryRegistry): Set<string> {
  return new Set(record.brains.filter((brain) => brain.owner).map((brain) => brain.id));
}

function forbidMemberBrain(record: MemoryRegistry, brainId: unknown, orgOnly: boolean): void {
  if (orgOnly && typeof brainId === "string" && record.brains.some((brain) => brain.id === brainId && brain.owner))
    throw new MemoryRegistryError(403, "org admin access required");
}

async function view(record: MemoryRegistry, registry: MemoryRegistryStore, orgOnly = false) {
  const hidden = orgOnly ? memberBrainIds(record) : null;
  const scoped: MemoryRegistry = hidden
    ? {
        ...record,
        brains: record.brains.filter((brain) => !brain.owner),
        bindings: record.bindings.filter((binding) => !hidden.has(binding.brain)),
      }
    : record;
  return {
    memberBrains: memberBrainsOn(scoped),
    brains: scoped.brains.map(redactBrain),
    bindings: scoped.bindings,
    disabled: (await registry.resolve(scoped)).disabled,
    overlay: [...registry.overlayIds],
  };
}

export function registryError(ctx: ApiCtx, error: unknown): void {
  if (!(error instanceof MemoryRegistryError)) throw error;
  sendJson(ctx.res, error.status, { error: REGISTRY_ERRORS[error.status], message: error.message });
}

export async function writeRegistry(
  ctx: ApiCtx,
  write: {
    actor: string;
    registry: MemoryRegistryStore;
    action: string;
    resource: string;
    apply: (record: MemoryRegistry, change: RegistryChange) => MemoryRegistry;
    show: (record: MemoryRegistry) => object | Promise<object>;
    brainId?: string;
  },
): Promise<void> {
  const { actor, registry } = write;
  try {
    const clientSecret = isObj(ctx.body) ? ctx.body.clientSecret : undefined;
    const secret =
      write.brainId && typeof clientSecret === "string" && clientSecret.trim()
        ? { brainId: write.brainId, value: clientSecret }
        : undefined;
    const record = await registry.update(
      (current, clientSecretRef) =>
        write.apply(current, {
          ...registry,
          actor,
          now: Date.now(),
          ...(clientSecretRef ? { clientSecretRef } : {}),
        }),
      secret,
    );
    audit(ctx, {
      principalId: actor,
      action: write.action,
      resource: write.resource,
      scopeLabel: orgScope(ctx.deps),
    });
    return sendJson(ctx.res, 200, { ok: true, ...(await write.show(record)) });
  } catch (error) {
    return registryError(ctx, error);
  }
}

async function change(
  ctx: ApiCtx,
  action: string,
  apply: (record: MemoryRegistry, change: RegistryChange, orgOnly: boolean) => MemoryRegistry,
  brainId?: string,
  signOff?: (record: MemoryRegistry) => string | undefined,
): Promise<void> {
  const authorized = await registryAdmin(ctx);
  if (!authorized) return;
  const { actor, registry } = authorized;
  const summary = ctx.capability && signOff?.(readRegistry((await registry.current()).record));
  if (summary && !(await actionApproved(ctx, { summary }))) return;
  const orgOnly = actor.role === "owner";
  return writeRegistry(ctx, {
    actor: actor.id,
    registry,
    action,
    resource: ctx.params.id ?? "memory-registry",
    apply: (record, c) => apply(record, c, orgOnly),
    show: (record) => view(record, registry, orgOnly),
    ...(brainId ? { brainId } : {}),
  });
}

async function read(ctx: ApiCtx, pick?: (full: Awaited<ReturnType<typeof view>>) => object | undefined): Promise<void> {
  const authorized = await registryAdmin(ctx);
  if (!authorized) return;
  const { actor, registry } = authorized;
  audit(ctx, {
    principalId: actor.id,
    action: "memory-registry.read",
    resource: ctx.params.id ?? "memory-registry",
    scopeLabel: orgScope(ctx.deps),
  });
  let full: Awaited<ReturnType<typeof view>>;
  try {
    full = await view(readRegistry((await registry.current()).record), registry, actor.role === "owner");
  } catch (error) {
    return registryError(ctx, error);
  }
  const found = pick ? pick(full) : full;
  return found ? sendJson(ctx.res, 200, found) : sendJson(ctx.res, 404, { error: "not_found" });
}

export const getMemoryRegistry = (ctx: ApiCtx) => read(ctx);

export const getMemoryBrain = (ctx: ApiCtx) =>
  read(ctx, (full) => {
    const brain = full.brains.find(({ id }) => id === ctx.params.id);
    return brain && { ...brain, disabled: full.disabled.filter(({ provider }) => provider === brain.id) };
  });

export const getMemoryBinding = (ctx: ApiCtx) =>
  read(ctx, (full) => {
    const binding = full.bindings.find(({ id }) => id === ctx.params.id);
    return binding && { ...binding, disabled: full.disabled.filter((route) => route.binding === binding.id) };
  });

function putAgentBrain(record: MemoryRegistry, id: string, body: unknown, c: RegistryChange): MemoryRegistry {
  if ((body as { clientSecret?: unknown } | null)?.clientSecret !== undefined)
    throw new MemoryRegistryError(400, AGENT_SECRET_REFUSAL);
  return putBrain(record, id, body, c);
}

function brainMove(ctx: ApiCtx, record: MemoryRegistry): string | undefined {
  const from = record.brains.find((brain) => brain.id === ctx.params.id)?.url;
  const to = isObj(ctx.body) ? ctx.body.url : undefined;
  return from !== undefined && to !== undefined && to !== from
    ? `Move memory brain ${ctx.params.id} from ${from} to ${String(to)}`
    : undefined;
}

export const putMemoryBrain = (ctx: ApiCtx) =>
  change(
    ctx,
    "memory-registry.brain.update",
    (record, c, orgOnly) => {
      const id = ctx.params.id ?? "";
      forbidMemberBrain(record, id, orgOnly);
      return (ctx.capability ? putAgentBrain : putBrain)(record, id, ctx.body, c);
    },
    ctx.capability ? undefined : ctx.params.id,
    (record) => brainMove(ctx, record),
  );

export const deleteMemoryBrain = (ctx: ApiCtx) =>
  change(
    ctx,
    "memory-registry.brain.delete",
    (record, _c, orgOnly) => {
      const id = ctx.params.id ?? "";
      forbidMemberBrain(record, id, orgOnly);
      return deleteBrain(record, id);
    },
    undefined,
    () => `Delete memory brain ${ctx.params.id} and its bindings`,
  );

export const putMemoryBinding = (ctx: ApiCtx) =>
  change(ctx, "memory-registry.binding.update", (record, c, orgOnly) => {
    const id = ctx.params.id ?? "";
    const existing = record.bindings.find((binding) => binding.id === id);
    forbidMemberBrain(record, existing?.brain, orgOnly);
    forbidMemberBrain(record, isObj(ctx.body) ? ctx.body.brain : undefined, orgOnly);
    return putBinding(record, id, ctx.body, c);
  });

export const deleteMemoryBinding = (ctx: ApiCtx) =>
  change(
    ctx,
    "memory-registry.binding.delete",
    (record, _c, orgOnly) => {
      const id = ctx.params.id ?? "";
      const existing = record.bindings.find((binding) => binding.id === id);
      forbidMemberBrain(record, existing?.brain, orgOnly);
      return deleteBinding(record, id);
    },
    undefined,
    () => `Delete memory binding ${ctx.params.id}`,
  );

export const putMemberBrains = (ctx: ApiCtx) =>
  change(ctx, "memory-registry.member-brains.update", (record) => setMemberBrains(record, ctx.body));
