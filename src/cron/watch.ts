import { isDeepStrictEqual } from "node:util";
import { canReconfigureCron } from "../../plugins/chassis/src/cron.ts";
import type { Cron } from "../triggers/types.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { CreateCronInput } from "./cron-store.ts";
import { assertCronRuntime } from "./runtime.ts";
import { isOneShotSchedule } from "./schedule.ts";

export function isBangCommand(task: string): boolean {
  return /^!(run|scratch)\s/.test(task.trimStart());
}

const GITHUB_SIGNUP_LOGIN_MAX_LENGTH = 39;
const GITHUB_NEW_REPOSITORY_NAME_MAX_LENGTH = 100;
export const WATCH_KEY_MAX_LENGTH =
  "github.com/".length +
  GITHUB_SIGNUP_LOGIN_MAX_LENGTH +
  "/".length +
  GITHUB_NEW_REPOSITORY_NAME_MAX_LENGTH +
  "#".length +
  String(Number.MAX_SAFE_INTEGER).length;
export const INVALID_WATCH_KEY = `watchKey must be 1 to ${WATCH_KEY_MAX_LENGTH} printable ASCII characters without spaces`;

export function validWatchKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= WATCH_KEY_MAX_LENGTH &&
    [...value].every((c) => c >= "!" && c <= "~")
  );
}

export function assertWatch(input: CreateCronInput) {
  if (canReconfigureCron(input)) {
    if (input.schedule.until !== undefined) throw new Error("schedule.until requires a watchKey");
    return;
  }
  if (!validWatchKey(input.watchKey)) throw new Error(INVALID_WATCH_KEY);
  if (
    !input.sessionRef ||
    !input.action?.trim() ||
    isBangCommand(input.action) ||
    input.message !== undefined ||
    input.script ||
    input.loopId ||
    input.sharedFrom ||
    (input.schedule.until === undefined && !isOneShotSchedule(input.schedule))
  )
    throw new Error("watchKey requires a one-shot or bounded agent task in the originating session without a script");
}

export async function watchSession(
  cron: Cron,
  sessions?: Partial<Pick<SessionStore, "getByThread" | "getForParticipant">>,
) {
  if (!cron.watchKey || !cron.sessionRef) return;
  const origin = await sessions?.getByThread?.(cron.sessionRef);
  if (!origin || origin.archived || origin.scopeId !== cron.ownerScopeId) return;
  if (await sessions?.getForParticipant?.(origin.id, cron.owner)) return origin.id;
}

export function validateEdit(before: Cron, fields: Partial<Cron>) {
  const next = { ...before, ...fields };
  assertCronRuntime(next);
  if (
    !canReconfigureCron(before) &&
    (fields.schedule ||
      next.sessionRef !== before.sessionRef ||
      next.owner !== before.owner ||
      !isDeepStrictEqual(next.destination, before.destination))
  )
    throw new Error("a watch keeps its original schedule, owner, session and destination");
  assertWatch(next);
  return next;
}
