import { afterEach } from "node:test";
import type { AssistantMessage, AssistantMessageEventStream, Model, Api } from "@earendil-works/pi-ai";
import { setClock, type Acc } from "../src/core-bridge.ts";

export const MODEL = { id: "m", api: "anthropic", provider: "anthropic" } as unknown as Model<Api>;

export function blankAssistant(): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  };
}

export function freshAcc(t0: number): Acc {
  return { acc: "", startOffset: 0, lastProgressAt: t0 };
}

export function drain(stream: AssistantMessageEventStream): Promise<AssistantMessage> {
  return stream.result();
}

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
afterEach(() => {
  setClock(() => Date.now());
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
});

export function instantSleep(): void {
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void) => {
    queueMicrotask(() => fn());
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
}

export function startClock(now: number): { now: number } {
  const clock = { now };
  setClock(() => clock.now);
  instantSleep();
  return clock;
}

export function stubRuns(snapshots: Array<Record<string, unknown>>, onPoll: () => void = () => {}): void {
  let i = 0;
  globalThis.fetch = (async () => {
    const body = snapshots[Math.min(i, snapshots.length - 1)] ?? {};
    i++;
    onPoll();
    return Response.json(body);
  }) as typeof fetch;
}
