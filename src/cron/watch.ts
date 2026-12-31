import { isDeepStrictEqual } from "node:util";
import { canReconfigureCron } from "../../plugins/chassis/src/cron.ts";
import { isPullKey } from "../auto-pilot/pull-watch.ts";
import { GITLAB } from "../credentials/git-remotes.ts";
import { isCommit } from "../util/git.ts";
import type { TriggerSpec } from "../triggers/run-trigger.ts";
import type { Cron } from "../triggers/types.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { CreateCronInput } from "./cron-store.ts";
import { assertCronRuntime } from "./runtime.ts";
import { advanceNextFireAt, isOneShotSchedule } from "./schedule.ts";

export function isBangCommand(task: string): boolean {
  return /^!(run|scratch)\s/.test(task.trimStart());
}

const GITHUB_SIGNUP_LOGIN_MAX_LENGTH = 39;
const GITHUB_NEW_REPOSITORY_NAME_MAX_LENGTH = 100;
const PULL_NUMBER_MAX_LENGTH = String(Number.MAX_SAFE_INTEGER).length;
const GENERAL_KEY_MAX_LENGTH =
  "github.com/".length +
  GITHUB_SIGNUP_LOGIN_MAX_LENGTH +
  "/".length +
  GITHUB_NEW_REPOSITORY_NAME_MAX_LENGTH +
  "#".length +
  PULL_NUMBER_MAX_LENGTH;
const GITLAB_ROUTE_PATH_MAX_LENGTH = 255;
export const WATCH_KEY_MAX_LENGTH =
  "gitlab.com/".length + GITLAB_ROUTE_PATH_MAX_LENGTH + "!".length + PULL_NUMBER_MAX_LENGTH;
export const INVALID_WATCH_KEY = `watchKey must be 1 to ${GENERAL_KEY_MAX_LENGTH} printable ASCII characters without spaces, or gitlab.com/<group>/<project>!<number> with a project path of at most ${GITLAB_ROUTE_PATH_MAX_LENGTH}`;

function keyMaxLength(key: string): number {
  if (!key.toLowerCase().startsWith(`${GITLAB.host}/`) || !isPullKey(key)) return GENERAL_KEY_MAX_LENGTH;
  return GITLAB.host.length + "/".length + GITLAB_ROUTE_PATH_MAX_LENGTH + key.length - key.lastIndexOf("!");
}

export function validWatchKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= WATCH_KEY_MAX_LENGTH &&
    value.length <= keyMaxLength(value) &&
    [...value].every((c) => c >= "!" && c <= "~")
  );
}

export function assertWatch(input: CreateCronInput) {
  if (
    input.watchedHeadSha !== undefined &&
    (!input.watchKey || input.watchSubmitSha !== undefined || !isCommit(input.watchedHeadSha))
  )
    throw new Error("A watched head requires a read-only watch and full commit SHA");
  if (input.watchSubmitSha !== undefined && (!input.watchKey || !isCommit(input.watchSubmitSha)))
    throw new Error("watchSubmitSha requires a watchKey and a full commit SHA");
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
  cron: Pick<Cron, "watchKey" | "sessionRef" | "ownerScopeId" | "owner">,
  sessions?: Partial<Pick<SessionStore, "getByThread" | "getForParticipant">>,
) {
  return cron.watchKey ? verifiedWatchSession(cron, sessions) : undefined;
}

export async function verifiedWatchSession(
  cron: Pick<Cron, "sessionRef" | "ownerScopeId" | "owner">,
  sessions?: Partial<Pick<SessionStore, "getByThread" | "getForParticipant">>,
) {
  if (!cron.sessionRef) return;
  const origin = await sessions?.getByThread?.(cron.sessionRef);
  if (!origin || origin.archived || origin.scopeId !== cron.ownerScopeId) return;
  if (await sessions?.getForParticipant?.(origin.id, cron.owner)) return origin.id;
}

export type WatchWrite = "ready" | "queue" | "direct";

export function submissionHead(cron: Pick<Cron, "directMergeClaimed" | "watchSubmitSha">) {
  return cron.directMergeClaimed ? undefined : cron.watchSubmitSha;
}

export function watchWriteHold({ schedule }: Pick<Cron, "schedule">, mode: WatchWrite | undefined, now: number) {
  if (schedule.until !== undefined && now > schedule.until) return "The submission window expired.";
  if (mode === "queue" && advanceNextFireAt(schedule, now) === undefined)
    return "This is the watch's last run, so nothing could follow the merge queue.";
}

export function watchInstructions(cron: Cron, originSession?: string, finalWatch?: boolean): string[] {
  if (!cron.watchKey) return [];
  let limit = "Do not submit a PR merge or mark a draft ready.";
  if (originSession && submissionHead(cron))
    limit = `PR submission is limited to ${cron.watchSubmitSha}; recheck permission and eligibility.`;
  else if (cron.directMergeClaimed)
    limit = `Direct merge already attempted for ${cron.watchSubmitSha}. Read status only; never resubmit or enqueue.`;
  return [
    originSession
      ? `Before acting read the originating conversation with sessions(action="read", target="${originSession}"). This fire's history is NOT the origin. Stop on cancellation, changed scope or uncertainty.`
      : "The originating conversation is unavailable. Do not act. Stop the watch and report the blocker.",
    limit,
    ...(finalWatch
      ? ["This is the last scheduled run. Report any outstanding blocker; no further wake is scheduled."]
      : []),
  ];
}

export function fireReporting(
  cron: Cron,
  finalWatch: boolean,
  failingAlready: boolean,
  stillEnabled: () => Promise<boolean>,
): Pick<TriggerSpec, "requiresReport" | "errorNotice"> {
  return {
    ...(cron.watchKey ? { requiresReport: async () => finalWatch || !(await stillEnabled()) } : {}),
    errorNotice: (reason, terminal) => {
      if (terminal) return `⚠️ Final check for “${cron.title ?? cron.id}”: ${reason} No further checks are scheduled.`;
      if (failingAlready) return;
      const failure = `⚠️ Scheduled task “${cron.title ?? cron.id}” did not run: ${reason.endsWith(".") ? reason.slice(0, -1) : reason}.`;
      if (cron.watchKey) return `${failure} I’ll notify you if the last check also fails.`;
      return `${failure} Later failures go only to its run log until it runs successfully again.`;
    },
  };
}

export function validateEdit(before: Cron, fields: Partial<Cron>) {
  const next = { ...before, ...fields };
  assertCronRuntime(next);
  if (
    !canReconfigureCron(before) &&
    (fields.schedule ||
      next.watchKey !== before.watchKey ||
      next.watchSubmitSha !== before.watchSubmitSha ||
      next.watchedHeadSha !== before.watchedHeadSha ||
      next.sessionRef !== before.sessionRef ||
      next.owner !== before.owner ||
      !isDeepStrictEqual(next.destination, before.destination))
  )
    throw new Error("a watch keeps its original schedule, owner, session and destination");
  assertWatch(next);
  return next;
}
