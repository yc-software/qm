import type { Steer, SteerNote } from "../decisions/steer.ts";
import type { MemoryPage } from "../memory/pages.ts";
import { withTimeout } from "../util/async.ts";
import { swallowAs } from "../util/errors.ts";

const GUARDRAIL_WAIT_MS = 15_000;

export function steeringCheckpoint<T>(select: (selecting: () => void) => Promise<T | undefined>, wait = 0) {
  let running: Promise<void> | undefined;
  let selecting = false;
  let ready: T | undefined;
  return {
    start(): void {
      if (running || ready) return;
      running = select(() => {
        selecting = true;
      })
        .then(
          (note) => {
            ready = note;
          },
          swallowAs("steering: checkpoint", undefined),
        )
        .finally(() => {
          running = undefined;
          selecting = false;
        });
    },
    async take(): Promise<T | undefined> {
      const choosing = wait && selecting ? running : undefined;
      if (choosing)
        await withTimeout(() => choosing, wait, "steering: waiting for guardrails").catch(
          swallowAs("steering: waiting for guardrails", undefined),
        );
      const note = ready;
      ready = undefined;
      return note;
    },
  };
}

type PageVersions = Pick<MemoryPage, "scope" | "slug" | "version">[];
export type PendingMemory = () => Promise<{ text: string; body: { memoryPages: PageVersions } } | undefined>;

export function steeringCheckpoints(
  steer: Steer | undefined,
  messages: () => readonly unknown[],
  memory?: PendingMemory,
  wait = GUARDRAIL_WAIT_MS,
) {
  const rules = steer && steeringCheckpoint((selecting) => steer([...messages()], selecting), wait);
  const takeMemory = () => memory?.().catch(swallowAs("steering: memory pages", undefined));
  return {
    start: () => rules?.start(),
    takeMemory,
    async take(at: "tool" | "transient" = "tool"): Promise<(SteerNote & { memoryPages?: PageVersions }) | undefined> {
      const rule = await rules?.take();
      const pages = at === "tool" ? await takeMemory() : undefined;
      if (!pages) return rule;
      return {
        text: [rule?.text, pages.text].filter(Boolean).join("\n\n"),
        guides: rule?.guides ?? [],
        memoryPages: pages.body.memoryPages,
      };
    },
  };
}
