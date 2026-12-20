import type { Delivery } from "../types.ts";
import type { DeliveryStore } from "./delivery-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { hasRunningRun, type RunStore } from "../runs/run-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import { channelThreadRef, parseSlackThreadRef } from "../slack/message-gating.ts";
import { overheardItem, type OverheardEntryPayload } from "../agent/replay.ts";
import type { Tenant } from "../tenants/context.ts";
import { appendAndAnnounce, viaBody } from "./web-transcript-delivery.ts";

async function sourceTitles(
  sessions: Pick<SessionStore, "getMany">,
  posts: readonly Delivery[],
): Promise<Map<string, string>> {
  const ids = [...new Set(posts.flatMap((d) => (d.provenance?.sourceSessionId ? [d.provenance.sourceSessionId] : [])))];
  const found = ids.length ? await sessions.getMany({ ids, threadRefs: [] }) : [];
  return new Map(found.flatMap((s) => (s.title?.trim() ? [[s.id, s.title.trim()] as const] : [])));
}

function postOrigin(d: Delivery, threadRef: string, titles: ReadonlyMap<string, string>) {
  const source = d.provenance;
  if (!source || source.sourceThreadRef === threadRef) return null;
  const persona = d.destination.persona;
  return {
    ...viaBody(d, source.trigger, source.sourceSessionId ? titles.get(source.sourceSessionId) : undefined),
    ...(persona?.name ? { name: persona.name } : {}),
    ...(persona ? { personaId: persona.id } : {}),
  };
}

export async function withPostOrigins(
  deps: { deliveries: Pick<DeliveryStore, "posted">; sessions: Pick<SessionStore, "getMany"> },
  tenant: Tenant,
  threadRef: string,
  entries: OverheardEntryPayload[],
): Promise<OverheardEntryPayload[]> {
  const container = parseSlackThreadRef(threadRef)?.container;
  const ours = entries.filter((e) => e.sourceRole === "agent").map((e) => e.ts);
  if (!container || !ours.length) return entries;
  const posts = await deps.deliveries.posted(tenant, container, ours);
  const titles = await sourceTitles(deps.sessions, posts);
  const byTs = new Map(posts.map((d) => [d.messageTs, d]));
  return entries.map((entry) => {
    const posted = entry.sourceRole === "agent" ? byTs.get(entry.ts) : undefined;
    const origin = posted && postOrigin(posted, threadRef, titles);
    return origin ? { ...entry, ...origin } : entry;
  });
}

function threadPost(d: Delivery): { channel: string; root: string } | null {
  const dest = d.destination;
  if (dest.type !== "slack" || d.shadow || !d.text.trim()) return null;
  if (dest.edit || dest.delete || dest.react || dest.pin) return null;
  if (dest.commandApprovalId || dest.keychainAskId || dest.deploymentAccess) return null;
  const [channel, root] = dest.target.split(":");
  return channel && root ? { channel, root } : null;
}

export async function recordSlackPostInThreadSession(
  deps: {
    deliveries: Pick<DeliveryStore, "get">;
    sessions: Pick<SessionStore, "appendDelivery" | "getMany" | "participantsOf" | "sessionsByThreadRefs">;
    runs: Pick<RunStore, "inFlightForThread">;
    sessionStateBus: Pick<SessionStateBus, "emit">;
  },
  deliveryId: string,
  messageTs: string,
): Promise<void> {
  const delivery = await deps.deliveries.get(deliveryId);
  const thread = delivery && threadPost(delivery);
  if (!delivery || !thread) return;
  const refs = await deps.sessions.sessionsByThreadRefs([
    channelThreadRef("channel", thread.channel, thread.root),
    channelThreadRef("group", thread.channel, thread.root),
  ]);
  const titles = await sourceTitles(deps.sessions, [delivery]);
  for (const ref of refs) {
    const origin = postOrigin(delivery, ref.threadRef, titles);
    if (!origin || (await hasRunningRun(deps.runs, ref.threadRef))) continue;
    const item = overheardItem({ overheard: true, sourceRole: "agent", ts: messageTs, text: delivery.text, ...origin });
    await appendAndAnnounce(deps.sessions, deps.sessionStateBus, ref, delivery.id, item);
  }
}
