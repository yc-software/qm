import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantWork, WorkBlock } from "./core-bridge.ts";
import { workSeconds, workStartedAt } from "./work-duration.ts";

export type RowShows = "nothing" | "work" | "reply" | "other";

interface WorkRows {
  absorbed: Set<AgentMessage>;
  folded: Map<AgentMessage, AssistantWork>;
}

type Row = AssistantWork & { entrySeqs?: number[] };

const joins = new WeakMap<WorkBlock, { parts: unknown[]; work: WorkBlock }>();

export function joinWork(works: WorkBlock[]): WorkBlock {
  const last = works.at(-1)!;
  if (works.length === 1) return last;
  const parts = works.flatMap((work) => [work, ...Object.values(work)]);
  const hit = joins.get(last);
  if (hit && hit.parts.length === parts.length && hit.parts.every((part, index) => part === parts[index]))
    return hit.work;
  const start = workStartedAt(last) ?? Date.now();
  let counted = -Infinity;
  let earlier = 0;
  for (const part of works.slice(0, -1)) {
    const from = workStartedAt(part) ?? start;
    const to = Math.min(from + workSeconds(part) * 1000, start);
    earlier += Math.max(0, to - Math.max(from, counted));
    counted = Math.max(counted, to);
  }
  const all = <T>(pick: (part: WorkBlock) => T[] | undefined): T[] | undefined => {
    const found = works.flatMap((part) => pick(part) ?? []);
    return found.length ? found : undefined;
  };
  const work = {
    ...last,
    activity: works.flatMap((part) => part.activity),
    reasoning: all((part) => part.reasoning),
    pendingApprovals: all((part) => part.pendingApprovals),
    startedAt: start - earlier,
  };
  joins.set(last, { parts, work });
  return work;
}

export function coalesceWork(
  messages: readonly AgentMessage[],
  shows: (message: AgentMessage) => RowShows,
  speaker: (message: AgentMessage) => string | undefined,
): WorkRows {
  const absorbed = new Set<AgentMessage>();
  const folded = new Map<AgentMessage, AssistantWork>();
  let run: Row[] = [];
  const close = (): void => {
    const last = run.at(-1);
    const works = run.flatMap((row) => (row.work ? [row.work] : []));
    if (last && run.length > 1) {
      for (const row of run.slice(0, -1)) absorbed.add(row);
      folded.set(last, { ...last, entrySeqs: run.flatMap((row) => row.entrySeqs ?? []), work: joinWork(works) } as Row);
    }
    run = [];
  };
  for (const message of messages) {
    const kind = shows(message);
    if (kind === "nothing") continue;
    const row = message as Row;
    if (kind === "other" || (run[0] && speaker(run[0]) !== speaker(message))) close();
    if (kind === "other") continue;
    run.push(row);
    if (kind === "reply") close();
  }
  close();
  return { absorbed, folded };
}
