import { AsyncLocalStorage } from "node:async_hooks";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import { runDeliveryKey } from "../surfaces/turn-flow.ts";

const sending = new AsyncLocalStorage<AbortSignal>();

export function assertRunDeliveryHeld(): void {
  sending.getStore()?.throwIfAborted();
}

export type RunDeliveryGuard = (runId: string, send: () => Promise<void>) => Promise<boolean>;

export function runDeliveryGuard(
  tenant: string,
  lease: LeaderLease,
  store: Pick<DeliveryStore, "listByKeys">,
): RunDeliveryGuard {
  return async (runId, send) => {
    const key = runDeliveryKey(runId);
    const sent = await lease.hold(`slack:delivery:${tenant}:${key}`, async (lost) => {
      const controller = new AbortController();
      void lost.then(() => controller.abort(new Error("Run delivery lease lost")));
      const [row] = await store.listByKeys([key]);
      if (controller.signal.aborted || row?.deliveredAt != null) return false;
      await sending.run(controller.signal, send);
      return true;
    });
    return sent === true;
  };
}
