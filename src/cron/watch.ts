import { isDeepStrictEqual } from "node:util";
import { canReconfigureCron } from "../../plugins/chassis/src/cron.ts";
import type { Cron } from "../triggers/types.ts";
import type { CreateCronInput } from "./cron-store.ts";
import { assertCronRuntime } from "./runtime.ts";
import { isOneShotSchedule } from "./schedule.ts";

export function isBangCommand(task: string): boolean {
  return /^!(run|scratch)\s/.test(task.trimStart());
}

export const WATCH_KEY_MAX_LENGTH = "github.com/".length + 39 + 1 + 100 + 1 + String(Number.MAX_SAFE_INTEGER).length;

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
  if (
    !validWatchKey(input.watchKey) ||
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
