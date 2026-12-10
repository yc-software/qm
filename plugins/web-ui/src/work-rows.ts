import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantWork, WorkBlock } from "./core-bridge.ts";
import { workSeconds, workStartedAt } from "./work-duration.ts";

export type RowShows = "nothing" | "work" | "work then reply" | "reply then work" | "other";

interface WorkRows {
  absorbed: Set<AgentMessage>;
  folded: Map<AgentMessage, AssistantWork>;
  drawn: Map<number, number>;
  tails: Map<AgentMessage, AgentMessage>;
}

type Row = AssistantWork & { entrySeqs?: number[] };

const joins = new WeakMap<WorkBlock, { parts: unknown[]; work: WorkBlock }>();

function joinWork(works: WorkBlock[]): WorkBlock | undefined {
  const last = works.at(-1);
  if (!last || works.length === 1) return last;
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
  const work = {
    ...last,
    activity: works.flatMap((part) => part.activity),
    reasoning: works.flatMap((part) => part.reasoning ?? []),
    pendingApprovals: works.flatMap((part) => part.pendingApprovals ?? []),
    startedAt: start - earlier,
  };
  joins.set(last, { parts, work });
  return work;
}

export function coalesceWork(
  messages: readonly AgentMessage[],
  shows: (message: AgentMessage) => RowShows,
  speaker: (message: AgentMessage) => string | undefined,
  ownWork: (message: AgentMessage) => WorkBlock | undefined,
): WorkRows {
  const absorbed = new Set<AgentMessage>();
  const folded = new Map<AgentMessage, AssistantWork>();
  const drawn = new Map<number, number>();
  const tails = new Map<AgentMessage, AgentMessage>();
  const slots = new Map<Row, number>();
  let run: Row[] = [];
  let works: WorkBlock[] = [];
  let opener: Row | undefined;
  const close = (): void => {
    const last = run.at(-1);
    if (last && run.length > 1) {
      const shown = opener ?? last;
      for (const row of run) if (row !== shown) absorbed.add(row);
      folded.set(shown, {
        ...shown,
        entrySeqs: run.flatMap((row) => row.entrySeqs ?? []),
        work: joinWork(works),
      } as Row);
      tails.set(shown, last);
      const first = slots.get(run[0]!)!;
      drawn.set(first, slots.get(shown)!).set(slots.get(shown)!, first);
    }
    run = [];
    works = [];
    opener = undefined;
  };
  for (const [slot, message] of messages.entries()) {
    const kind = shows(message);
    if (kind === "nothing") continue;
    const row = message as Row;
    const apart = kind === "other" || kind === "reply then work" || (opener && kind === "work then reply");
    if (apart || (run[0] && speaker(run[0]) !== speaker(message))) close();
    if (kind === "other") continue;
    run.push(row);
    const work = kind === "work" ? row.work : ownWork(message);
    if (work) works.push(work);
    slots.set(row, slot);
    if (kind === "reply then work") opener = row;
    if (kind === "work then reply") close();
  }
  close();
  return { absorbed, folded, drawn, tails };
}
