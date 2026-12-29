import type { Scheduler } from "../../src/cron/scheduler.ts";
import type { Core } from "../../src/wiring.ts";
import type { TurnRequest } from "../../src/types.ts";

export async function runNowSettled(scheduler: Scheduler, cronId: string): Promise<void> {
  const r = await scheduler.runNow(cronId);
  if (r.started) await r.settled;
}

export async function firstAttemptFailed(built: Core, request: TurnRequest): Promise<void> {
  built.runtime.start();
  const queued = await built.app.turn({ ...request, async: true });
  await settle(async () => (await built.runs.get(queued.runId!))?.errorAttempts === 1);
}

export const settle = async (check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`condition never held within ${timeoutMs}ms`, { cause: lastError });
};
