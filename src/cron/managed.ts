import { createHash } from "node:crypto";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { isAgentReply } from "../sessions/items.ts";
import { scopeId } from "../types.ts";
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

export function ownedPersonalCron(cron: Cron | null, principalId: string): cron is Cron {
  return !!cron && cron.owner === principalId && cron.ownerScopeId === scopeId("personal", principalId);
}

export async function latestManagedResult<R>(
  deps: { crons: Pick<CronStore, "listFires">; sessions: Pick<SessionStore, "latestItemSeq" | "getItems" | "get"> },
  cron: Cron,
  principalId: string,
  parse: (text: string, sessionId: string) => R | undefined,
) {
  const { runs } = await deps.crons.listFires(cron.id, { limit: 10 });
  for (const run of runs.toReversed()) {
    if (run.status !== "ok" || !run.sessionId) continue;
    const session = await deps.sessions.get(run.sessionId);
    if (!session || session.scopeId !== scopeId("personal", principalId) || session.threadRef !== run.threadRef)
      continue;
    const seq = await deps.sessions.latestItemSeq(session.id);
    const items = await deps.sessions.getItems(session.id, { sinceSeq: Math.max(0, seq - 20), limit: 20 });
    const text = items.findLast(isAgentReply)?.text;
    const result = typeof text === "string" ? parse(text, session.id) : undefined;
    if (result !== undefined) return { runs, result, firedAt: run.firedAt };
  }
  return { runs, result: undefined, firedAt: 0 };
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
