import type { Tenant } from "../tenants/context.ts";
import { isSessionTurn } from "../core/turn-origin.ts";
import type {
  Conversation,
  Delivery,
  DeliveryProvenance,
  Destination,
  OutgoingAttachment,
  Principal,
  ScopeId,
  Session,
} from "../types.ts";
import { slackAppOf, wornOn } from "../types.ts";
import {
  openGroupViaSurface,
  reachEnqueue,
  throughItsPoster,
  resolveReachTarget,
  withReact,
  withEdit,
  withDelete,
  type ReachResolution,
} from "../reach/reach.ts";
import type { ResolvedRoomAudience } from "../reach/room-audience.ts";
import { withFreshScopeAudience } from "../resolution/scope-membership.ts";
import { type SandboxHandle } from "../sandbox/sandbox.ts";
import type {
  SurfaceToolDeps,
  SurfacePostResult,
  PostedFileMeta,
  SurfaceReactInput,
  SurfaceEditInput,
  SurfaceDeleteInput,
  SurfaceSearchResult,
} from "../tools/primitives.ts";
import type { BlobTransferStore } from "../persistence/blob-transfer.ts";
import {
  collectNamedOutbound,
  parseOutboundFiles,
  type OutboundFile,
  type OpenStoredFile,
  type ArtifactRegistration,
} from "../core/attachments.ts";
import {
  parseTriggerBots,
  otherBots,
  type ChannelPolicy,
  type TriggerBot,
} from "../surface-cache/channel-policy-store.ts";
import { isoFromTs } from "../util/message-tag.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { adminSessionUrl } from "../util/admin-links.ts";
import {
  itemsForRun,
  stripAckPrefix,
  surfaceEnqueues,
  turnPostKeys,
  type TurnPostKeys,
} from "../core/orchestrator/turn-helpers.ts";
import { replyEditNote } from "../delivery/run-result-delivery.ts";
import { editableIn, SLACK, threadTargetIn, turnCapabilities } from "./registry.ts";
import { sleep } from "../util/async.ts";
import { foldPrincipalId, ownPrivateConversation } from "../directory/person.ts";
import { mentionedUserIds } from "../slack/mrkdwn.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { Item } from "../sessions/items.ts";
import type { OrchestratorDeps, OrchestratorInput } from "../core/orchestrator/types.ts";

const SURFACE_READ_MAX = 200;
const SURFACE_SEARCH_DEFAULT = 10;
const SURFACE_SEARCH_MAX = 40;

const DELIVERY_SETTLE_WAIT_MS = 1_000;
const DELIVERY_SETTLE_POLL_MS = 40;

function deliversOwnMessageTs(destination: Destination): boolean {
  return (
    (destination.type === SLACK || destination.type === "group") &&
    !destination.react &&
    !destination.delete &&
    !destination.keychainAskId &&
    !destination.commandApprovalId &&
    !destination.deploymentAccess
  );
}

async function waitForDeliverySettle(deliveries: Pick<DeliveryStore, "get">, id: string): Promise<Delivery | null> {
  const maxPolls = DELIVERY_SETTLE_WAIT_MS / DELIVERY_SETTLE_POLL_MS;
  for (let polls = 0; ; polls++) {
    let d: Delivery | null;
    try {
      d = await deliveries.get(id);
    } catch (err) {
      console.error("%s", "[surface] delivery settle check failed:", (err as Error).message);
      return null;
    }
    if (d && (d.deliveredAt !== null || d.failedReason !== undefined)) return d;
    if (polls >= maxPolls) return d;
    await sleep(DELIVERY_SETTLE_POLL_MS, { unref: true });
  }
}

function deliveryFailureMessage(reason: string, destination: Destination): string {
  const ref = destination.edit?.messageTs;
  if (
    ref &&
    (reason === "cant_update_message" || reason === "edit_target_not_found" || reason === "edit_window_closed")
  )
    return `ref ${ref} isn't one of my own messages (Slack refused: ${reason}) — I can only edit or delete messages I posted; use the ts my own post or edit returned`;
  return `delivery failed (${reason})`;
}

export interface SpineState {
  surfaceOutboundCount: number;
  crossConversationPosts: number;
  turnUserEntrySeq: number | undefined;
  occupiedPostKeys?: Set<string>;
  reusablePosts?: Delivery[];
}

export interface SurfaceToolsContext {
  tenant: Tenant;
  deps: OrchestratorDeps;
  input: OrchestratorInput;
  actor: Principal;
  conversation: Conversation;
  session: Session;
  scopeId: ScopeId;
  internalAudience?: boolean;
  roomAudience?: () => Promise<ResolvedRoomAudience>;
  confirmedExternalAudience?: () => Promise<boolean>;
  strictReadOnly: boolean;
  defaultDestination: Destination | undefined;
  blobTransfer: BlobTransferStore;
  fileRegistration: ArtifactRegistration;
  openStored?: OpenStoredFile;
  provision: (sandboxId?: string) => Promise<SandboxHandle>;
  postProvenance: (deliveryKey: string) => DeliveryProvenance;
  postKeys: TurnPostKeys;
  spine: SpineState;
}

function postedFileMetas(attachments: readonly OutgoingAttachment[]): PostedFileMeta[] {
  return attachments.map((a) => ({
    name: a.name,
    mimetype: a.mimetype,
    sizeBytes: a.sizeBytes,
    ...(a.artifactId ? { artifactId: a.artifactId } : {}),
  }));
}

export function surfaceToolsActive(
  ctx: Pick<SurfaceToolsContext, "input" | "strictReadOnly" | "defaultDestination">,
): boolean {
  return !ctx.strictReadOnly && !!ctx.input.surfaceTools && !!ctx.defaultDestination;
}

function postActionKind(destination: Destination): "react" | "edit" | "delete" | "pin" | "post" {
  if (destination.react) return "react";
  if (destination.edit) return "edit";
  if (destination.delete) return "delete";
  if (destination.pin) return "pin";
  return "post";
}

function sameAttachments(
  a: readonly OutgoingAttachment[] | undefined,
  b: readonly OutgoingAttachment[] | undefined,
): boolean {
  const xs = a ?? [];
  const ys = b ?? [];
  return (
    xs.length === ys.length &&
    xs.every(
      (x, i) =>
        Boolean(x.artifactId) &&
        x.artifactId === ys[i]!.artifactId &&
        x.name === ys[i]!.name &&
        x.mimetype === ys[i]!.mimetype &&
        x.sizeBytes === ys[i]!.sizeBytes,
    )
  );
}

function sameReusablePost(
  d: Delivery,
  destination: Destination,
  attachments: readonly OutgoingAttachment[] | undefined,
): boolean {
  const a = d.destination;
  return (
    a.type === destination.type &&
    a.target === destination.target &&
    a.threadTs === destination.threadTs &&
    postActionKind(a) === postActionKind(destination) &&
    a.react?.messageTs === destination.react?.messageTs &&
    a.react?.emoji === destination.react?.emoji &&
    a.edit?.messageTs === destination.edit?.messageTs &&
    a.delete?.messageTs === destination.delete?.messageTs &&
    a.pin?.messageTs === destination.pin?.messageTs &&
    a.pin?.remove === destination.pin?.remove &&
    sameAttachments(d.attachments, destination.react || destination.delete ? undefined : attachments)
  );
}

async function enqueueSkippingFailed(ctx: {
  destination: Destination;
  postKeys: TurnPostKeys;
  occupied?: Set<string>;
  firstKey?: string;
  firstSeq?: number;
  enqueueAt: (idempotencyKey: string) => Promise<Delivery>;
}): Promise<Delivery> {
  const nextKey = (seq?: number) => {
    let key = ctx.postKeys.key(ctx.destination, seq ?? ctx.postKeys.take());
    while (ctx.occupied?.has(key)) key = ctx.postKeys.key(ctx.destination, ctx.postKeys.take());
    return key;
  };
  let key = ctx.firstKey ?? nextKey(ctx.firstSeq);
  let delivery = await ctx.enqueueAt(key);
  while (delivery.failedReason) {
    ctx.occupied?.add(key);
    key = nextKey();
    delivery = await ctx.enqueueAt(key);
  }
  return delivery;
}

export async function enqueueDirectReply(ctx: {
  deliveries: DeliveryStore;
  destination: Destination;
  text: string;
  key: string | { postKeys: TurnPostKeys; occupied?: Set<string> };
  postProvenance: (deliveryKey: string) => DeliveryProvenance;
  retracted?: readonly string[];
}): Promise<void> {
  const editNote = replyEditNote(ctx.retracted);
  const destination = editNote ? { ...ctx.destination, editNote } : ctx.destination;
  const enqueueAt = (idempotencyKey: string) =>
    reachEnqueue({
      deliveries: ctx.deliveries,
      destination,
      text: ctx.text,
      idempotencyKey,
      provenance: ctx.postProvenance(idempotencyKey),
    });
  if (typeof ctx.key === "string") {
    await enqueueAt(ctx.key);
    return;
  }
  await enqueueSkippingFailed({
    destination: ctx.destination,
    postKeys: ctx.key.postKeys,
    ...(ctx.key.occupied ? { occupied: ctx.key.occupied } : {}),
    enqueueAt,
  });
}

async function settlePostRows(
  deliveries: DeliveryStore,
  posts: readonly Delivery[],
  fallbackProvenance: (deliveryKey: string) => DeliveryProvenance,
): Promise<boolean> {
  const expired = posts.filter((d) => !d.failedReason && d.deliveredAt === null && d.expiredAt !== undefined);
  for (const d of expired)
    await reachEnqueue({
      deliveries,
      destination: d.destination,
      text: d.text,
      ...(d.attachments?.length ? { attachments: d.attachments } : {}),
      idempotencyKey: d.idempotencyKey,
      provenance: d.provenance ?? fallbackProvenance(d.idempotencyKey),
    });
  return (
    expired.length > 0 || posts.some((d) => !d.failedReason && (d.deliveredAt !== null || d.expiredAt === undefined))
  );
}

export async function resolveRunPosts(ctx: {
  deliveries: DeliveryStore;
  runPosts: readonly Delivery[];
  turnItems: readonly Item[];
  sinceSeq: number;
  surfaceName: string;
  postProvenance: (deliveryKey: string) => DeliveryProvenance;
}): Promise<{
  posts: Delivery[];
  enqueues: ReturnType<typeof surfaceEnqueues>;
  settled: boolean;
}> {
  const { deliveries, runPosts, turnItems, sinceSeq, surfaceName, postProvenance } = ctx;
  const recorded = surfaceEnqueues(turnItems, sinceSeq, surfaceName);
  const knownIds = new Set(runPosts.map((d) => d.id));
  const extraRows = (
    await Promise.all(
      [...new Set([...recorded.settledIds, ...recorded.interruptedIds])]
        .filter((id) => !knownIds.has(id))
        .map((id) => deliveries.get(id)),
    )
  ).filter((d): d is Delivery => d !== null);
  const posts = [...runPosts, ...extraRows];
  const settled = await settlePostRows(deliveries, posts, postProvenance);
  const failedIds = new Set(posts.filter((d) => Boolean(d.failedReason)).map((d) => d.id));
  const enqueues = failedIds.size ? surfaceEnqueues(turnItems, sinceSeq, surfaceName, failedIds) : recorded;
  return { posts, enqueues, settled };
}

export async function replayRecordedSurfaceAnswer(ctx: {
  deps: Pick<OrchestratorDeps, "deliveries">;
  input: Pick<OrchestratorInput, "addressed" | "runId">;
  session: Pick<Session, "id" | "threadRef">;
  defaultDestination: Destination | undefined;
  surfaceName: string;
  turnItems: readonly Item[];
  userSeq: number;
  pendingSince?: number;
  text: string;
  postProvenance: (deliveryKey: string) => DeliveryProvenance;
}): Promise<"settled" | "nudge"> {
  const { deps, input, defaultDestination } = ctx;
  if (!input.runId) return "settled";
  const keys = turnPostKeys(input.runId);
  const sessionDeliveries = await deps.deliveries.listBySourceSession(ctx.session.id, ctx.session.threadRef, {
    idempotencyKey: { prefix: keys.postPrefix, exact: keys.ackKey },
  });
  const items = itemsForRun(ctx.turnItems, input.runId);
  const { posts, enqueues, settled } = await resolveRunPosts({
    deliveries: deps.deliveries,
    runPosts: sessionDeliveries.filter((d) => keys.isFinalPostKey(d.idempotencyKey)),
    turnItems: items,
    sinceSeq: ctx.pendingSince ?? ctx.userSeq,
    surfaceName: ctx.surfaceName,
    postProvenance: ctx.postProvenance,
  });
  if (settled) return "settled";
  if ((!input.addressed && ctx.pendingSince === undefined) || !defaultDestination) return "settled";
  if (enqueues.succeeded > 0) return "settled";
  const failedKeys = new Set(posts.filter((d) => d.failedReason).map((d) => d.idempotencyKey));
  let nextSeq = enqueues.completed;
  let directKey: string;
  for (;;) {
    while (failedKeys.has(keys.key(defaultDestination, nextSeq))) nextSeq += 1;
    directKey = keys.key(defaultDestination, nextSeq);
    const fallbackKey = keys.key(defaultDestination, nextSeq + 1);
    const unchecked = [directKey, fallbackKey].filter((k) => !failedKeys.has(k));
    const found = unchecked.length ? await deps.deliveries.listByKeys(unchecked) : [];
    if (!found.length) break;
    if (await settlePostRows(deps.deliveries, found, ctx.postProvenance)) return "settled";
    for (const d of found) if (d.failedReason) failedKeys.add(d.idempotencyKey);
  }
  if (ctx.pendingSince !== undefined) return "nudge";
  const ack = sessionDeliveries.find((d) => d.idempotencyKey === keys.ackKey)?.text;
  const text = stripAckPrefix(ctx.text, ack).trim();
  if (!text) return "settled";
  await enqueueDirectReply({
    deliveries: deps.deliveries,
    destination: defaultDestination,
    text,
    key: directKey,
    postProvenance: ctx.postProvenance,
  });
  return "settled";
}

export function createSurfaceToolDeps(ctx: SurfaceToolsContext): SurfaceToolDeps | undefined {
  const {
    tenant,
    deps,
    input,
    actor,
    conversation,
    session,
    scopeId,
    defaultDestination,
    blobTransfer,
    fileRegistration,
    provision,
    postProvenance,
    postKeys,
    spine,
  } = ctx;
  if (!surfaceToolsActive(ctx) || !defaultDestination) return undefined;
  const currentDestination = defaultDestination;
  const textOnly = (d: Destination) => turnCapabilities(deps.surfaces.get(d.type), input)?.textOnly === true;
  const editable = (d: Destination) => editableIn(deps.surfaces, d.type, input);
  const externalAccount = Boolean(
    currentDestination.type === SLACK && deps.externalSlackPolicies?.[currentDestination.account?.id ?? "default"],
  );
  const internalAudience = ctx.internalAudience === true;
  const crossScopeReadBlocked = !internalAudience && currentDestination.audienceScopeId !== scopeId;
  const readBlockedMessage = crossScopeReadBlocked
    ? "reading another conversation requires an all-internal audience"
    : undefined;
  const surfaceContext = externalAccount || crossScopeReadBlocked ? undefined : deps.surfaceContext;
  const surfaceCache = externalAccount || crossScopeReadBlocked ? undefined : deps.surfaceCache;
  const homeSurface = deps.surfaces.get(currentDestination.type);
  const mirroredHome =
    !externalAccount && !crossScopeReadBlocked && homeSurface?.capabilities.mirrored ? homeSurface : undefined;
  const rateLimitRecipient =
    input.origin?.kind === "human" &&
    !isSessionTurn(input) &&
    homeSurface?.capabilities.nativeActor &&
    currentDestination.target
      ? { rateLimitRecipient: { target: currentDestination.target, user: actor.id } }
      : {};
  let editRefConsumed = false;
  let mentionRoster: { ids: Set<string>; known: boolean } | undefined;
  const rosterForMentions = async (): Promise<{ ids: Set<string>; known: boolean }> => {
    mentionRoster ??= await (async () => {
      const ids = new Set<string>();
      for (const p of [actor, ...conversation.audience]) {
        const key = foldPrincipalId(p.id);
        if (key) ids.add(key);
      }
      try {
        for (const m of (await deps.directory.getMany([...ids])).values()) {
          const key = foldPrincipalId(m.principalId);
          if (key) ids.add(key);
          if (m.slackId) ids.add(m.slackId);
        }
        return { ids, known: true };
      } catch {
        return { ids, known: false };
      }
    })();
    return mentionRoster;
  };
  const resolveDestination = async (
    target?: {
      channel?: string;
      recipient?: string;
      participants?: readonly string[];
    },
    opts?: { mayOpenGroup?: boolean },
  ): Promise<{ ok: true; destination: Destination } | { ok: false; message: string }> => {
    if (
      !target ||
      (target.channel === undefined && target.recipient === undefined && target.participants === undefined)
    ) {
      return { ok: true, destination: currentDestination };
    }
    if (
      target.channel !== undefined &&
      conversation.channelRef &&
      (target.channel === conversation.channelRef ||
        target.channel.replace(/^#/, "").toLowerCase() === conversation.channelName?.toLowerCase())
    ) {
      return { ok: true, destination: { ...currentDestination, target: conversation.channelRef } };
    }
    if (await ctx.confirmedExternalAudience?.()) {
      return { ok: false, message: "reaching other conversations is not available in externally shared conversations" };
    }
    const r: ReachResolution = await resolveReachTarget(
      {
        resolveRecipient: (q) => deps.directory.resolve(q),
        resolveChannel: (q) => deps.directory.resolveChannel(q),
        channelMember: (c, p) => deps.directory.channelMember(c, p),
        resolveGroup: (parts) => deps.directory.resolveGroupByParticipants(parts, SLACK),
        groupMember: (g, p) => deps.directory.groupMember(g, p),
        directoryMember: (p) => deps.directory.get(p),
        ...(surfaceContext
          ? {
              openGroup: (parts: readonly string[]) =>
                openGroupViaSurface((query) => surfaceContext.pull(SLACK, query), parts),
              registerGroup: (g: string, parts: readonly string[]) => deps.directory.upsertGroup(g, parts, SLACK),
            }
          : {}),
      },
      {
        ...(target.channel !== undefined ? { channel: target.channel } : {}),
        ...(target.recipient !== undefined ? { recipient: target.recipient } : {}),
        ...(target.participants !== undefined ? { participants: target.participants } : {}),
      },
      actor.id,
      { mayOpenGroup: opts?.mayOpenGroup === true },
    );
    if (!r.ok) return { ok: false, message: r.message };
    const { persona } = currentDestination;
    return {
      ok: true,
      destination: persona ? wornOn(r.destination, persona, slackAppOf(currentDestination)) : r.destination,
    };
  };
  const enqueue = async (
    destination: Destination,
    postText: string,
    seq: number,
    attachments?: OutgoingAttachment[],
  ): Promise<SurfacePostResult> => {
    try {
      const target = await throughItsPoster(deps.deliveries, tenant, destination);
      const reusableIdx = spine.reusablePosts?.findIndex((d) => sameReusablePost(d, target, attachments)) ?? -1;
      const reusable = reusableIdx >= 0 ? spine.reusablePosts!.splice(reusableIdx, 1)[0] : undefined;
      const delivery = await enqueueSkippingFailed({
        destination,
        postKeys,
        ...(spine.occupiedPostKeys ? { occupied: spine.occupiedPostKeys } : {}),
        ...(reusable ? { firstKey: reusable.idempotencyKey } : { firstSeq: seq }),
        enqueueAt: (idempotencyKey) =>
          reachEnqueue({
            deliveries: deps.deliveries,
            destination: target,
            text: postText,
            ...(attachments?.length ? { attachments } : {}),
            idempotencyKey,
            provenance: postProvenance(idempotencyKey),
          }),
      });
      spine.surfaceOutboundCount += 1;
      if (input.runId) deps.turnStream.markSurfacePosted(input.runId);
      if (deliversOwnMessageTs(destination)) {
        const settled = await waitForDeliverySettle(deps.deliveries, delivery.id);
        if (settled?.failedReason)
          return {
            ok: false,
            message: deliveryFailureMessage(settled.failedReason, destination),
            deliveryId: delivery.id,
          };
        if (settled?.messageTs) return { ok: true, deliveryId: delivery.id, ts: settled.messageTs };
      }
      return { ok: true, deliveryId: delivery.id };
    } catch (e) {
      return { ok: false, message: errMessage(e) };
    }
  };
  const buildDebugFooter = (): string | undefined => {
    if (!deps.surfaceDebugFooter || !deps.publicWebUrl) return undefined;
    const base = adminSessionUrl(deps.publicWebUrl, session.id);
    const contextUrl = spine.turnUserEntrySeq !== undefined ? `${base}?turn=${spine.turnUserEntrySeq}` : base;
    return `<${base}|session>   <${contextUrl}|context>`;
  };
  const channelBots = async (container: string) => {
    if (!surfaceCache) return [];
    return mirroredHome
      ? surfaceCache.bots(mirroredHome.containerOf(container), { surface: mirroredHome.kind })
      : surfaceCache.bots(container);
  };
  let coverageChecked = false;
  let coverageSince: string | undefined;
  const coverageForTurn = async (): Promise<string | undefined> => {
    if (coverageChecked) return coverageSince;
    coverageChecked = true;
    const container = currentDestination.target ?? conversation.channelRef ?? conversation.threadRef;
    if (!surfaceCache || !container) return coverageSince;
    const st = await (
      mirroredHome
        ? surfaceCache.containerState(mirroredHome.containerOf(container), { surface: mirroredHome.kind })
        : surfaceCache.containerState(container)
    ).catch(swallowAs("surface cache: container coverage", null));
    coverageSince = st?.oldestTs ? isoFromTs(st.oldestTs) || undefined : undefined;
    return coverageSince;
  };
  const resolveFiles = async (
    files?: readonly OutboundFile[],
    sandboxId?: string,
  ): Promise<{ ok: true; attachments?: OutgoingAttachment[] } | { ok: false; message: string }> => {
    if (!files?.length) return { ok: true };
    const parsed = parseOutboundFiles(files);
    if (!parsed.ok) return parsed;
    const r = await collectNamedOutbound(
      deps.sandbox,
      () => provision(sandboxId),
      files,
      blobTransfer,
      fileRegistration,
      [],
      ctx.openStored,
    );
    const bad = [
      ...r.missing.map((p) => `${p} (not found)`),
      ...r.empty.map((p) => `${p} (empty)`),
      ...r.oversized.map((p) => `${p} (too large)`),
    ];
    if (bad.length)
      return { ok: false, message: `couldn't attach: ${bad.join(", ")} — nothing was sent; fix the path(s) and retry` };
    return { ok: true, attachments: r.attachments };
  };
  return {
    post: async (postText, opts, files, sandboxId) => {
      const seq = postKeys.take();
      let destination = currentDestination;
      if (opts?.ts && destination.type !== "principal") {
        destination = { ...destination, target: await threadTargetIn(deps.surfaces, destination, opts.ts) };
      } else if (opts?.broadcast && destination.type !== "principal" && conversation.channelRef) {
        destination = { ...destination, target: conversation.channelRef };
      }
      if (files?.length && textOnly(destination))
        return { ok: false, message: "This conversation takes text messages only; nothing was sent." };
      const f = await resolveFiles(files, sandboxId);
      if (!f.ok) return { ok: false, message: f.message };
      let unknownMentions: string[] | undefined;
      if (postText.includes("<@") && deliversOwnMessageTs(destination)) {
        const roster = await rosterForMentions();
        if (roster.known)
          unknownMentions = [...new Set(mentionedUserIds(postText).filter((id) => !roster.ids.has(id)))];
      }
      const footer = buildDebugFooter();
      const run = input.runId ? await deps.runs?.get(input.runId) : null;
      const editRef =
        !editRefConsumed && destination.target === currentDestination.target ? run?.deliveryState?.editRef : undefined;
      if (editRef) editRefConsumed = true;
      const projectedDestination = {
        ...destination,
        ...(editRef ? { editRef } : {}),
        ...(footer ? { debugFooter: footer } : {}),
      };
      const sent = await enqueue(projectedDestination, postText, seq, f.attachments);
      const withAttachments =
        sent.ok && f.attachments?.length ? { ...sent, attachments: postedFileMetas(f.attachments) } : sent;
      if (!unknownMentions?.length) return withAttachments;
      const raw = unknownMentions.map((id) => `<@${id}>`).join(", ");
      return {
        ...withAttachments,
        notes: [
          `mention id(s) ${raw} aren't recognized members of this conversation — the message went out as written, so an unverified id may ping an unintended person; edit the message${sent.ok && sent.ts ? ` (ts ${sent.ts})` : ""} to fix it`,
        ],
      };
    },
    reach: async (postText, target, files, sandboxId) => {
      if (await ctx.confirmedExternalAudience?.())
        return { ok: false, message: "reach is not available in externally shared conversations" };
      const seq = postKeys.take();
      if (spine.crossConversationPosts >= 5) return { ok: false, message: "outbound limit reached for this turn" };
      const selectors = [
        target.channel !== undefined,
        target.recipient !== undefined,
        target.participants !== undefined,
      ].filter(Boolean).length;
      if (selectors !== 1)
        return { ok: false, message: "reach needs exactly one of: channel, recipient, or participants." };
      const f = await resolveFiles(files, sandboxId);
      if (!f.ok) return { ok: false, message: f.message };
      const sending = postText.trim().length > 0 || (f.attachments?.length ?? 0) > 0;
      const d = await resolveDestination(target, { mayOpenGroup: sending });
      if (!d.ok) return { ok: false, message: d.message };
      const r0 = await enqueue(d.destination, postText, seq, f.attachments);
      if (!r0.ok) return r0;
      const r = f.attachments?.length ? { ...r0, attachments: postedFileMetas(f.attachments) } : r0;
      spine.crossConversationPosts += 1;
      let label = `a group DM (${target.participants?.length ?? 0} people)`;
      if (target.channel !== undefined) label = `#${target.channel.replace(/^#/, "")}`;
      else if (target.recipient !== undefined) label = `a DM to ${target.recipient}`;
      return { ...r, matched: label };
    },
    react: async (input: SurfaceReactInput) => {
      const seq = postKeys.take();
      const d = await resolveDestination({
        ...(input.channel !== undefined ? { channel: input.channel } : {}),
        ...(input.participants !== undefined ? { participants: input.participants } : {}),
      });
      if (!d.ok) return { ok: false, message: d.message };
      if (d.destination.type === "principal")
        return { ok: false, message: "I can only react to a message in a channel, group DM, or this conversation." };
      if (textOnly(d.destination)) return { ok: false, message: "Reactions aren't supported in this conversation." };
      return enqueue(withReact(d.destination, { messageTs: input.ts, emoji: input.emoji }), "", seq);
    },
    edit: async (input: SurfaceEditInput) => {
      const seq = postKeys.take();
      const d = await resolveDestination({
        ...(input.channel !== undefined ? { channel: input.channel } : {}),
        ...(input.participants !== undefined ? { participants: input.participants } : {}),
      });
      if (!d.ok) return { ok: false, message: d.message };
      if (!editable(d.destination))
        return { ok: false, message: "I can only edit a Slack message in a channel, group DM, or this conversation." };
      return enqueue(withEdit(d.destination, input.ref), input.text, seq);
    },
    delete: async (input: SurfaceDeleteInput) => {
      const seq = postKeys.take();
      const d = await resolveDestination({
        ...(input.channel !== undefined ? { channel: input.channel } : {}),
        ...(input.participants !== undefined ? { participants: input.participants } : {}),
      });
      if (!d.ok) return { ok: false, message: d.message };
      if (textOnly(d.destination)) return { ok: false, message: "Messages in this conversation can't be deleted." };
      return enqueue(withDelete(d.destination, { messageTs: input.ref }), "", seq);
    },
    readThread: async (opts?: { limit?: number }) => {
      if (!surfaceContext)
        return { ok: false, message: readBlockedMessage ?? "the surface can't be read from this turn" };
      if (!currentDestination.target) return { ok: false, message: "this conversation has no thread to read" };
      const result = await surfaceContext.pull(input.surface ?? "unknown", {
        conversationTarget: currentDestination.target,
        viewer: actor.id,
        ...rateLimitRecipient,
        ...(opts?.limit !== undefined ? { count: Math.max(1, Math.min(SURFACE_READ_MAX, opts.limit)) } : {}),
      });
      if (!result) return { ok: false, message: "the surface didn't answer in time" };
      if (result.note && !result.messages?.length) return { ok: false, message: result.note };
      return { ok: true, messages: result.messages, ...(result.note ? { message: result.note } : {}) };
    },
    whatsNew: async (opts?: { since?: string }) => {
      if (!surfaceContext)
        return { ok: false, message: readBlockedMessage ?? "the surface can't be read from this turn" };
      const dest = currentDestination;
      if (!dest.target) return { ok: false, message: "this conversation has nothing to check" };
      const result = await surfaceContext.pull(input.surface ?? "unknown", {
        conversationTarget: dest.target,
        viewer: actor.id,
        ...rateLimitRecipient,
        count: SURFACE_READ_MAX,
      });
      if (!result) return { ok: false, message: "the surface didn't answer in time" };
      if (result.note && !result.messages?.length) return { ok: false, message: result.note };
      const msgs = (result.messages ?? []) as Array<{ ts?: string; threadTs?: string }>;
      const since = opts?.since;
      const self = new Set(result.selfTs);
      const newer = msgs.filter(
        (m) => typeof m?.ts === "string" && (since === undefined || m.ts > since) && !self.has(m.ts),
      );
      const isDm = conversation.kind === "dm";
      const hereRoot = dest.target.slice(dest.target.lastIndexOf(":") + 1);
      const otherRoots = new Set<string>();
      let hereNew = 0;
      for (const m of newer) {
        if (isDm || m.threadTs === hereRoot || m.ts === hereRoot) hereNew++;
        else if (m.threadTs) otherRoots.add(m.threadTs);
      }
      const latest = msgs.reduce<string | undefined>(
        (acc, m) => (typeof m?.ts === "string" && (!acc || m.ts > acc) ? m.ts : acc),
        undefined,
      );
      const coverage = await coverageForTurn();
      return {
        ok: true,
        hereNew,
        activeSubConversations: otherRoots.size,
        ...(result.note ? { message: result.note } : {}),
        ...(latest ? { latest } : {}),
        ...(coverage ? { coverageSince: coverage } : {}),
      };
    },
    search: async (query: string, opts?: { limit?: number; source?: "mirror" | "slack" }) => {
      const q = query.trim();
      const coverage = await coverageForTurn();
      const withCoverage = (r: SurfaceSearchResult): SurfaceSearchResult =>
        coverage ? { ...r, coverageSince: coverage } : r;
      if (!q) return withCoverage({ ok: true, hits: [], source: "cache" });
      const limit = Math.max(1, Math.min(SURFACE_SEARCH_MAX, opts?.limit ?? SURFACE_SEARCH_DEFAULT));
      const dest = currentDestination;
      const shapeHits = (messages: unknown[], prefiltered = false) =>
        (messages as Array<{ ts?: string; time?: string; author?: string; text?: string }>)
          .filter((m) => typeof m?.text === "string" && (prefiltered || m.text.toLowerCase().includes(q.toLowerCase())))
          .slice(-limit)
          .map((m) => ({
            ...(m.ts ? { ref: m.ts } : {}),
            ...(m.author ? { author: m.author } : {}),
            ...(m.time ? { when: m.time } : {}),
            snippet: String(m.text).slice(0, 200),
          }));
      if (opts?.source === "slack") {
        if (input.botActor)
          return {
            ok: false,
            message:
              "live search runs as a person's own Slack login, so a Slack bot's turn cannot use it; search the mirror",
          };
        const liveAudience = internalAudience && ctx.roomAudience ? await ctx.roomAudience() : undefined;
        if (!liveAudience?.internalRoom)
          return {
            ok: false,
            message: "live search across Slack requires an all-internal conversation; search this conversation instead",
          };
        const ownDm =
          conversation.kind === "dm" && ownPrivateConversation(actor.id, scopeId, currentDestination.audienceScopeId);
        const viewerSlackId = liveAudience.viewerSlackId;
        const searchRoom =
          liveAudience.searchRoom && (liveAudience.searchRoom.kind !== "dm" || ownDm)
            ? liveAudience.searchRoom
            : { kind: "public" as const };
        if (!surfaceContext?.searchLive) return { ok: false, message: "live search isn't available from this turn" };
        if (!dest.target) return { ok: false, message: "this conversation has nothing to search" };
        const result = await surfaceContext.searchLive(input.surface ?? "unknown", {
          conversationTarget: dest.target,
          viewer: actor.id,
          ...(viewerSlackId ? { viewerSlackId } : {}),
          searchRoom,
          ...rateLimitRecipient,
          count: SURFACE_READ_MAX,
          searchAll: q,
        });
        if (!result) return { ok: false, message: "the surface didn't answer in time" };
        if (result.liveSearch === "unconfigured") return { ok: false, message: "[live search isn't configured]" };
        if (result.liveSearch === "unconnected")
          return {
            ok: false,
            message:
              "[live search runs as the asking person's own Slack login, and this turn has no connected one. " +
              "Reading this conversation's history needs no personal login, so read it before concluding anything is missing; " +
              "only if the message is elsewhere, and a person asked, point them at " +
              (deps.publicWebUrl
                ? `${deps.publicWebUrl.replace(/\/$/, "")}/connect/slack/self-connect`
                : "the web UI's Connectors page") +
              " to connect their Slack (signing in there identifies them; no link needs minting) " +
              "instead of concluding the message doesn't exist; " +
              "on an autonomous turn just say what you couldn't search]",
          };
        const afterSearch = await withFreshScopeAudience(
          async () => (await ctx.confirmedExternalAudience?.()) === true || !(await ctx.roomAudience?.())?.internalRoom,
        );
        if (afterSearch)
          return {
            ok: false,
            message: "live search across Slack requires an all-internal conversation; search this conversation instead",
          };
        if (result.note && !result.messages?.length) return { ok: false, message: result.note };
        return withCoverage({
          ok: true,
          hits: shapeHits(result.messages ?? [], true),
          source: "slack",
          ...(result.note ? { message: result.note } : {}),
        });
      }
      const container = dest.target ?? conversation.channelRef ?? conversation.threadRef;
      const containerId = mirroredHome && container ? mirroredHome.containerOf(container) : "";
      if (surfaceCache && mirroredHome && containerId) {
        const hits = await surfaceCache.search(q, {
          surface: mirroredHome.kind,
          container: containerId,
          limit,
        });
        return withCoverage({
          ok: true,
          hits: hits.map((hit) => ({
            ref: hit.ts,
            ...(hit.authorName ? { author: hit.authorName } : {}),
            when: isoFromTs(hit.ts),
            snippet: hit.text.slice(0, 200),
          })),
          source: "cache",
          message: `Search covers stored ${mirroredHome.label} events only; older or missed messages may be absent.`,
        });
      }
      if (opts?.source === "mirror") {
        return {
          ok: false,
          message: readBlockedMessage ?? "Stored Slack message search is unavailable; no live search was performed.",
        };
      }
      if (!surfaceContext) return { ok: false, message: readBlockedMessage ?? "search isn't available from this turn" };
      if (!dest.target) return { ok: false, message: "this conversation has nothing to search" };
      const result = await surfaceContext.pull(input.surface ?? "unknown", {
        conversationTarget: dest.target,
        viewer: actor.id,
        ...rateLimitRecipient,
        count: SURFACE_READ_MAX,
        match: q,
      });
      if (!result) return { ok: false, message: "the surface didn't answer in time" };
      if (result.note && !result.messages?.length) return { ok: false, message: result.note };
      return withCoverage({
        ok: true,
        hits: shapeHits(result.messages ?? []),
        source: "live",
        ...(result.note ? { message: result.note } : {}),
      });
    },
    getStandingOrder: async () => {
      if (!deps.channelPolicy) return { ok: false, message: "standing orders aren't available on this turn" };
      if (conversation.kind === "dm" || !conversation.channelRef)
        return { ok: false, message: "standing orders are per-channel — there isn't one for a DM." };
      const [p, seen] = await Promise.all([
        deps.channelPolicy.get(conversation.channelRef),
        channelBots(conversation.channelRef),
      ]);
      const others = otherBots(seen, p?.bots);
      return {
        ok: true,
        orders: p?.orders ?? "",
        ...(p?.bots && Object.keys(p.bots).length ? { bots: p.bots } : {}),
        ...(others.length ? { otherBots: others } : {}),
        ...(p?.ambientEnabled !== undefined ? { ambientEnabled: p.ambientEnabled } : {}),
      };
    },
    setStandingOrder: async (
      orders: string | undefined,
      bots?: Record<string, boolean>,
      ambientEnabled?: boolean | null,
      expectedOrders?: string,
    ) => {
      if (!deps.channelPolicy) return { ok: false, message: "standing orders aren't available on this turn" };
      if (conversation.kind === "dm" || !conversation.channelRef)
        return { ok: false, message: "standing orders are per-channel — you can only set one from inside a channel." };
      if (input.botActor) return { ok: false, message: "a Slack bot's turn cannot change this channel's guidance" };
      if (await ctx.confirmedExternalAudience?.())
        return { ok: false, message: "standing orders cannot be changed in externally shared conversations" };
      let parsedBots: Record<string, TriggerBot> | undefined;
      if (bots !== undefined) {
        const [current, seen] = await Promise.all([
          deps.channelPolicy.get(conversation.channelRef),
          channelBots(conversation.channelRef),
        ]);
        const names = new Map(seen.map((b) => [b.id, b.name]));
        const next: Record<string, TriggerBot> = Object.assign(Object.create(null), current?.bots);
        for (const [id, on] of Object.entries(bots)) {
          const name = next[id]?.name || names.get(id);
          if (!on) delete next[id];
          else next[id] = name ? { name } : {};
        }
        const parsed = parseTriggerBots(next);
        if ("error" in parsed) return { ok: false, message: parsed.error };
        parsedBots = parsed.bots;
      }
      let p: ChannelPolicy;
      try {
        p = await deps.channelPolicy.set(conversation.channelRef, orders, {
          setBy: actor.id,
          bots: parsedBots,
          sessionId: session.id,
          ambientEnabled,
          expectedOrders,
        });
      } catch (error) {
        return { ok: false, message: errMessage(error) };
      }
      deps.auditLog.record(tenant, {
        at: Date.now(),
        principalId: actor.id,
        action: "surface.policy.set",
        resource: conversation.channelRef,
        scopeLabel: scopeId,
      });
      return {
        ok: true,
        orders: p.orders,
        ...(p.bots && Object.keys(p.bots).length ? { bots: p.bots } : {}),
        ...(p.ambientEnabled !== undefined ? { ambientEnabled: p.ambientEnabled } : {}),
      };
    },
  };
}
