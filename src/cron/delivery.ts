import { attestableActor, samePerson } from "../directory/person.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { parseDeliveryTarget } from "../slack/delivery.ts";
import type { SurfaceCache } from "../surface-cache/types.ts";
import { GENERIC_CHAT, genericChatContainer, parseGenericChatRef } from "../surfaces/generic-chat/protocol.ts";
import { SLACK, type SurfaceRegistry } from "../surfaces/registry.ts";
import type { Cron } from "../triggers/types.ts";
import { parseScopeId, type Destination, type ScopeId, type ScopeKind, type Session } from "../types.ts";
import type { CronPatch } from "./cron-store.ts";
import { pausesCronOnly } from "./review.ts";

type Candidate = Pick<Cron, "ownerScopeId" | "destination" | "action" | "message" | "script" | "loopId">;

export const CRON_PRIVATE_DM_REFUSAL =
  "A personal scheduled task needs a verified DM for generated replies. Schedule the task in the room or send an exact message instead.";

const SHARED_HOME_SCOPE: Record<ScopeKind, boolean> = {
  channel: true,
  group: true,
  team: false,
  org: false,
  personal: false,
  persona: false,
};

export function isSharedCronHome(scopeId: ScopeId): boolean {
  const home = parseScopeId(scopeId);
  return Boolean(home.kind && home.ref && SHARED_HOME_SCOPE[home.kind]);
}

export function privateCronDestination(ownerScopeId: ScopeId, destination: Destination): Destination {
  return destination.type === "web" && !isSharedCronHome(ownerScopeId)
    ? { ...destination, privateDmOnly: true }
    : destination;
}

export async function isSingleOwnerWebDm(
  session: Pick<Session, "id" | "type" | "scopeId">,
  participantsOf: (sessionId: string) => Promise<string[]>,
): Promise<boolean> {
  if (session.type !== "dm") return false;
  const home = parseScopeId(session.scopeId);
  return home.kind === "personal" && (await participantsOf(session.id)).every((id) => samePerson(id, home.ref));
}

export interface CronDeliveryDeps {
  sessions?: Partial<Pick<SessionStore, "getByThread" | "participantsOf">>;
  surfaces?: Pick<SurfaceRegistry, "get">;
  surfaceCache?: Pick<SurfaceCache, "containerState">;
}

async function privateDestination(d: Destination, deps: CronDeliveryDeps): Promise<boolean> {
  if (typeof d.target !== "string" || !d.target.trim() || d.type === "group") return false;
  if (d.type === "principal") return Boolean(attestableActor(d.target)) && !d.target.includes(",");
  if (d.type === "web") {
    if (d.webTranscript?.kind === "slack_reply") return false;
    const session = await deps.sessions?.getByThread?.(d.target);
    if (!session || !deps.sessions?.participantsOf) return false;
    return isSingleOwnerWebDm(session, (id) => deps.sessions!.participantsOf!(id));
  }
  if (d.type === SLACK) {
    const { channel } = parseDeliveryTarget(d.target);
    return channel.length > 1 && channel.startsWith("D");
  }
  const ref = d.type === GENERIC_CHAT ? parseGenericChatRef(d.target) : undefined;
  if (d.type === GENERIC_CHAT && ref?.kind !== "dm") return false;
  const container = ref ? genericChatContainer(d.target) : deps.surfaces?.get(d.type)?.containerOf(d.target);
  if (!container) return false;
  return (
    (
      await deps.surfaceCache?.containerState(
        container,
        d.type === GENERIC_CHAT ? { surface: d.type } : { surface: d.type, account: d.account?.id },
      )
    )?.kind === "dm"
  );
}

export async function cronDeliveryError(cron: Candidate, deps: CronDeliveryDeps): Promise<string | null> {
  if (!cron.destination || cron.loopId || (cron.message !== undefined && !cron.action && !cron.script)) return null;
  if (isSharedCronHome(cron.ownerScopeId)) return null;
  return (await privateDestination(cron.destination, deps)) ? null : CRON_PRIVATE_DM_REFUSAL;
}

export async function assertCronDelivery(cron: Candidate, deps: CronDeliveryDeps): Promise<void> {
  const refusal = await cronDeliveryError(cron, deps);
  if (refusal) throw new Error(refusal);
}

export async function assertCronPatchDelivery(before: Cron, patch: CronPatch, deps: CronDeliveryDeps): Promise<void> {
  if (pausesCronOnly(patch)) return;
  await assertCronDelivery(
    {
      ownerScopeId: before.ownerScopeId,
      destination: "destination" in patch ? patch.destination : before.destination,
      action: patch.action === undefined ? before.action : (patch.action ?? undefined),
      message: patch.message === undefined ? before.message : (patch.message ?? undefined),
      script: patch.script === undefined ? before.script : (patch.script ?? undefined),
      ...(before.loopId !== undefined ? { loopId: before.loopId } : {}),
    },
    deps,
  );
}
