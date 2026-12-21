import type { DurableMap } from "../persistence/durable-map.ts";
import type { CronStore } from "../cron/cron-store.ts";
import { claimManagedCron, managedProfile, nightlyAt, type ManagedCronClaim } from "../cron/managed.ts";
import type { Scheduler } from "../cron/scheduler.ts";
import { DEFAULT_CRON_TIMEZONE } from "../cron/schedule.ts";
import { reportFailure } from "../util/errors.ts";
import { parseScopeId, scopeActor, type ScopeId } from "../types.ts";
import type { Cron } from "../triggers/types.ts";
import type { MemoryService } from "./memory-service.ts";
import { cronIdOf } from "../sessions/session-store.ts";
import { TOPIC_BODY_MARK } from "./notebook.ts";

const MEMORY_TIDY_TASK = `Tidy this conversation's memory notebook. Read it with the memory tool, then make one careful pass:
- Merge duplicates and near-duplicates: edit the oldest of them into the single best wording and delete the rest. Only merge facts that carry the same "(said in …)" tag, or none.
- Delete facts that are stale, superseded by a newer fact, or one-off trivia. When a newer fact corrects an older one, keep one fact that states the current truth.
- Never reword a directive or anything quoted in someone's own words, and keep every "(said in …)" tag exactly as written. Delete one only when it exactly duplicates another or a newer fact explicitly replaces it.
- Move growing operational lists (queues, status logs, ID lists, per-item progress) without a "(said in …)" tag into a durable Files upload, then replace those facts with one fact naming the file's Files id and what it holds. First check sandbox list: if there is no default computer, skip this step; never create a computer or change the default. If the upload doesn't return an id, leave those facts as they are.
- A fact written as "Name — one-line description${TOPIC_BODY_MARK}body" is a topic: its name and description are its index entry and its body holds the details. Keep that shape and the body's source and date notes, never move a topic to Files, and merge two topics only into one topic on the same subject that keeps both bodies' current facts.
- Add no new information and leave every other notebook alone.
Batch your edits and deletes into list calls; each call changes everything or nothing. If nothing needs changing, change nothing. Do not message anyone; end with finish_silently.`;

export type MemoryTidyProfile = ManagedCronClaim;

export function createMemoryTidyService(deps: {
  store: DurableMap<MemoryTidyProfile>;
  memory: Pick<MemoryService, "facts">;
  timezone: (principalId: string) => Promise<string | undefined>;
  crons: CronStore;
  scheduler: Pick<Scheduler, "notifyChanged">;
}) {
  const manages = async (cron: Pick<Cron, "id" | "ownerScopeId" | "watchKey">): Promise<boolean> =>
    !!(await managedProfile(deps.store, cron, cron.ownerScopeId));
  const managesThread = async (threadRef: string): Promise<boolean> => {
    const cronId = cronIdOf(threadRef);
    const cron = cronId ? await deps.crons.get(cronId) : null;
    return !!cron && (await manages(cron));
  };
  return {
    manages,
    managesThread,

    async ensure(scope: ScopeId): Promise<void> {
      const { kind, ref } = parseScopeId(scope);
      if (kind !== "personal" && kind !== "channel" && kind !== "group" && kind !== "persona") return;
      const claimed = await deps.store.get(scope);
      if (claimed?.cronId && !claimed.arming) return;
      const owner = kind === "personal" ? ref : scopeActor(scope);
      await claimManagedCron(
        deps,
        scope,
        {},
        {
          owner,
          createdBy: owner,
          ownerScopeId: scope,
          title: "Tidy memory",
          schedule: {
            cron: nightlyAt(scope, 3),
            timezone: (kind === "personal" && (await deps.timezone(ref))) || DEFAULT_CRON_TIMEZONE,
          },
          action: MEMORY_TIDY_TASK,
        },
      );
    },

    async skipFire(cron: Cron): Promise<string | undefined> {
      if (!deps.memory.facts || !(await manages(cron))) return undefined;
      const facts = await deps.memory.facts(cron.ownerScopeId);
      const changedAt = facts.reduce((latest, fact) => Math.max(latest, fact.updatedAt), 0);
      const { runs } = await deps.crons.listFires(cron.id, { limit: 10 });
      const tidied = runs.findLast((run) => run.status === "ok" || run.status === "silent");
      return changedAt > (tidied?.endedAt ?? tidied?.firedAt ?? 0)
        ? undefined
        : "notebook unchanged since the last tidy";
    },
  };
}

export function withMemoryTidy(memory: MemoryService, ensure: (scope: ScopeId) => Promise<void>): MemoryService {
  return {
    ...memory,
    ...(memory.withDisclosure
      ? { withDisclosure: (access) => withMemoryTidy(memory.withDisclosure!(access), ensure) }
      : {}),
    ...(memory.snapshot ? { snapshot: async () => withMemoryTidy(await memory.snapshot!(), ensure) } : {}),
    async capture(scope, ...rest) {
      const added = await memory.capture(scope, ...rest);
      if (added > 0) await ensure(scope).catch((e: unknown) => reportFailure(`memory tidy: ensure ${scope}`, e));
      return added;
    },
  };
}
