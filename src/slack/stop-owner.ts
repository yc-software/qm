import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import type { Conversation, ScopeId } from "../types.ts";
import { parseSlackThreadRef } from "./message-gating.ts";

export async function stopOwner(
  deps: { deliveries: Pick<DeliveryStore, "posted">; sessions: Pick<SessionStore, "get"> },
  tenant: Tenant,
  conversation: Conversation,
  scope: ScopeId,
) {
  const thread = parseSlackThreadRef(conversation.threadRef);
  if (!thread?.root || thread.container !== conversation.channelRef) return;
  const post = await deps.deliveries.posted(tenant, thread.container, thread.root);
  if (post?.destination.type !== "slack" || post.destination.target !== thread.container) return;
  const source = post.provenance;
  if (!source?.sourceSessionId || source.sourceScopeId !== scope || source.sourceThreadRef === conversation.threadRef)
    return;
  const owner = await deps.sessions.get(source.sourceSessionId);
  if (owner?.scopeId === scope && owner.threadRef === source.sourceThreadRef) return owner.threadRef;
}
