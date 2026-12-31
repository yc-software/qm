import type { CronStore } from "../cron/cron-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import { cronIdOf, type SessionStore } from "./session-store.ts";

export interface PersonStop {
  key: string;
  at: number;
  reason: string;
}

export async function recordPersonStop(
  deps: {
    stops: Pick<DurableMap<PersonStop>, "mutateMany">;
    sessions: Pick<SessionStore, "get" | "getByThread">;
    runs: Pick<RunStore, "get">;
    crons: Pick<CronStore, "get">;
  },
  stopped: { threads: string[]; live: Run[]; reason: string },
): Promise<void> {
  const threads = new Set<string>();
  const sources = new Set<string>();
  const source = async (run: Run) => {
    const id = run.request.delegatingRunId;
    if (!id || sources.has(id)) return;
    sources.add(id);
    const asked = await deps.runs.get(id);
    if (!asked) return;
    await cover(asked.sessionId);
    await source(asked);
  };
  const cover = async (thread: string): Promise<void> => {
    if (threads.has(thread)) return;
    threads.add(thread);
    const session = await deps.sessions.getByThread(thread);
    const parent = session?.parentSessionId ? await deps.sessions.get(session.parentSessionId) : null;
    if (parent) await cover(parent.threadRef);
    const cronId = cronIdOf(thread);
    const cron = cronId ? await deps.crons.get(cronId) : null;
    if (cron?.watchKey && cron.sessionRef) await cover(cron.sessionRef);
  };
  for (const thread of stopped.threads) await cover(thread);
  for (const run of stopped.live) await source(run);
  const at = Date.now();
  await deps.stops.mutateMany(
    [...threads].sort().map((thread) => {
      const key = `work-stopped:${thread}`;
      return { id: key, apply: () => ({ key, at, reason: stopped.reason }) };
    }),
  );
}
