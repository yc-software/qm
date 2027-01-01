import type {
  DeliveryProvenance,
  Destination,
  Principal,
  ScopeId,
  TurnOrigin,
  TurnRequest,
  TurnResult,
} from "../types.ts";
import type { Cron, CronScript } from "./types.ts";
import type { SurfaceCache } from "../surface-cache/types.ts";
import type { RunStore } from "../runs/run-store.ts";
import { actingScope, actsAsScope, isSystemActor, parseScopeId, wornOn } from "../types.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { IdempotencyStore } from "../idempotency/idempotency-store.ts";
import { turnModelOptions } from "../agent/runtime-choice.ts";
import { userFacingFailureClause } from "../../plugins/chassis/src/failure-copy.ts";
import { releasesQuarantinedContent } from "../core/orchestrator/approvals.ts";
import { TransientTurnFailure } from "../core/turn-error.ts";
import { reachEnqueue } from "../reach/reach.ts";
import { isVisible, type VisibilityDirectory } from "../directory/visibility.ts";
import type { DirectoryMember, DirectoryStore, RecipientResolution } from "../directory/directory-store.ts";
import { ownsWebThread, samePerson } from "../directory/person.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import {
  resolveScopeActor,
  type CurrentScopeMembers,
  type ManagedGroupDirectory,
} from "../resolution/scope-membership.ts";
import { isWebThread, type SessionStore } from "../sessions/session-store.ts";
import { GENERIC_CHAT, chatContainer, parseGenericChatRef } from "../surfaces/generic-chat/protocol.ts";
import { reportFailureAs, swallowAs } from "../util/errors.ts";
import { guestAudience, inGuestNamespace, withoutGuestNamespace } from "../resolution/guest-audience.ts";
import { tenantSettings } from "../tenants/settings.ts";
import { WAKE_TRIGGERS } from "./provenance.ts";

const MEMBERSHIP_SKIP_NOTE = "the acting person is no longer a member of this trigger's home scope — run skipped";
const UNKNOWN_HOME_SKIP_NOTE =
  "this trigger's home scope is missing from the directory snapshot (roster sync gap) and the acting person has no session there — run skipped";
const ROOM_ROSTER_SKIP_NOTE = "this trigger's home room does not have a verified internal roster — run skipped";

export interface TriggerDeps {
  deliveries: DeliveryStore;
  idempotency: IdempotencyStore;
  identity: IdentityService;
  run: (req: TurnRequest, queue?: RunStore["enqueue"]) => Promise<TurnResult>;
  currentScopeMembers?: CurrentScopeMembers;
  surfaceCache?: Pick<SurfaceCache, "members">;
  managedGroups?: Pick<ManagedGroupDirectory, "recognizes" | "members">;
  personas?: Pick<PersonaService, "role">;
  directory?: VisibilityDirectory & {
    get(principalId: string): Promise<{ displayName: string; principalId?: string; slackId?: string } | null>;
    channelPrivacy?(channelId: string): Promise<boolean | undefined>;
    groupMembership?(groupId: string, principalId: string): Promise<boolean | undefined>;
    conversationMembers?: DirectoryStore["conversationMembers"];
  };
  sessions?: {
    participantScopes(principalId: string): Promise<readonly { scopeId: ScopeId }[]>;
    getByThread?: SessionStore["getByThread"];
    getForParticipant?: SessionStore["getForParticipant"];
  };
  resolveRecipient?: (query: string) => Promise<RecipientResolution>;
}

export interface TriggerSpec extends Pick<
  TurnRequest,
  | "model"
  | "fastMode"
  | "attachments"
  | "infrequentCron"
  | "modelAccount"
  | "memoryNotebookOnly"
  | "botActor"
  | "approval"
  | "displayText"
  | "continuesRunId"
> {
  runtime?: import("../agent/agent.ts").RuntimeChoice | null;
  title?: string;
  sourceId?: string;
  owner: string;
  ownerScopeId: ScopeId;
  input: string | ((homeRoster: DirectoryMember[] | undefined) => string);
  securityScreenData?: string;
  requireCronApprovals?: true;
  fireKey: string;
  surface: string;
  destination?: Destination;
  message?: string;
  threadRef?: string;
  personaId?: string;
  connectorSource?: Cron["connectorSource"];
  cronScript?: CronScript;
  cronScriptTrial?: boolean;
  webhookOrigin?: true;
  shadow?: boolean;
  thinkingLevel?: string;
  readOnly?: boolean;
  turnWallClockMs?: number;
  errorNotice?: (noteOrStatus: string, terminal: boolean) => string | undefined;
  requiresReport?: () => Promise<boolean>;
  redrivesHandOff?: boolean;
  onClaimed?: () => Promise<void>;
}

export interface TriggerOutcome {
  authzFailed: boolean;
  ownerLeft?: boolean;
  ran: boolean;
  inFlight?: true;
  status?: TurnResult["status"];
  errorCode?: string;
  note?: string;
  userNote?: string;
  reply?: string;
  sessionId?: string;
  heldForApproval?: true;
}

export const firedByWakeTrigger = (turn: { origin?: Pick<TurnOrigin, "kind">; surface?: string }): boolean =>
  turn.origin?.kind === "automation" && !!turn.surface && WAKE_TRIGGERS.has(turn.surface);

function deliveryProvenance(spec: TriggerSpec, threadRef: string, res?: TurnResult): DeliveryProvenance {
  return {
    trigger: spec.surface,
    surface: spec.surface,
    fireKey: spec.fireKey,
    sourceScopeId: spec.ownerScopeId,
    sourceThreadRef: threadRef,
    ...(spec.title ? { sourceTitle: spec.title } : {}),
    ...(spec.sourceId ? { sourceId: spec.sourceId } : {}),
    ...(res?.sessionId ? { sourceSessionId: res.sessionId } : {}),
    ...(res?.sourceUserSeq !== undefined ? { sourceUserSeq: res.sourceUserSeq } : {}),
    ...(res?.sourceAssistantEntrySeq !== undefined ? { sourceAssistantEntrySeq: res.sourceAssistantEntrySeq } : {}),
  };
}

async function relayAttribution(deps: TriggerDeps, spec: TriggerSpec): Promise<string | undefined> {
  if (spec.message === undefined || !deps.directory) return undefined;
  const member = await deps.directory.get(spec.owner).catch(reportFailureAs("trigger: relay attribution", null));
  return member?.displayName;
}

async function participatesInScope(deps: TriggerDeps, actorId: string, scope: ScopeId): Promise<boolean> {
  const scopes = await deps.sessions?.participantScopes(actorId).catch(swallowAs("trigger: participant scopes", []));
  return scopes?.some((s) => s.scopeId === scope) === true;
}

async function actorMayReadScope(
  deps: TriggerDeps,
  actorId: string,
  kind: string | null,
  ref: string,
  scope: ScopeId,
  snapshotGap: boolean,
): Promise<{ ok: boolean; note?: string }> {
  if (!ref) return { ok: false, note: MEMBERSHIP_SKIP_NOTE };
  if (kind === "personal") return samePerson(actorId, ref) ? { ok: true } : { ok: false, note: MEMBERSHIP_SKIP_NOTE };
  if (!deps.directory)
    return kind !== "group" && kind !== "channel" ? { ok: true } : { ok: false, note: MEMBERSHIP_SKIP_NOTE };
  if (kind === "group") {
    if (await isVisible(deps.directory, actorId, { kind: "group", groupId: ref })) return { ok: true };
    const known = await deps.directory
      .groupMembership?.(ref, actorId)
      .catch(reportFailureAs("trigger: group membership", undefined));
    if (known === undefined && (await participatesInScope(deps, actorId, scope))) return { ok: true };
    return { ok: false, note: snapshotGap && known === undefined ? UNKNOWN_HOME_SKIP_NOTE : MEMBERSHIP_SKIP_NOTE };
  }
  if (kind !== "channel") return { ok: true };
  const isPrivate = await deps.directory.channelPrivacy?.(ref);
  if (isPrivate === undefined) {
    if (await participatesInScope(deps, actorId, scope)) return { ok: true };
    return { ok: false, note: UNKNOWN_HOME_SKIP_NOTE };
  }
  if (await isVisible(deps.directory, actorId, { kind: "channel", channelId: ref, isPrivate })) return { ok: true };
  return { ok: false, note: MEMBERSHIP_SKIP_NOTE };
}

type DestinationRoom =
  { kind: "channel"; ref: string } | { kind: "group"; ref: string } | { kind: "dm"; ownerId: string };

function destinationRoom(destination: Destination): DestinationRoom | null {
  const audience = destination.audienceScopeId ? parseScopeId(destination.audienceScopeId) : undefined;
  const id = destination.target.split(":")[0]!;
  if (destination.type === "slack") {
    if (id.startsWith("D")) return audience?.kind === "personal" ? { kind: "dm", ownerId: audience.ref } : null;
    if (audience?.kind === "group") return { kind: "group", ref: id };
    return { kind: "channel", ref: id };
  }
  if (destination.type === "group") return { kind: "group", ref: id };
  if (destination.type === "web")
    return isWebThread(destination.target) ? { kind: "group", ref: destination.target } : null;
  const ref = parseGenericChatRef(destination.type, destination.target);
  if (!ref) return null;
  if (ref.kind === "group") return { kind: "group", ref: chatContainer(ref) };
  return audience?.kind === "personal" ? { kind: "dm", ownerId: audience.ref } : null;
}

async function principalDestinationVisible(
  deps: TriggerDeps,
  actorId: string,
  destination: Destination,
  system: boolean,
): Promise<boolean> {
  if (!deps.directory || (!system && samePerson(destination.target, actorId)) || !deps.resolveRecipient) return true;
  const recipient = await deps.resolveRecipient(destination.target);
  return (
    recipient.kind === "one" &&
    (samePerson(recipient.member.principalId, destination.target) || recipient.member.slackId === destination.target)
  );
}

async function webScopeVisible(
  deps: TriggerDeps,
  actorId: string,
  target: string,
  scope: ScopeId,
  parsed: ReturnType<typeof parseScopeId>,
  sessionId?: string,
): Promise<boolean> {
  if (parsed.kind === "personal") return samePerson(actorId, parsed.ref) && ownsWebThread(target, actorId);
  if (parsed.kind === "channel")
    return (
      ownsWebThread(target, actorId) &&
      (!deps.directory || isVisible(deps.directory, actorId, { kind: "channel", channelId: parsed.ref }))
    );
  if (parsed.kind === "group") {
    if (!isWebThread(parsed.ref))
      return (
        ownsWebThread(target, actorId) &&
        (!deps.directory || isVisible(deps.directory, actorId, { kind: "group", groupId: parsed.ref }))
      );
    if (target !== parsed.ref) return false;
    if (deps.currentScopeMembers) {
      const members = await deps.currentScopeMembers(scope);
      if (members !== undefined) return members.some((member) => samePerson(member.id, actorId));
    }
    if (sessionId && deps.sessions?.getForParticipant)
      return (await deps.sessions.getForParticipant(sessionId, actorId)) !== null;
    if (deps.sessions) return participatesInScope(deps, actorId, scope);
    return false;
  }
  return false;
}

async function webDestinationVisible(
  deps: TriggerDeps,
  actorId: string,
  destination: Destination,
  audience: ReturnType<typeof parseScopeId> | undefined,
): Promise<boolean> {
  if (deps.sessions?.getByThread) {
    const session = await deps.sessions.getByThread(destination.target);
    if (session)
      return webScopeVisible(
        deps,
        actorId,
        destination.target,
        session.scopeId,
        parseScopeId(session.scopeId),
        session.id,
      );
    return (
      audience?.kind === "personal" &&
      webScopeVisible(deps, actorId, destination.target, destination.audienceScopeId!, audience)
    );
  }
  if (!audience || !destination.audienceScopeId) return false;
  return webScopeVisible(deps, actorId, destination.target, destination.audienceScopeId, audience);
}

function destinationIsHomeScope(
  ownerKind: string | null,
  ownerRef: string,
  ownerScopeId: ScopeId,
  destination: Destination | undefined,
): boolean {
  if (!destination || (destination.audienceScopeId && destination.audienceScopeId !== ownerScopeId)) return false;
  const room = destinationRoom(destination);
  return room !== null && room.kind !== "dm" && room.kind === ownerKind && room.ref === ownerRef;
}

export async function destinationVisible(
  deps: TriggerDeps,
  actorId: string,
  destination: Destination,
): Promise<boolean> {
  const actorScope = actingScope(actorId);
  if (actorScope) {
    const parsed = parseScopeId(actorScope);
    if (destination.type === "principal") {
      if (parsed.kind !== "channel" && parsed.kind !== "group") return false;
      await deps.identity.refresh();
      return (
        (await resolveScopeActor(deps, parsed.kind, parsed.ref)).allowed &&
        principalDestinationVisible(deps, actorId, destination, true)
      );
    }
    if (!destinationIsHomeScope(parsed.kind, parsed.ref, actorScope, destination)) return false;
    if (parsed.kind !== "channel" && parsed.kind !== "group") return true;
    await deps.identity.refresh();
    return (await resolveScopeActor(deps, parsed.kind, parsed.ref)).allowed;
  }
  if (destination.type === "principal") return principalDestinationVisible(deps, actorId, destination, false);
  const audience = destination.audienceScopeId ? parseScopeId(destination.audienceScopeId) : undefined;
  if (destination.type === "web") return webDestinationVisible(deps, actorId, destination, audience);
  const room = destinationRoom(destination);
  if (!room) return false;
  if (room.kind === "dm")
    return deps.directory
      ? isVisible(deps.directory, actorId, { kind: "dm", ownerId: room.ownerId })
      : samePerson(actorId, room.ownerId);
  if (!deps.directory) return true;
  if (room.kind === "group") return isVisible(deps.directory, actorId, { kind: "group", groupId: room.ref });
  return isVisible(deps.directory, actorId, { kind: "channel", channelId: room.ref });
}

const SCHEDULED_SURFACES = new Set(["cron", "loop", "keychain-ask"]);

function homeRoster(
  kind: string | null,
  ref: string,
  isPrivate: boolean | undefined,
  roster: DirectoryMember[] | undefined,
  currentMembers: Principal[] | undefined,
): string[][] | undefined {
  if (kind === "channel" && isPrivate !== true) return undefined;
  const ids =
    roster?.map((m) => [m.principalId, ...(m.slackId ? [m.slackId] : [])]) ??
    (kind === "group" && isWebThread(ref) ? currentMembers?.map((m) => [m.id]) : undefined);
  return ids?.length ? ids : undefined;
}

export function ownerPersona(ownerScopeId: ScopeId): Pick<TriggerSpec, "personaId"> {
  const { kind, ref } = parseScopeId(ownerScopeId);
  return kind === "persona" ? { personaId: ref } : {};
}

export async function runTrigger(deps: TriggerDeps, spec: TriggerSpec): Promise<TriggerOutcome> {
  await deps.identity.refresh();
  const runsAsScope = actsAsScope(spec.owner, spec.ownerScopeId);
  const scheduled = SCHEDULED_SURFACES.has(spec.surface);
  const actorId = spec.owner;
  if (!runsAsScope && isSystemActor(spec.owner)) {
    return {
      authzFailed: true,
      ...(scheduled ? { ownerLeft: true } : {}),
      ran: false,
      note: "scope actor does not match trigger scope",
    };
  }
  if (!runsAsScope && deps.identity.classify(spec.owner).type !== "internal") {
    return { authzFailed: true, ran: false, note: "owner is no longer an internal principal" };
  }
  const { kind: ownerKind, ref: ownerRef } = parseScopeId(spec.ownerScopeId);
  if (ownerKind === "persona" && !runsAsScope) {
    if (!ownerRef || !deps.personas) throw new Error("Cannot verify the persona role for this trigger");
    if (!(await deps.personas.role(actorId, ownerRef)))
      return {
        authzFailed: true,
        ...(scheduled ? { ownerLeft: true } : {}),
        ran: false,
        note: "the owner no longer has access to this persona",
      };
  }
  const threadRef = spec.threadRef ?? spec.fireKey;
  const isRoom = ownerKind === "channel" || ownerKind === "group";
  const roomAccess = runsAsScope && isRoom ? await resolveScopeActor(deps, ownerKind, ownerRef) : undefined;
  let currentMembers = roomAccess?.members;
  let conversation: TurnRequest["conversation"] = { kind: "dm", threadRef };
  let roster: DirectoryMember[] | undefined = roomAccess?.roster;
  let isPrivate: boolean | undefined;
  let surfaceOrigin: TurnRequest["surfaceOrigin"];
  const guestGroup = ownerKind === "group" && inGuestNamespace(ownerRef);
  const roomRef = guestGroup ? withoutGuestNamespace(ownerRef) : ownerRef;
  if (guestGroup) {
    if (spec.surface !== "cron" || runsAsScope || !tenantSettings().allowGuestActions)
      return { authzFailed: true, ran: false, note: "Guest scheduling is disabled." };
    const chat = parseGenericChatRef(GENERIC_CHAT, roomRef);
    if (chat?.kind !== "group") return { authzFailed: true, ran: false, note: "Invalid guest chat." };
    if (
      !(await deps.surfaceCache?.members(roomRef, { surface: chat.surface }, "internal"))?.some((member) =>
        samePerson(member, actorId),
      )
    )
      return { authzFailed: true, ran: false, note: "Cannot confirm the owner in this guest chat." };
    conversation = { kind: "group", channelRef: ownerRef, threadRef, isPrivate: true };
    surfaceOrigin = {
      author: { surface: chat.surface, account: chat.account },
      workspace: chat.account,
      ...guestAudience(),
      ...(spec.connectorSource
        ? { connectorSource: { ...spec.connectorSource, account: chat.account, chatId: chat.chat } }
        : {}),
    };
  } else if (isRoom && roomAccess?.allowed !== false) {
    [currentMembers, roster, isPrivate] = await Promise.all([
      currentMembers === undefined ? deps.currentScopeMembers?.(spec.ownerScopeId) : Promise.resolve(currentMembers),
      roomAccess
        ? Promise.resolve(roster)
        : deps.directory
            ?.conversationMembers?.(ownerKind, ownerRef)
            .catch(reportFailureAs("trigger home roster", undefined)),
      ownerKind === "channel"
        ? deps.directory?.channelPrivacy?.(ownerRef).catch(reportFailureAs("trigger home privacy", undefined))
        : Promise.resolve(undefined),
    ]);
    const audience =
      runsAsScope && currentMembers?.length
        ? currentMembers.map((m) => ({ externalId: m.id, ...(m.teamIds ? { teamIds: m.teamIds } : {}) }))
        : undefined;
    conversation = {
      kind: ownerKind,
      channelRef: ownerRef,
      threadRef,
      ...(isPrivate !== undefined ? { isPrivate } : {}),
      ...(audience ? { audience } : {}),
      ...(roster ? { publishMembers: roster.map((m) => ({ externalId: m.principalId })) } : {}),
    };
  } else if (!isRoom) {
    currentMembers = await deps.currentScopeMembers?.(spec.ownerScopeId);
  }

  const members = runsAsScope ? undefined : homeRoster(ownerKind, ownerRef, isPrivate, roster, currentMembers);
  const ownerIsMember = members?.some((ids) => ids.some((id) => samePerson(id, actorId)));
  if (scheduled && ownerIsMember === false)
    return { authzFailed: true, ownerLeft: true, ran: false, note: "the owner left this conversation" };
  let homeAccess: { ok: boolean; note?: string };
  if (roomAccess) {
    homeAccess = roomAccess.allowed ? { ok: true } : { ok: false, note: ROOM_ROSTER_SKIP_NOTE };
  } else if (guestGroup || runsAsScope || ownerIsMember || ownerKind === "persona") {
    homeAccess = { ok: true };
  } else if (ownerIsMember === false) {
    homeAccess = { ok: false, note: MEMBERSHIP_SKIP_NOTE };
  } else if (currentMembers !== undefined) {
    homeAccess = currentMembers.some((member) => samePerson(member.id, actorId))
      ? { ok: true }
      : { ok: false, note: MEMBERSHIP_SKIP_NOTE };
  } else if (!deps.directory) {
    homeAccess = { ok: true };
  } else {
    homeAccess = await actorMayReadScope(
      deps,
      actorId,
      ownerKind,
      ownerRef,
      spec.ownerScopeId,
      deps.currentScopeMembers !== undefined,
    );
  }
  const destinationIsHome = destinationIsHomeScope(ownerKind, roomRef, spec.ownerScopeId, spec.destination);
  let deliverable = true;
  if (spec.destination) {
    if (guestGroup) {
      deliverable = homeAccess.ok && destinationIsHome;
    } else if (roomAccess) {
      deliverable =
        homeAccess.ok &&
        (destinationIsHome ||
          (spec.destination.type === "principal" &&
            (await principalDestinationVisible(deps, actorId, spec.destination, true))));
    } else {
      deliverable = (destinationIsHome && homeAccess.ok) || (await destinationVisible(deps, actorId, spec.destination));
    }
  }
  const notVisibleNote = "destination is no longer visible to the cron owner — delivery skipped";
  const liveDelivery = spec.surface === "monitor" && Boolean(spec.destination) && deliverable;

  let status: TurnResult["status"] | undefined;
  let errorCode: string | undefined;
  let note: string | undefined;
  let userNote: string | undefined;
  let reply: string | undefined;
  let sessionId: string | undefined;
  let heldForApproval = false;
  let scriptVerdict: string | undefined;
  const sendErrorNotice = async (reason: string, terminal = false): Promise<void> => {
    if (!spec.errorNotice || !spec.destination || !deliverable) return;
    const text = spec.errorNotice(reason, terminal);
    if (!text) return;
    await deps.deliveries.enqueue({
      destination: spec.destination,
      text,
      idempotencyKey: `${spec.fireKey}:err`,
      provenance: deliveryProvenance(spec, threadRef),
      ...(spec.shadow ? { shadow: true } : {}),
    });
  };
  const runOnce = async () => {
    await spec.onClaimed?.();
    if (runsAsScope && !homeAccess.ok) {
      status = "refused";
      note = homeAccess.note ?? ROOM_ROSTER_SKIP_NOTE;
      return;
    }
    if (spec.message !== undefined) {
      status = "ok";
      if (!spec.destination) return;
      if (!deliverable) {
        status = "refused";
        note = notVisibleNote;
        return;
      }
      const attributeAs = await relayAttribution(deps, spec);
      await reachEnqueue({
        deliveries: deps.deliveries,
        destination: spec.destination,
        text: spec.message,
        idempotencyKey: spec.fireKey,
        provenance: deliveryProvenance(spec, threadRef),
        ...(attributeAs ? { attributeAs } : {}),
        ...(spec.shadow ? { shadow: true } : {}),
      });
      return;
    }
    if (!homeAccess.ok) {
      if (spec.requiresReport) status = "refused";
      note = homeAccess.note ?? MEMBERSHIP_SKIP_NOTE;
      return;
    }
    const res = await deps.run({
      surface: spec.surface,
      ...(surfaceOrigin ? { surfaceOrigin } : {}),
      actor: { externalId: actorId },
      conversation,
      text: typeof spec.input === "string" ? spec.input : spec.input(roster),
      ...(spec.displayText ? { displayText: spec.displayText } : {}),
      origin: {
        kind: "automation",
        fire: true,
        ...(spec.requireCronApprovals ? { requireCronApprovals: true } : {}),
        ...(spec.webhookOrigin || spec.surface === "webhook" ? { webhookOrigin: true } : {}),
        ...(spec.securityScreenData !== undefined ? { screenData: spec.securityScreenData } : {}),
        ...(spec.destination && deliverable ? { destination: spec.destination } : {}),
      },
      ...(spec.cronScript ? { cronScript: spec.cronScript } : {}),
      ...(spec.cronScriptTrial ? { cronScriptTrial: true } : {}),
      ...(spec.personaId ? { personaId: spec.personaId } : {}),
      ...(spec.botActor ? { botActor: true } : {}),
      ...(spec.infrequentCron ? { infrequentCron: true } : {}),
      ...(spec.modelAccount ? { modelAccount: spec.modelAccount } : {}),
      ...(spec.runtime ? { model: spec.runtime.modelId } : {}),
      ...turnModelOptions({
        automated: true,
        surface: spec.surface,
        infrequentCron: spec.infrequentCron,
        thinkingLevel: spec.runtime?.effortLevel ?? spec.thinkingLevel,
        fastMode: spec.fastMode ?? spec.runtime?.fastMode,
      }),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.attachments?.length ? { attachments: spec.attachments } : {}),
      ...(spec.readOnly ? { readOnly: true } : {}),
      ...(spec.approval ? { approval: spec.approval } : {}),
      ...(spec.continuesRunId ? { continuesRunId: spec.continuesRunId } : {}),
      ...(spec.memoryNotebookOnly ? { memoryNotebookOnly: true } : {}),
      ...(typeof spec.turnWallClockMs === "number" ? { turnWallClockMs: spec.turnWallClockMs } : {}),
      ...(liveDelivery ? { surfaceTools: true, addressed: true } : {}),
      idempotencyKey: spec.fireKey,
    });
    if (res.status === "queued") {
      if (!spec.redrivesHandOff) await sendErrorNotice(userFacingFailureClause(res));
      throw new TransientTurnFailure(`turn ${res.runId ?? ""} was still waiting to finish when this process shut down`);
    }
    status = res.status;
    errorCode = res.errorCode;
    reply = res.reply;
    sessionId = res.sessionId;
    heldForApproval = res.pendingApprovals?.some((approval) => !releasesQuarantinedContent(approval)) === true;
    scriptVerdict = res.scriptVerdict;
    if (
      (res.status === "silent" || (res.status === "ok" && !res.reply && !res.attachments?.length)) &&
      (await spec.requiresReport?.())
    ) {
      note = "The check returned no result.";
      await sendErrorNotice(note, true);
      return;
    }
    if (res.status === "silent") return;
    if (res.status === "pending_approval") {
      const reasons = (res.pendingApprovals ?? []).map((approval) => approval.reason).join("; ");
      note = `is waiting on an approval card sent to its owner${reasons ? `: ${reasons}` : ""}`;
      console.warn(`[trigger] ${spec.surface} ${spec.fireKey} ${note}`);
      return;
    }
    if (res.status === "ok" && (res.reply || res.attachments?.length)) {
      if (!spec.destination) return;
      if (liveDelivery) return;
      if (!deliverable) {
        status = "refused";
        note = notVisibleNote;
        return;
      }
      await reachEnqueue({
        deliveries: deps.deliveries,
        destination: res.persona ? wornOn(spec.destination, res.persona) : spec.destination,
        text: res.reply ?? "",
        ...(res.attachments?.length ? { attachments: res.attachments } : {}),
        idempotencyKey: spec.fireKey,
        provenance: deliveryProvenance(spec, threadRef, res),
        ...(spec.shadow ? { shadow: true } : {}),
      });
      return;
    }
    if (res.status === "ok") note = "produced no reply";
    else {
      note = res.reason ? `${res.status}: ${res.reason}` : res.status;
      userNote = userFacingFailureClause(res);
    }
  };
  let deferredNotice: string | undefined;
  const ran = await deps.idempotency.once(spec.fireKey, async () => {
    await runOnce();
    if (status && status !== "ok" && status !== "silent" && status !== "pending_approval") {
      const reason = userNote ?? note ?? status;
      if (await spec.requiresReport?.()) await sendErrorNotice(reason, true);
      else deferredNotice = reason;
    }
  });

  if (!ran) {
    const inFlight = !(await deps.idempotency.committed(spec.fireKey));
    return { authzFailed: false, ran: false, ...(inFlight ? { inFlight: true as const } : {}) };
  }

  if (deferredNotice) await sendErrorNotice(deferredNotice);
  const loggedNote = scriptVerdict && note ? `${scriptVerdict}; ${note}` : (scriptVerdict ?? note);
  return {
    authzFailed: false,
    ran,
    ...(status ? { status } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(loggedNote ? { note: loggedNote } : {}),
    ...(userNote ? { userNote } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(heldForApproval ? { heldForApproval: true as const } : {}),
  };
}
