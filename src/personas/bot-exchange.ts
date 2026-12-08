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
import type { BotAskMeta, BotReplyMeta, SessionMailbox, SessionMessage } from "../sessions/session-mailbox.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { resolveInternalRoomAudience, SESSION_MESSAGE_DEPTH_CAP, storedContext } from "../sessions/session-syscalls.ts";
import { wakeBotSession } from "../sessions/subagent-mail.ts";
import type { Tenant } from "../tenants/context.ts";
import { isSharedScope, scopeId, type Principal, type ScopeId, type Session } from "../types.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { xmlAttrEscape, xmlEscape } from "../util/message-tag.ts";
import { snippet } from "../util/text.ts";
import type { PersonaService } from "./persona-service.ts";
import type { PersonaSummary } from "./persona-store.ts";

const META_TOOL_NAMES = new Set(["bots", "finish_silently", "tool_search", "withdraw_approval"]);

interface BotApprovalSpec {
  reason: string;
  purpose: string;
  summary: string;
  summaryDetail: string;
  untruncatedCommand: true;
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
  pendingNote(): Promise<string>;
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
  const asker = ask.callerActorName?.trim() || ask.callerActorId;
  return `${ask.callerLabel} · asked by ${asker} · ${ask.callerScopeId} (${count} ${count === 1 ? "person" : "people"})`;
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

export function createBotExchange(deps: BotExchangeDeps) {
  return {
    forTurn(binding: BotExchangeBinding): TurnBotExchange {
      const actorId = binding.request.actor.id;
      const actorName = binding.request.actor.displayName?.trim() || actorId;
      const callerTitle = binding.session.title?.trim() || actorName;

      const resolveLiveAudience = () => resolveInternalRoomAudience(deps.roomAudience, binding);

      async function visiblePendingAsks(): Promise<BotAskMeta[]> {
        if (!(await resolveLiveAudience())) return [];
        const rows = await deps.mailbox.unansweredBotAsks(binding.session.id);
        const visible: BotAskMeta[] = [];
        const roles = new Map<string, Awaited<ReturnType<BotExchangeDeps["personas"]["role"]>>>();
        for (const row of rows) {
          const ask = row.botAsk;
          if (!ask) continue;
          let held = roles.get(ask.targetPersonaId);
          if (held === undefined) {
            held = await deps.personas.role(actorId, ask.targetPersonaId, binding.scopeId);
            roles.set(ask.targetPersonaId, held);
          }
          if (ask.crossOwner ? held === "owner" : held !== null) visible.push(ask);
        }
        return visible;
      }

      function verifyAudienceIds(ids: readonly string[], allowedAudienceIds: readonly string[]): string | null {
        if (!ids.length) return "Reply blocked: the asking conversation has no verified audience.";
        for (const id of ids) {
          if (deps.classifyPrincipal(id).type !== "internal")
            return "Reply blocked: an external guest is in the asking conversation.";
          if (!allowedAudienceIds.some((allowed) => samePerson(allowed, id)))
            return "Reply blocked: the asking conversation's audience grew since the question was sent.";
        }
        return null;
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
        const role = await deps.personas.role(actorId, ask.targetPersonaId, binding.scopeId);
        if (!role) return { ok: false, message: "You do not have access to answer for that bot." };
        const stillAskable = await deps.personas.canAsk(
          binding.tenant,
          ask.callerActorId,
          ask.targetPersonaId,
          ask.callerScopeId,
        );
        if (!stillAskable) return { ok: false, message: "Access revoked: the requester can no longer ask this bot." };
        const callerSession = await deps.sessions.get(ask.callerSessionId);
        if (
          !callerSession ||
          callerSession.scopeId !== ask.callerScopeId ||
          storedContext(callerSession)?.surfaceOrigin?.audience === "external"
        )
          return {
            ok: false,
            message: "Reply blocked: the asking conversation is no longer an eligible internal chat.",
          };
        const [participants, targetParticipants, callerUseRole] = await Promise.all([
          deps.sessions.participantsOf(callerSession.id),
          deps.sessions.participantsOf(binding.session.id),
          deps.personas.role(ask.callerActorId, ask.targetPersonaId, ask.callerScopeId),
        ]);
        const liveIds = [...participants];
        let effectivePublicRoom = ask.callerPublicRoom === true;
        if (isSharedScope(callerSession.scopeId)) {
          const [members, controlled] = await Promise.all([
            deps.currentScopeMembers(callerSession.scopeId),
            deps.membershipControlsScope ? deps.membershipControlsScope(callerSession.scopeId) : Promise.resolve(true),
          ]);
          if (!members?.length || members.some((member) => member.type !== "internal"))
            return {
              ok: false,
              message: "Reply blocked: the asking conversation is no longer confirmed internal-only.",
            };
          if (!controlled) effectivePublicRoom = true;
          for (const member of members) liveIds.push(member.id);
        }
        if (!ask.callerPublicRoom && effectivePublicRoom)
          return { ok: false, message: "Reply blocked: the asking channel became public since the question was sent." };
        const audienceErr = verifyAudienceIds(liveIds, ask.callerAudienceIds);
        if (audienceErr) return { ok: false, message: audienceErr };
        const stillShared =
          !ask.crossOwner &&
          !effectivePublicRoom &&
          callerUseRole !== null &&
          hasAllPeople(targetParticipants, liveIds);
        const effectiveCrossOwner = !stillShared;
        if (effectiveCrossOwner && role !== "owner")
          return { ok: false, message: "Only a bot owner can answer a cross-owner bot question." };
        if (effectiveCrossOwner && binding.request.botActor)
          return { ok: false, message: "A cross-owner bot reply must be approved by a person." };
        return { ok: true, askMsg, ask, callerSession, replyText, effectiveCrossOwner, effectivePublicRoom };
      }

      async function resolveTargetPinnedSession(personaId: string, owners: readonly string[]): Promise<Session | null> {
        if (!owners.length) return null;
        const pinnedIds = await deps.sessions.pinnedSessionIds(binding.tenant, scopeId("persona", personaId));
        for (const id of pinnedIds) {
          const session = await deps.sessions.get(id);
          if (!session || session.threadRef.startsWith("swarm:")) continue;
          const participants = await deps.sessions.participantsOf(session.id);
          if (owners.some((ownerId) => participants.some((participant) => samePerson(participant, ownerId))))
            return session;
        }
        return null;
      }

      return {
        async list() {
          const [bots, asks] = await Promise.all([
            deps.personas.askableFor(binding.tenant, actorId, binding.scopeId),
            visiblePendingAsks(),
          ]);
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

        async pendingNote() {
          const asks = await visiblePendingAsks();
          if (!asks.length) return "";
          const ids = asks.map((ask) => ask.askId).join(", ");
          return `Pending bot question(s) in this chat (${asks.length}: ${ids}). Call bots list to read and bots reply or bots decline to handle them.`;
        },

        async ask(bot, rawQuestion) {
          const targetQuery = bot.trim();
          const question = rawQuestion.trim();
          if (!targetQuery || !question) return { ok: false, message: "ask requires both bot and question." };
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
          const targetSession = await resolveTargetPinnedSession(target.id, owners);
          if (!targetSession)
            return {
              ok: false,
              message: `${target.name} doesn't have a pinned chat yet. Ask one of its owners to open and pin a chat on its bot page first.`,
            };
          if (targetSession.id === binding.session.id)
            return { ok: false, message: "You are already in this bot's pinned chat." };
          const [callerUseRole, targetParticipants] = await Promise.all([
            deps.personas.role(actorId, target.id, binding.scopeId),
            deps.sessions.participantsOf(targetSession.id),
          ]);
          const callerAudienceIds = [...new Set(audience.members.map((member) => foldPrincipalId(member.id)))].sort();
          const sharedAccess =
            callerUseRole !== null &&
            !audience.publicRoom &&
            !binding.request.readOnly &&
            !binding.request.memoryNotebookOnly &&
            hasAllPeople(
              targetParticipants,
              audience.members.map((member) => member.id),
            ) &&
            Boolean(storedContext(targetSession));
          const askId = `ask-${randomBytes(8).toString("hex")}`;
          const botAsk: BotAskMeta = {
            askId,
            callerSessionId: binding.session.id,
            callerScopeId: binding.scopeId,
            callerLabel: callerTitle,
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
            ).catch((error: unknown) => ({ failed: errMessage(error) }));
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
          await deps.mailbox.send({
            id: askId,
            recipientId: targetSession.id,
            senderId: binding.session.id,
            actor: binding.request.actor,
            ...(binding.request.botActor ? { botActor: true } : {}),
            text: askText,
            createdAt: Date.now(),
            peerDepth: messageDepth,
            botAsk,
          });
          let notified = 0;
          if (deps.deliveries && owners.length) {
            const note = `${actorName} asked ${target.name} (from ${callerTitle}): "${snippet(question, 180)}"\nOpen ${target.name}'s pinned chat in QM to draft and approve a reply (askId: ${askId}).`;
            const results = await Promise.all(
              owners.map((ownerId) =>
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
          if (deps.deliveries && owners.length && notified === 0)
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
            untruncatedCommand: true,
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
              (prepared) => {
                if (prepared.surfaceOrigin?.audience === "external")
                  return "Reply blocked: the asking conversation became external.";
                const preparedIds = [
                  ...prepared.conversation.audience.map((person) => person.id),
                  ...(prepared.conversation.publishMembers ?? []).map((person) => person.id),
                ];
                return verifyAudienceIds(preparedIds, checked.ask.callerAudienceIds);
              },
            ).catch((error: unknown) => ({ failed: errMessage(error) }));
            if (typeof outcome === "object")
              return { ok: false, message: `Could not deliver reply to ${checked.ask.callerLabel}: ${outcome.failed}` };
            await deps.mailbox.markBotAskAnswered(binding.session.id, checked.ask.askId);
            return {
              ok: true,
              askId: checked.ask.askId,
              message: `Delivered reply to ${checked.ask.callerLabel} (askId: ${checked.ask.askId}).`,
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
            const role = await deps.personas.role(actorId, ask.targetPersonaId, binding.scopeId);
            if (ask.crossOwner ? role !== "owner" : !role)
              return {
                ok: false,
                message: ask.crossOwner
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
