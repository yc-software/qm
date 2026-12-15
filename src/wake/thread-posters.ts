import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import { parseDeliveryTarget } from "../slack/delivery.ts";
import { currentTenant, withTenant } from "../tenants/context.ts";
import type { ScopeId } from "../types.ts";

export async function liveThreadPosters(
  deps: { runs: Pick<RunStore, "activeForThreads">; deliveries: Pick<DeliveryStore, "threadPosts"> },
  deliveryTarget: string | undefined,
  scope: ScopeId,
): Promise<Run[]> {
  const { channel, threadTs } = parseDeliveryTarget(deliveryTarget ?? "");
  if (!channel || !threadTs) return [];
  const posts = await withTenant(currentTenant(), (tenant) => deps.deliveries.threadPosts(tenant, channel, threadTs));
  const refs = posts.filter((d) => d.provenance?.sourceScopeId === scope).map((d) => d.provenance!.sourceThreadRef);
  return refs.length ? [...(await deps.runs.activeForThreads(refs)).values()] : [];
}
