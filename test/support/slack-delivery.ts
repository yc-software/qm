import type { RunDeliveryGuard } from "../../src/slack/delivery-jobs.ts";

export const withRunDelivery: RunDeliveryGuard = async (_, send) => {
  await send();
  return true;
};
