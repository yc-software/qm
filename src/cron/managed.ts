import { createHash } from "node:crypto";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { Cron } from "../triggers/types.ts";
import type { CreateCronInput, CronStore } from "./cron-store.ts";
import type { Scheduler } from "./scheduler.ts";

export const nightlyAt = (key: string, hour: number) =>
  `${createHash("sha256").update(key).digest()[0]! % 60} ${hour} * * *`;

export interface ManagedCronClaim {
  cronId?: string;
  arming?: boolean;
}

export async function managedProfile<T extends ManagedCronClaim>(
  store: Pick<DurableMap<T>, "get">,
  cron: Pick<Cron, "id" | "watchKey">,
  key: string,
): Promise<T | undefined> {
  if (cron.watchKey !== undefined) return undefined;
  const profile = await store.get(key);
  return profile?.cronId === cron.id ? profile : undefined;
}

export async function personalManagedProfile<T extends ManagedCronClaim>(
  store: Pick<DurableMap<T>, "get">,
  cron: Pick<Cron, "id" | "owner" | "ownerScopeId" | "watchKey">,
): Promise<T | undefined> {
  if (!cron.ownerScopeId.startsWith("personal:")) return undefined;
  return managedProfile(store, cron, cron.owner);
}

type ManagedCronDeps<T> = { store: DurableMap<T>; crons: CronStore; scheduler: Pick<Scheduler, "notifyChanged"> };

export async function claimManagedCron<T extends ManagedCronClaim>(
  deps: ManagedCronDeps<T>,
  key: string,
  initial: T,
  input: Omit<CreateCronInput, "watchKey" | "watchSubmitSha" | "watchedHeadSha" | "watchCreatedAt">,
  fields: (cron: Cron) => Partial<T> = () => ({}),
): Promise<T> {
  const existing = await deps.store.get(key);
  if (existing?.cronId) return existing.arming ? arm(deps, key, existing.cronId) : existing;
  const cron = await deps.crons.create({ ...input, enabled: false });
  await deps.store.putIfAbsent(key, initial);
  const stored = await deps.store.update(key, (value) =>
    value.cronId ? value : { ...value, cronId: cron.id, arming: true, ...fields(cron) },
  );
  if (stored?.cronId === cron.id) return arm(deps, key, cron.id);
  await deps.crons.delete(cron.id);
  return stored ?? initial;
}

async function arm<T extends ManagedCronClaim>(deps: ManagedCronDeps<T>, key: string, cronId: string): Promise<T> {
  await deps.crons.setEnabled(cronId, true);
  deps.scheduler.notifyChanged(cronId);
  const armed = await deps.store.update(key, ({ arming: _arming, ...value }) => value as T);
  if (!armed) throw new Error(`managed cron profile ${key} disappeared while arming`);
  return armed;
}
