import type { RunDeliveryGuard } from "../../src/slack/run-delivery.ts";

export const withRunDelivery: RunDeliveryGuard = async (_, send) => {
  await send();
  return true;
};
