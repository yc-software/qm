import type { Delivery } from "../types.ts";
import type { DeliveryStore } from "./delivery-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { hasRunningRun, type RunStore } from "../runs/run-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import { channelThreadRef } from "../slack/message-gating.ts";
import { overheardItem } from "../agent/replay.ts";
import { sleep } from "../util/async.ts";
import { DEFAULT_IDLE_RETRY, type IdleRetry } from "../slack/message-revisions.ts";

export type ThreadEchoSessions = Pick<
  SessionStore,
  "appendDelivery" | "get" | "participantsOf" | "sessionsByThreadRefs"
>;

function slackThreadOf(d: Delivery): { channel: string; root: string } | null {
  const dest = d.destination;
  if (dest.type !== "slack" || d.shadow || !d.text.trim()) return null;
  if (dest.edit || dest.delete || dest.react || dest.pin) return null;
  if (dest.commandApprovalId || dest.keychainAskId || dest.deploymentAccess) return null;
  const [channel, root] = dest.target.split(":");
  return channel && root ? { channel, root } : null;
}

function postedFromElsewhere(d: Delivery, threadRef: string): boolean {
  if (d.provenance) return d.provenance.sourceThreadRef !== threadRef;
  return d.idempotencyKey.startsWith("reach:");
}

export async function recordSlackPostInThreadSession(
  deps: {
    deliveries: Pick<DeliveryStore, "get">;
    sessions: ThreadEchoSessions;
    runs: Pick<RunStore, "inFlightForThread">;
    sessionStateBus: Pick<SessionStateBus, "emit">;
  },
  deliveryId: string,
  messageTs: string,
  retry: IdleRetry = DEFAULT_IDLE_RETRY,
): Promise<void> {
  const delivery = await deps.deliveries.get(deliveryId);
  const thread = delivery && slackThreadOf(delivery);
  if (!delivery || !thread) return;
  const refs = await deps.sessions.sessionsByThreadRefs([
    channelThreadRef("channel", thread.channel, thread.root),
    channelThreadRef("group", thread.channel, thread.root),
  ]);
  const targets = refs.filter((ref) => postedFromElsewhere(delivery, ref.threadRef));
  if (!targets.length) return;
  const source = delivery.provenance;
  const sourceSession = source?.sourceSessionId ? await deps.sessions.get(source.sourceSessionId) : null;
  const sourceTitle = source?.sourceTitle?.trim() || sourceSession?.title?.trim();
  const persona = delivery.destination.persona;
  const item = overheardItem({
    overheard: true,
    sourceRole: "agent",
    ts: messageTs,
    text: delivery.text,
    ...(persona?.name ? { name: persona.name } : {}),
    via: source?.trigger ?? "conversation",
    ...(sourceTitle ? { sourceTitle } : {}),
    ...(source?.sourceId ? { sourceId: source.sourceId } : {}),
    ...(persona ? { personaId: persona.id } : {}),
  });
  for (const target of targets) {
    for (let attempt = 0; attempt < retry.attempts; attempt++) {
      if (attempt > 0) await sleep(retry.retryMs, { unref: true });
      if (await hasRunningRun(deps.runs, target.threadRef)) continue;
      if (await deps.sessions.appendDelivery({ sessionId: target.id, turnId: delivery.id }, item))
        deps.sessionStateBus.emit({
          threadRef: target.threadRef,
          sessionId: target.id,
          state: "idle",
          at: Date.now(),
          participants: await deps.sessions.participantsOf(target.id),
        });
      break;
    }
  }
}
