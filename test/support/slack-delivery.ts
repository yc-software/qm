import type { RunDeliveryGuard } from "../../src/surfaces/turn-flow.ts";

export const withRunDelivery: RunDeliveryGuard = async (_runId, send) => {
  await send();
  return true;
};
