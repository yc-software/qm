import type { Cron } from "../triggers/types.ts";
import type { Tenant } from "../tenants/context.ts";
import { GITHUB, GITLAB, GIT_REMOTES } from "../credentials/git-remotes.ts";
import type { MergeTarget } from "./merge-gate.ts";
import type { CreateCronInput, CronStore } from "../cron/cron-store.ts";
import { isOneShotSchedule } from "../cron/schedule.ts";
import { isBangCommand } from "../cron/watch.ts";
import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";

export const CI_WINDOW = 30 * 60_000;

export function pullRef({ host, owner, repo, number }: Omit<MergeTarget, "sha">) {
  return `${owner}/${repo}${host === GITLAB.host ? "!" : "#"}${number}`;
}

export function pullLink({ host, owner, repo, number }: Omit<MergeTarget, "sha">) {
  return host === GITLAB.host
    ? `https://${host}/${owner}/${repo}/-/merge_requests/${number}`
    : `https://${host}/${owner}/${repo}/pull/${number}`;
}

export function pullWatchKey(target: Omit<MergeTarget, "sha">) {
  return `${target.host}/${pullRef(target)}`.toLowerCase();
}

const REPOSITORY_PATH_PART = /^[\w.-]+$/;

export function isPullKey(valueKey: string) {
  const key = valueKey.toLowerCase();
  const [domain, ...path] = key.split("/");
  const host = GIT_REMOTES.find((remote) => remote.host === domain)?.host;
  const [repo, value] = (path.pop() ?? "").split(host === GITLAB.host ? "!" : "#");
  if (!host || (host === GITHUB.host && path.length !== 1) || !path.length) return false;
  if (![...path, repo ?? ""].every((part) => REPOSITORY_PATH_PART.test(part))) return false;
  const owner = path.join("/");
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && pullWatchKey({ host, owner, repo: repo!, number }) === key;
}

export function effectiveFire(watch: Pick<Cron, "schedule" | "nextFireAt" | "deferUntil">) {
  if (watch.nextFireAt === undefined) return;
  const next = Math.max(watch.nextFireAt, watch.deferUntil ?? 0);
  if (watch.schedule.until !== undefined && next > watch.schedule.until) return;
  return next;
}

export function withinWatchWindow(
  watch: Pick<Cron, "createdAt" | "schedule" | "nextFireAt" | "deferUntil">,
  now = Date.now(),
) {
  const next = effectiveFire(watch);
  return next !== undefined && Math.max(now, next) <= watch.createdAt + CI_WINDOW;
}

export const WATCH_ID_LENGTH = 16;
export const INVALID_WATCH_IDS =
  "distinctFromWatchIds must be a nonempty array of unique 16-character lowercase hex watch IDs";

export function validDistinctWatchIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (id) =>
        typeof id === "string" && id.length === WATCH_ID_LENGTH && [...id].every((c) => "0123456789abcdef".includes(c)),
    ) &&
    new Set(value).size === value.length
  );
}

export interface WatchCheck {
  tenant: Tenant;
  sessionRefs: () => Promise<string[]>;
  distinctFromWatchIds?: string[];
}

export async function checkPullWatches(
  crons: Pick<CronStore, "pendingWatches">,
  input: CreateCronInput,
  { tenant, sessionRefs, distinctFromWatchIds }: WatchCheck,
) {
  if (distinctFromWatchIds !== undefined && !validDistinctWatchIds(distinctFromWatchIds))
    throw new Error(INVALID_WATCH_IDS);
  const now = Date.now();
  const due = input.schedule.firstFireAt ?? now + (input.schedule.everyMs ?? 0);
  const key = input.watchKey?.toLowerCase();
  const childWatch = key && isPullKey(key) && input.sessionRef && isSubagentThreadRef(input.sessionRef);
  const eligible =
    (childWatch || (key === undefined && isOneShotSchedule(input.schedule))) &&
    input.action &&
    !input.script &&
    !isBangCommand(input.action) &&
    due <= now + CI_WINDOW;
  const origins = eligible ? await sessionRefs() : [];
  const refs = key === undefined ? origins : origins.filter((ref) => ref !== input.sessionRef);
  if (!refs.length || (key !== undefined && distinctFromWatchIds !== undefined)) {
    if (distinctFromWatchIds !== undefined)
      throw new Error("distinctFromWatchIds requires an overlapping unkeyed one-shot agent task");
    return;
  }
  const candidates = await crons.pendingWatches(
    tenant,
    input.ownerScopeId,
    input.owner,
    refs,
    Math.max(now, due) - CI_WINDOW,
  );
  const watches = candidates.filter(
    (watch) =>
      !!watch.botActor === !!input.botActor &&
      watch.watchKey &&
      (key === undefined ? isPullKey(watch.watchKey) : watch.watchKey === key) &&
      withinWatchWindow(watch, now),
  );
  if (key !== undefined) {
    if (watches.length)
      throw new Error(
        `Parent watch ${watches[0]!.id} already covers ${key}. Hand the receipt to the parent conversation.`,
      );
    return;
  }
  const ids = new Set(distinctFromWatchIds);
  if (ids.size === watches.length && watches.every(({ id }) => ids.has(id))) return;
  if (!watches.length)
    throw new Error(
      "The acknowledged PR watches are no longer pending. Retry distinct work without distinctFromWatchIds.",
    );
  const pending = watches.map(({ id, watchKey }) => ({ id, watchKey }));
  throw new Error(
    `Pending PR watches: ${JSON.stringify(pending)}. For the same PR use cron get, not another task. Only for unrelated work retry with distinctFromWatchIds set to exactly these IDs.`,
  );
}
