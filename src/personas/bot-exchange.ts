import { randomBytes } from "node:crypto";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { foldPrincipalId, hasAllPeople, samePerson } from "../directory/person.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { principalDestination } from "../reach/reach.ts";
import type { RunStore } from "../runs/run-store.ts";
import { redactCommandSecrets } from "../sandbox/exec-process-session.ts";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { isUserItem, type Item } from "../sessions/items.ts";
import {
  botReplyAudienceError,
  CROSS_OWNER_BOT_ASK_TTL_MS,
  isExpiredBotAsk,
  verifyBotAudienceIds,
  type BotAskMeta,
  type BotReplyMeta,
  type SessionMailbox,
  type SessionMessage,
} from "../sessions/session-mailbox.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { resolveInternalRoomAudience, SESSION_MESSAGE_DEPTH_CAP, storedContext } from "../sessions/session-syscalls.ts";
import { wakeBotSession } from "../sessions/subagent-mail.ts";
import type { Tenant } from "../tenants/context.ts";
import { isSharedScope, scopeId, type Principal, type ScopeId, type Session } from "../types.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import { errMessage, reportFailure, swallowAs } from "../util/errors.ts";
import { xmlAttrEscape, xmlEscape } from "../util/message-tag.ts";
import { flatText, snippet } from "../util/text.ts";
import type { PersonaService } from "./persona-service.ts";
import type { PersonaRole } from "./persona-schema.ts";
import type { PersonaSummary } from "./persona-store.ts";

const META_TOOL_NAMES = new Set(["bots", "finish_silently", "tool_search", "withdraw_approval"]);

interface BotApprovalSpec {
  reason: string;
  purpose: string;
  summary: string;
  summaryDetail: string;
}

interface PendingBotAskView {
  askId: string;
  from: string;
  audience: string;
  question: string;
  crossOwner: boolean;
}

export type BotExchangeResult = { ok: true; message: string; askId?: string } | { ok: false; message: string };

export interface TurnBotExchange {
  list(): Promise<{ bots: PersonaSummary[]; pendingAsks: PendingBotAskView[] }>;
  turnState(): Promise<{ attach: boolean; pendingNote: string }>;
  ask(bot: string, question: string): Promise<BotExchangeResult>;
  prepareReply(askId: string, text: string): Promise<BotApprovalSpec | null>;
  reply(askId: string, text: string, opts: { approved: boolean }): Promise<BotExchangeResult>;
  decline(askId: string): Promise<BotExchangeResult>;
}

export interface BotExchangeBinding {
  tenant: Tenant;
  session: Session;
  scopeId: ScopeId;
  capability: CapabilityClaims;
  request: Pick<
    OrchestratorInput,
    | "actor"
    | "botActor"
    | "runId"
    | "conversation"
    | "surfaceOrigin"
    | "sessionMessageDepth"
    | "readOnly"
    | "memoryNotebookOnly"
  >;
}

export interface BotExchangeDeps {
  mailbox: SessionMailbox;
  sessions: Pick<SessionStore, "get" | "participantsOf" | "getItems" | "pinnedSessionIds">;
  runs: Pick<RunStore, "enqueue" | "inFlightForThread" | "getByDedupKey" | "withdraw"> & Partial<Pick<RunStore, "get">>;
  personas: Pick<PersonaService, "askableFor" | "canAsk" | "role" | "activeOwners">;
  deliveries?: Pick<DeliveryStore, "enqueue">;
  advisoryLock: AdvisoryLock;
  maxAttempts: number;
  prepareRequest?: (request: OrchestratorInput) => Promise<OrchestratorInput>;
  roomAudience: (
    capability: CapabilityClaims,
  ) => Promise<{ internalRoom: boolean; members: Principal[]; publicRoom?: boolean }>;
  currentScopeMembers: (scope: ScopeId) => Promise<Principal[] | undefined>;
  membershipControlsScope?: (scope: ScopeId) => Promise<boolean>;
  classifyPrincipal: (id: string) => { type?: string };
}

function audienceLabel(
  ask: Pick<BotAskMeta, "callerLabel" | "callerActorId" | "callerActorName" | "callerScopeId" | "callerAudienceIds">,
): string {
  const count = ask.callerAudienceIds.length;
  const asker = flatText(ask.callerActorName?.trim() || ask.callerActorId);
  return `${flatText(ask.callerLabel)} · asked by ${asker} · ${ask.callerScopeId} (${count} ${count === 1 ? "person" : "people"})`;
}

function renderBotAsk(ask: BotAskMeta): string {
  return [
    `<bot_ask askId="${xmlAttrEscape(ask.askId)}" from="${xmlAttrEscape(ask.callerLabel)}" audience="${xmlAttrEscape(audienceLabel(ask))}" crossOwner="${ask.crossOwner ? "true" : "false"}">`,
    `  <question>${xmlEscape(ask.question)}</question>`,
    "  <instructions>Look up only what is needed with your tools and answer with bots reply using this askId, or use bots decline to dismiss it.</instructions>",
    "</bot_ask>",
  ].join("\n");
}

function renderBotReply(reply: BotReplyMeta, text: string): string {
  const by = reply.approvedBy ? ` approvedBy="${xmlAttrEscape(reply.approvedBy)}"` : "";
  return [
    `<bot_reply askId="${xmlAttrEscape(reply.askId)}" from="${xmlAttrEscape(reply.fromPersonaName)}"${by}>`,
    `  <answer>${xmlEscape(text)}</answer>`,
    "</bot_reply>",
  ].join("\n");
}

function sourceItemDetail(body: Record<string, unknown>): string {
  if (typeof body.path === "string") return body.path;
  if (typeof body.name === "string") return body.name;
  if (typeof body.query === "string") return body.query;
  if (typeof body.q === "string") return body.q;
  if (typeof body.tool === "string") return body.tool;
  return "";
}

function sourceItemHead(tool: string, mcpServer: string, action: string): string {
  if (mcpServer) return `${mcpServer}/${tool}`;
  return action ? `${tool} ${action}` : tool;
}

function summarizeSourceItem(item: Item): string | null {
  if (item.kind !== "ToolCall" || !item.tool || item.body.blocked) return null;
  const tool = item.tool;
  const mcpServer = typeof item.body.mcpServer === "string" ? item.body.mcpServer : "";
  if (!mcpServer && META_TOOL_NAMES.has(tool)) return null;
  const action = typeof item.body.action === "string" ? item.body.action : "";
  const detail = sourceItemDetail(item.body);
  const head = sourceItemHead(tool, mcpServer, action);
  return detail ? `${head} (${detail})` : head;
}

function sourcesReadInTurn(items: readonly Item[]): string[] {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (isUserItem(items[i]!)) {
      start = i + 1;
      break;
    }
  }
  const seen = new Set<string>();
  for (let i = start; i < items.length; i++) {
    const label = summarizeSourceItem(items[i]!);
    if (label) seen.add(label);
  }
  return [...seen];
}

function hasSecretMismatch(text: string): boolean {
  return redactCommandSecrets(redactSecrets(text)) !== text;
}

function ownersInSession(owners: readonly string[], people: readonly string[]): string[] {
  return owners.filter((ownerId) => people.some((person) => samePerson(person, ownerId)));
}

export function createBotExchange(deps: BotExchangeDeps) {
  async function resolveSessionAudience(session: Session): Promise<{ people: string[]; publicRoom: boolean } | null> {
    if (storedContext(session)?.surfaceOrigin?.audience === "external") return null;
    const participants = await deps.sessions.participantsOf(session.id);
    const people = [...participants];
    let publicRoom = false;
    if (isSharedScope(session.scopeId)) {
      const [members, controlled] = await Promise.all([
        deps.currentScopeMembers(session.scopeId),
        deps.membershipControlsScope ? deps.membershipControlsScope(session.scopeId) : Promise.resolve(true),
      ]);
      if (!members?.length || members.some((member) => member.type !== "internal")) return null;
      if (!controlled) publicRoom = true;
      for (const member of members) people.push(member.id);
    }
    if (!people.length || people.some((id) => deps.classifyPrincipal(id).type !== "internal")) return null;
    return { people, publicRoom };
  }

  async function verifyReplyDelivery(
    parent: Session,
    reply: BotReplyMeta,
    prepared: OrchestratorInput,
  ): Promise<string | null> {
    if (prepared.surfaceOrigin?.audience === "external")
      return "Reply blocked: the asking conversation became external.";
    const live = await resolveSessionAudience(parent);
    if (!live) return "Reply blocked: the asking conversation is no longer confirmed internal-only.";
    const allIds = [
      ...live.people,
      ...prepared.conversation.audience.map((person) => person.id),
      ...(prepared.conversation.publishMembers ?? []).map((person) => person.id),
    ];
    return botReplyAudienceError(reply, allIds, live.publicRoom, deps.classifyPrincipal);
  }

  async function canAudienceViewBotAsk(
    actorId: string,
    ask: Pick<BotAskMeta, "targetPersonaId" | "crossOwner" | "callerAudienceIds">,
    contextScope: ScopeId,
    audienceMemberIds: readonly string[],
    publicRoom: boolean,
    roleCache?: Map<string, Promise<PersonaRole | null>>,
  ): Promise<boolean> {
    if (publicRoom || !audienceMemberIds.length) return false;
    const cache = roleCache ?? new Map<string, Promise<PersonaRole | null>>();
    const roleOf = (id: string) => {
      const key = `${ask.targetPersonaId}\0${foldPrincipalId(id)}`;
      let pending = cache.get(key);
      if (!pending) {
        pending = deps.personas.role(id, ask.targetPersonaId, contextScope);
        cache.set(key, pending);
      }
      return pending;
    };
    const actorRole = await roleOf(actorId);
    if (ask.crossOwner) {
      if (actorRole !== "owner") return false;
      const others = audienceMemberIds.filter((id) => !samePerson(id, actorId));
      const roles = await Promise.all(others.map(roleOf));
      return roles.every((role) => role === "owner");
    }
    if (!actorRole) return false;
    const nonCallers = audienceMemberIds.filter(
      (id) => !ask.callerAudienceIds.some((callerId) => samePerson(callerId, id)),
    );
    const roles = await Promise.all(nonCallers.map(roleOf));
    return roles.every((role) => role === "owner");
  }

  async function handleFailedReplyDelivery(
    tenant: Tenant,
    parent: Session,
    message: SessionMessage,
    reason: string,
    reopen: boolean,
  ): Promise<void> {
    const reply = message.botReply;
    if (!reply) return;
    await deps.advisoryLock.withLock(`bot-ask:${reply.askId}`, async () => {
      const askMsg = await deps.mailbox.get(reply.askId);
      const ask = askMsg?.botAsk;
      if (!askMsg || askMsg.recipientId !== message.senderId || !ask) return;
      let didReopen = false;
      if (reopen) {
        await deps.mailbox.delete(parent.id, message.id);
        didReopen = await deps.mailbox.reopenBotAsk(message.senderId, reply.askId);
      }
      if (!deps.deliveries) return;
      const targetSession = await deps.sessions.get(message.senderId);
      if (!targetSession) return;
      const [owners, targetAudience] = await Promise.all([
        deps.personas.activeOwners(tenant, reply.fromPersonaId),
        resolveSessionAudience(targetSession).catch(swallowAs("bot-exchange: resolve target audience", null)),
      ]);
      const people =
        targetAudience?.people ??
        (await deps.sessions
          .participantsOf(targetSession.id)
          .catch(swallowAs("bot-exchange: target participants", [])));
      const notifyOwners = ownersInSession(owners, people);
      if (!notifyOwners.length) return;
      const note = didReopen
        ? `Could not deliver ${reply.fromPersonaName}'s reply to ${ask.callerLabel} (askId: ${ask.askId}): ${reason} The question has been reopened in ${reply.fromPersonaName}'s pinned chat.`
        : `Could not deliver ${reply.fromPersonaName}'s reply to ${ask.callerLabel} (askId: ${ask.askId}): ${reason}`;
      await Promise.all(
        notifyOwners.map((ownerId) =>
          deps
            .deliveries!.enqueue({
              idempotencyKey: `bot-reply-failed:${message.id}:${ownerId}`,
              destination: principalDestination(ownerId, ask.callerActorId),
              text: note,
            })
            .catch(swallowAs("bot-exchange: notify failed reply", undefined)),
        ),
      );
    });
  }

  return {
    verifyReplyDelivery,
    handleFailedReplyDelivery,
    canAudienceViewBotAsk,
    forTurn(binding: BotExchangeBinding): TurnBotExchange {
      const actorId = binding.request.actor.id;
      const actorName = flatText(binding.request.actor.displayName?.trim() || actorId);
      const callerTitle = flatText(binding.session.title?.trim() || actorName);

      const resolveLiveAudience = () => resolveInternalRoomAudience(deps.roomAudience, binding);

      async function filterVisibleAsks(
        rows: readonly Omit<SessionMessage, "text">[],
        liveAudience: NonNullable<Awaited<ReturnType<typeof resolveLiveAudience>>>,
      ): Promise<BotAskMeta[]> {
        if (!rows.length) return [];
        const memberIds = liveAudience.members.map((member) => member.id);
        const roleCache = new Map<string, Promise<PersonaRole | null>>();
        const checks = await Promise.all(
          rows.map(async (row) => {
            const ask = row.botAsk;
            if (!ask) return null;
            const ok = await canAudienceViewBotAsk(
              actorId,
              ask,
              binding.scopeId,
              memberIds,
              Boolean(liveAudience.publicRoom),
              roleCache,
            );
            return ok ? ask : null;
          }),
        );
        return checks.filter((ask): ask is BotAskMeta => ask !== null);
      }

      async function validateReply(
        askId: string,
        rawText: string,
      ): Promise<
        | {
            ok: true;
            askMsg: SessionMessage;
            ask: BotAskMeta;
            callerSession: Session;
            replyText: string;
            effectiveCrossOwner: boolean;
            effectivePublicRoom: boolean;
          }
        | { ok: false; message: string }
      > {
        const cleanId = askId.trim();
        const replyText = rawText.trim();
        if (!cleanId) return { ok: false, message: "reply requires askId." };
        if (!replyText) return { ok: false, message: "reply requires non-empty text." };
        if (hasSecretMismatch(replyText))
          return {
            ok: false,
            message:
              "Reply blocked: it contains secret-shaped text that would be redacted on the approval card. Remove credentials, keys, or tokens and try again.",
          };
        const askMsg = await deps.mailbox.get(cleanId);
        const ask = askMsg?.botAsk;
        if (!askMsg || askMsg.recipientId !== binding.session.id || !ask)
          return { ok: false, message: `No bot question matches askId "${cleanId}" in this chat.` };
        if (ask.answeredAt) return { ok: false, message: "That bot question was already answered." };
        if (isExpiredBotAsk(askMsg)) return { ok: false, message: "That bot question expired after 7 days." };
        const role = await deps.personas.role(actorId, ask.targetPersonaId, binding.scopeId);
        if (!role) return { ok: false, message: "You do not have access to answer for that bot." };
        const stillAskable = await deps.personas.canAsk(
          binding.tenant,
          ask.callerActorId,
          ask.targetPersonaId,
          ask.callerScopeId,
        );
        if (!stillAskable) return { ok: false, message: "Access revoked: the requester can no longer ask this bot." };
        const [access, liveTarget] = await Promise.all([
          evaluateAskAccess(ask, binding.session),
          resolveLiveAudience(),
        ]);
        if (!access.ok) return { ok: false, message: access.message };
        const { callerSession, effectiveCrossOwner, effectivePublicRoom } = access;
        if (effectiveCrossOwner && role !== "owner")
          return { ok: false, message: "Only a bot owner can answer a cross-owner bot question." };
        if (effectiveCrossOwner && binding.request.botActor)
          return { ok: false, message: "A cross-owner bot reply must be approved by a person." };
        if (
          !liveTarget ||
          !(await canAudienceViewBotAsk(
            actorId,
            { ...ask, crossOwner: effectiveCrossOwner },
            binding.scopeId,
            liveTarget.members.map((member) => member.id),
            Boolean(liveTarget.publicRoom),
          ))
        )
          return {
            ok: false,
            message: "Reply blocked: this chat includes people who cannot view this bot question.",
          };
        return { ok: true, askMsg, ask, callerSession, replyText, effectiveCrossOwner, effectivePublicRoom };
      }

      async function evaluateAskAccess(
        ask: BotAskMeta,
        targetSession: Session,
      ): Promise<
        | { ok: false; message: string; effectiveCrossOwner: true }
        | {
            ok: true;
            callerSession: Session;
            effectiveCrossOwner: boolean;
            effectivePublicRoom: boolean;
          }
      > {
        const callerSession = await deps.sessions.get(ask.callerSessionId);
        if (
          !callerSession ||
          callerSession.scopeId !== ask.callerScopeId ||
          storedContext(callerSession)?.surfaceOrigin?.audience === "external"
        )
          return {
            ok: false,
            message: "Reply blocked: the asking conversation is no longer an eligible internal chat.",
            effectiveCrossOwner: true,
          };
        const [callerAudience, targetAudience, callerUseRole] = await Promise.all([
          resolveSessionAudience(callerSession),
          resolveSessionAudience(targetSession),
          deps.personas.role(ask.callerActorId, ask.targetPersonaId, ask.callerScopeId),
        ]);
        if (!callerAudience)
          return {
            ok: false,
            message: "Reply blocked: the asking conversation is no longer confirmed internal-only.",
            effectiveCrossOwner: true,
          };
        const effectivePublicRoom = ask.callerPublicRoom === true || callerAudience.publicRoom;
        if (!ask.callerPublicRoom && effectivePublicRoom)
          return {
            ok: false,
            message: "Reply blocked: the asking channel became public since the question was sent.",
            effectiveCrossOwner: true,
          };
        const audienceErr = verifyBotAudienceIds(callerAudience.people, ask.callerAudienceIds, deps.classifyPrincipal);
        if (audienceErr) return { ok: false, message: audienceErr, effectiveCrossOwner: true };
        const stillShared =
          !ask.crossOwner &&
          !effectivePublicRoom &&
          callerUseRole !== null &&
          targetAudience !== null &&
          !targetAudience.publicRoom &&
          hasAllPeople(targetAudience.people, callerAudience.people);
        return { ok: true, callerSession, effectiveCrossOwner: !stillShared, effectivePublicRoom };
      }

      async function resolveTargetPinnedSession(
        personaId: string,
        owners: readonly string[],
        callerAudienceIds: readonly string[],
        canTryShared: boolean,
      ): Promise<{ session: Session; sharedEligible: boolean; targetPeople: string[] } | null> {
        if (!owners.length) return null;
        const pinnedIds = await deps.sessions.pinnedSessionIds(binding.tenant, scopeId("persona", personaId));
        if (!pinnedIds.length) return null;
        const sessions = await Promise.all(pinnedIds.map((id) => deps.sessions.get(id)));
        const candidates = sessions.filter((s): s is Session => Boolean(s && !s.threadRef.startsWith("swarm:")));
        const audiences = await Promise.all(candidates.map((session) => resolveSessionAudience(session)));
        for (let i = 0; i < candidates.length; i++) {
          const session = candidates[i]!;
          const target = audiences[i];
          if (!target || target.publicRoom) continue;
          if (!owners.some((ownerId) => target.people.some((person) => samePerson(person, ownerId)))) continue;
          const allOwners = hasAllPeople(owners, target.people);
          const sharedEligible =
            canTryShared &&
            hasAllPeople(target.people, callerAudienceIds) &&
            hasAllPeople([...owners, ...callerAudienceIds], target.people) &&
            Boolean(storedContext(session));
          if (allOwners || sharedEligible) return { session, sharedEligible, targetPeople: target.people };
        }
        return null;
      }

      return {
        async list() {
          const [bots, rawAsks] = await Promise.all([
            deps.personas.askableFor(binding.tenant, actorId, binding.scopeId),
            deps.mailbox.unansweredBotAsks(binding.session.id),
          ]);
          const liveAudience = await resolveLiveAudience();
          if (!liveAudience) return { bots: [], pendingAsks: [] };
          const asks = await filterVisibleAsks(rawAsks, liveAudience);
          return {
            bots,
            pendingAsks: asks.map((ask) => ({
              askId: ask.askId,
              from: ask.callerLabel,
              audience: audienceLabel(ask),
              question: ask.question,
              crossOwner: ask.crossOwner,
            })),
          };
        },

        async turnState() {
          const [bots, rawAsks] = await Promise.all([
            deps.personas.askableFor(binding.tenant, actorId, binding.scopeId),
            deps.mailbox.unansweredBotAsks(binding.session.id),
          ]);
          if (!bots.length && !rawAsks.length) return { attach: false, pendingNote: "" };
          const liveAudience = await resolveLiveAudience();
          if (!liveAudience) return { attach: false, pendingNote: "" };
          const asks = await filterVisibleAsks(rawAsks, liveAudience);
          const pendingNote = asks.length
            ? `Pending bot question(s) in this chat (${asks.length}). Call bots list to read and bots reply or bots decline to handle them.`
            : "";
          return { attach: bots.length > 0 || asks.length > 0, pendingNote };
        },

        async ask(bot, rawQuestion) {
          const targetQuery = bot.trim();
          const question = rawQuestion.trim();
          if (!targetQuery || !question) return { ok: false, message: "ask requires both bot and question." };
          if (hasSecretMismatch(question))
            return {
              ok: false,
              message:
                "Question blocked: it contains secret-shaped text. Remove credentials, keys, or tokens before asking another bot.",
            };
          const audience = await resolveLiveAudience();
          if (!audience) return { ok: false, message: "Only internal conversations can ask other bots." };
          const messageDepth = (binding.request.sessionMessageDepth ?? 0) + 1;
          if (messageDepth > SESSION_MESSAGE_DEPTH_CAP)
            return {
              ok: false,
              message: `${SESSION_MESSAGE_DEPTH_CAP} bot or conversation hops already ran in a row, so this ask stops the chain.`,
            };
          const askable = await deps.personas.askableFor(binding.tenant, actorId, binding.scopeId);
          const lower = targetQuery.toLowerCase();
          const byId = askable.find((entry) => entry.id === targetQuery);
          const byName = byId ? [] : askable.filter((entry) => entry.name.toLowerCase() === lower);
          if (!byId && byName.length > 1)
            return {
              ok: false,
              message: `Multiple askable bots are named "${targetQuery}". Call bots ask with one of their IDs from bots list: ${byName.map((entry) => entry.id).join(", ")}.`,
            };
          const target = byId ?? byName[0];
          if (!target)
            return {
              ok: false,
              message: `No askable bot matched "${targetQuery}". Call bots list to see bots you can ask.`,
            };
          const owners = await deps.personas.activeOwners(binding.tenant, target.id);
          if (!owners.length)
            return { ok: false, message: `${target.name} has no active owners to receive or approve questions.` };
          const callerAudienceIds = [...new Set(audience.members.map((member) => foldPrincipalId(member.id)))].sort();
          const callerUseRole = await deps.personas.role(actorId, target.id, binding.scopeId);
          const canTryShared =
            callerUseRole !== null &&
            !audience.publicRoom &&
            !binding.request.botActor &&
            !binding.request.readOnly &&
            !binding.request.memoryNotebookOnly;
          const resolvedTarget = await resolveTargetPinnedSession(target.id, owners, callerAudienceIds, canTryShared);
          if (!resolvedTarget)
            return {
              ok: false,
              message: `${target.name} doesn't have an owner-only pinned chat yet (shared channels with other members aren't eligible). Ask one of its owners to start a private chat with ${target.name} and pin it on its bot page.`,
            };
          const { session: targetSession, sharedEligible: sharedAccess, targetPeople } = resolvedTarget;
          if (targetSession.id === binding.session.id)
            return { ok: false, message: "You are already in this bot's pinned chat." };
          const askCallerLabel =
            !sharedAccess && (audience.inOwnPrivate || !isSharedScope(binding.scopeId)) ? "private chat" : callerTitle;
          const askId = `ask-${randomBytes(8).toString("hex")}`;
          const botAsk: BotAskMeta = {
            askId,
            callerSessionId: binding.session.id,
            callerScopeId: binding.scopeId,
            callerLabel: askCallerLabel,
            callerActorId: actorId,
            callerActorName: actorName,
            callerAudienceIds,
            ...(!audience.inOwnPrivate ? { callerSharedChat: true } : {}),
            ...(audience.publicRoom ? { callerPublicRoom: true } : {}),
            targetPersonaId: target.id,
            targetPersonaName: target.name,
            crossOwner: !sharedAccess,
            question,
          };
          const askText = renderBotAsk(botAsk);
          if (sharedAccess) {
            const outcome = await wakeBotSession(
              deps,
              binding.session,
              targetSession,
              {
                actor: binding.request.actor,
                ...(binding.request.botActor ? { botActor: true } : {}),
                runId: binding.request.runId,
                peerDepth: messageDepth,
                personaId: target.id,
              },
              { id: askId, text: askText, botAsk },
            ).catch((error: unknown) => {
              reportFailure("bot-exchange: wake target session", error);
              return { failed: errMessage(error) };
            });
            if (typeof outcome === "object")
              return { ok: false, message: `Could not reach ${target.name}: ${outcome.failed}` };
            return {
              ok: true,
              askId,
              message:
                outcome === "busy"
                  ? `Queued question for ${target.name} (askId: ${askId}). Its pinned chat is busy and will answer when its current turn ends.`
                  : `Asked ${target.name} (askId: ${askId}). Woke its pinned chat directly; its reply will arrive here automatically.`,
            };
          }
          const createdAt = Date.now();
          await deps.mailbox.send({
            id: askId,
            recipientId: targetSession.id,
            senderId: binding.session.id,
            actor: binding.request.actor,
            ...(binding.request.botActor ? { botActor: true } : {}),
            text: askText,
            createdAt,
            expiresAt: createdAt + CROSS_OWNER_BOT_ASK_TTL_MS,
            peerDepth: messageDepth,
            botAsk,
          });
          const notifyOwners = ownersInSession(owners, targetPeople);
          let notified = 0;
          if (deps.deliveries && notifyOwners.length) {
            const note = `${actorName} asked ${target.name} (from ${askCallerLabel}): "${snippet(question, 180)}"\nOpen ${target.name}'s pinned chat in QM to draft and approve a reply (askId: ${askId}).`;
            const results = await Promise.all(
              notifyOwners.map((ownerId) =>
                deps
                  .deliveries!.enqueue({
                    idempotencyKey: `bot-ask-notify:${askId}:${ownerId}`,
                    destination: principalDestination(ownerId, actorId),
                    text: note,
                  })
                  .then(() => true, swallowAs("bot-exchange: notify owner", false)),
              ),
            );
            notified = results.filter(Boolean).length;
          }
          if (deps.deliveries && notifyOwners.length && notified === 0)
            return {
              ok: true,
              askId,
              message: `Saved your question in ${target.name}'s pinned chat (askId: ${askId}), but notifying its owner failed. Ask an owner to open ${target.name}'s pinned chat to answer.`,
            };
          return {
            ok: true,
            askId,
            message: `Sent your question to ${target.name}'s pinned chat (askId: ${askId}) and notified its owner. Because this crosses owners, its owner will draft and approve the reply before it arrives here.`,
          };
        },

        async prepareReply(askId, rawText) {
          const checked = await validateReply(askId, rawText);
          if (!checked.ok || !checked.effectiveCrossOwner) return null;
          const items = await deps.sessions.getItems(
            binding.session.id,
            binding.request.runId ? { turnId: binding.request.runId } : undefined,
          );
          const sources = sourcesReadInTurn(items);
          const toBase = audienceLabel(checked.ask);
          const qualifiers: string[] = [];
          if (checked.effectivePublicRoom) qualifiers.push("Public channel — anyone in the org can read.");
          else if (checked.ask.callerSharedChat) qualifiers.push("Shared-chat members can invite others later.");
          const toLine = qualifiers.length ? `${toBase} · ${qualifiers.join(" ")}` : toBase;
          const sourcesLine = sources.length
            ? sources.join(", ")
            : "None in this turn (answered from chat history or instructions)";
          const verifiedAsker = checked.ask.callerActorName?.trim() || checked.ask.callerActorId;
          return {
            reason: "Cross-owner bot reply requires owner approval before delivery",
            purpose: `Send ${checked.ask.targetPersonaName}'s reply to ${verifiedAsker} (${checked.ask.callerScopeId})`,
            summary: "bots reply",
            summaryDetail: `To: ${toLine}\nSources read: ${sourcesLine}`,
          };
        },

        async reply(askId, rawText, opts) {
          const cleanId = askId.trim();
          if (!cleanId) return { ok: false, message: "reply requires askId." };
          return deps.advisoryLock.withLock(`bot-ask:${cleanId}`, async (): Promise<BotExchangeResult> => {
            const checked = await validateReply(cleanId, rawText);
            if (!checked.ok) return checked;
            if (checked.effectiveCrossOwner && !opts.approved)
              return { ok: false, message: "Cross-owner bot replies require explicit human approval." };
            const replyId = `reply-${checked.ask.askId}`;
            if (await deps.mailbox.get(replyId)) {
              await deps.mailbox.markBotAskAnswered(binding.session.id, checked.ask.askId);
              return { ok: false, message: "A reply for that bot question was already queued for delivery." };
            }
            const approver = checked.effectiveCrossOwner ? actorName : undefined;
            const botReply: BotReplyMeta = {
              askId: checked.ask.askId,
              fromPersonaId: checked.ask.targetPersonaId,
              fromPersonaName: checked.ask.targetPersonaName,
              ...(approver ? { approvedBy: approver } : {}),
              approvedAudienceIds: checked.ask.callerAudienceIds,
              ...(checked.effectivePublicRoom ? { approvedPublicRoom: true } : {}),
            };
            const replyXml = renderBotReply(botReply, checked.replyText);
            const nextDepth = Math.min(SESSION_MESSAGE_DEPTH_CAP, (checked.askMsg.peerDepth ?? 0) + 1);
            const outcome = await wakeBotSession(
              deps,
              binding.session,
              checked.callerSession,
              {
                actor: checked.askMsg.actor,
                ...(checked.askMsg.botActor || binding.request.botActor ? { botActor: true } : {}),
                runId: binding.request.runId,
                peerDepth: nextDepth,
              },
              { id: replyId, text: replyXml, botReply },
              (prepared) => verifyReplyDelivery(checked.callerSession, botReply, prepared),
            ).catch((error: unknown) => {
              reportFailure("bot-exchange: wake caller session", error);
              return { failed: errMessage(error) };
            });
            if (typeof outcome === "object")
              return { ok: false, message: `Could not deliver reply to ${checked.ask.callerLabel}: ${outcome.failed}` };
            await deps.mailbox.markBotAskAnswered(binding.session.id, checked.ask.askId);
            return {
              ok: true,
              askId: checked.ask.askId,
              message:
                outcome === "busy"
                  ? `Queued reply for ${checked.ask.callerLabel} (askId: ${checked.ask.askId}). Its chat is busy and will deliver once the current turn finishes if its audience is unchanged.`
                  : `Delivered reply to ${checked.ask.callerLabel} (askId: ${checked.ask.askId}).`,
            };
          });
        },

        async decline(askId) {
          const cleanId = askId.trim();
          if (!cleanId) return { ok: false, message: "decline requires askId." };
          return deps.advisoryLock.withLock(`bot-ask:${cleanId}`, async (): Promise<BotExchangeResult> => {
            const askMsg = await deps.mailbox.get(cleanId);
            const ask = askMsg?.botAsk;
            if (!askMsg || askMsg.recipientId !== binding.session.id || !ask)
              return { ok: false, message: `No bot question matches askId "${cleanId}" in this chat.` };
            if (ask.answeredAt) return { ok: false, message: "That bot question was already closed." };
            const effectiveCrossOwner =
              ask.crossOwner || (await evaluateAskAccess(ask, binding.session)).effectiveCrossOwner;
            const role = await deps.personas.role(actorId, ask.targetPersonaId, binding.scopeId);
            if (effectiveCrossOwner ? role !== "owner" : !role)
              return {
                ok: false,
                message: effectiveCrossOwner
                  ? "Only a bot owner can decline a cross-owner bot question."
                  : "You do not have access to decline questions for that bot.",
              };
            await deps.mailbox.markBotAskAnswered(binding.session.id, ask.askId);
            return { ok: true, askId: ask.askId, message: `Declined bot question ${ask.askId}.` };
          });
        },
      };
    },
  };
}
