import { createHash, randomBytes } from "node:crypto";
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
import { SESSION_MESSAGE_DEPTH_CAP, storedContext } from "../sessions/session-syscalls.ts";
import { wakeBotSession } from "../sessions/subagent-mail.ts";
import type { Tenant } from "../tenants/context.ts";
import { isSharedScope, scopeId, type Principal, type ScopeId, type Session } from "../types.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { xmlAttrEscape, xmlEscape } from "../util/message-tag.ts";
import { snippet } from "../util/text.ts";
import type { PersonaService } from "./persona-service.ts";
import type { PersonaSummary } from "./persona-store.ts";

const MAX_BOT_MESSAGE_CHARS = 16_000;
const SOURCE_TOOL_NAMES = new Set(["files", "memory", "history", "skills", "sessions", "subagents", "execute", "code"]);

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
  sessions: Pick<SessionStore, "get" | "participantsOf" | "getItems" | "latestPinnedSessionId">;
  runs: Pick<RunStore, "enqueue" | "inFlightForThread" | "getByDedupKey" | "withdraw"> & Partial<Pick<RunStore, "get">>;
  personas: Pick<PersonaService, "askableFor" | "canAsk" | "role" | "activeOwners">;
  deliveries?: Pick<DeliveryStore, "enqueue">;
  advisoryLock: AdvisoryLock;
  maxAttempts: number;
  prepareRequest?: (request: OrchestratorInput) => Promise<OrchestratorInput>;
  roomAudience: (capability: CapabilityClaims) => Promise<{ internalRoom: boolean; members: Principal[] }>;
  currentScopeMembers: (scope: ScopeId) => Promise<Principal[] | undefined>;
  classifyPrincipal: (id: string) => { type?: string };
}

function audienceLabel(ask: Pick<BotAskMeta, "callerLabel" | "callerAudienceIds">): string {
  const count = ask.callerAudienceIds.length;
  return `${ask.callerLabel} (${count} ${count === 1 ? "person" : "people"})`;
}

function renderBotAsk(ask: BotAskMeta): string {
  return [
    `<bot_ask askId="${xmlAttrEscape(ask.askId)}" from="${xmlAttrEscape(ask.callerLabel)}" audience="${xmlAttrEscape(audienceLabel(ask))}" crossOwner="${ask.crossOwner ? "true" : "false"}">`,
    `  <question>${xmlEscape(ask.question)}</question>`,
    "  <instructions>Look up only what is needed with your tools and answer with bots reply using this askId.</instructions>",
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
  if (typeof body.query === "string") return snippet(body.query, 40);
  if (typeof body.q === "string") return snippet(body.q, 40);
  if (typeof body.tool === "string") return body.tool;
  return "";
}

function summarizeSourceItem(item: Item): string | null {
  if (item.kind !== "ToolCall" || !item.tool || item.body.blocked) return null;
  const tool = item.tool;
  const isMcp = tool.startsWith("mcp__") || tool === "mcp_call";
  if (!isMcp && !SOURCE_TOOL_NAMES.has(tool)) return null;
  const action = typeof item.body.action === "string" ? item.body.action : "";
  const detail = sourceItemDetail(item.body);
  const head = action ? `${tool} ${action}` : tool;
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
      const callerTitle = binding.session.title?.trim() || binding.request.actor.displayName?.trim() || actorId;

      async function resolveLiveAudience(): Promise<{ members: Principal[]; inOwnPrivate: boolean } | null> {
        if (binding.request.surfaceOrigin?.audience === "external") return null;
        const live = await deps.roomAudience(binding.capability);
        if (!live.internalRoom) return null;
        const combined = [
          ...live.members,
          ...binding.request.conversation.audience,
          ...(binding.request.conversation.publishMembers ?? []),
        ];
        if (combined.some((person) => person.type !== "internal")) return null;
        const seen = new Map<string, Principal>();
        for (const person of combined) {
          const key = foldPrincipalId(person.id);
          if (!seen.has(key)) seen.set(key, person);
        }
        const members = [...seen.values()];
        if (!members.length) return null;
        return {
          members,
          inOwnPrivate:
            members.length === 1 &&
            samePerson(members[0]!.id, actorId) &&
            !isSharedScope(binding.scopeId) &&
            binding.request.conversation.kind === "dm",
        };
      }

      async function visiblePendingAsks(): Promise<BotAskMeta[]> {
        const rows = await deps.mailbox.unansweredBotAsks(binding.session.id);
        const visible: BotAskMeta[] = [];
        const checked = new Map<string, boolean>();
        for (const row of rows) {
          const ask = row.botAsk;
          if (!ask) continue;
          let allowed = checked.get(ask.targetPersonaId);
          if (allowed === undefined) {
            allowed = (await deps.personas.role(actorId, ask.targetPersonaId, binding.scopeId)) !== null;
            checked.set(ask.targetPersonaId, allowed);
          }
          if (allowed) visible.push(ask);
        }
        return visible;
      }

      async function validateReply(
        askId: string,
        rawText: string,
      ): Promise<
        | { ok: true; askMsg: SessionMessage; ask: BotAskMeta; callerSession: Session; replyText: string }
        | { ok: false; message: string }
      > {
        const cleanId = askId.trim();
        const replyText = rawText.trim();
        if (!cleanId) return { ok: false, message: "reply requires askId." };
        if (!replyText) return { ok: false, message: "reply requires non-empty text." };
        if (replyText.length > MAX_BOT_MESSAGE_CHARS)
          return { ok: false, message: `reply exceeds ${MAX_BOT_MESSAGE_CHARS} characters.` };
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
        if (ask.crossOwner && binding.request.botActor)
          return { ok: false, message: "A cross-owner bot reply must be approved by a person." };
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
        const participants = await deps.sessions.participantsOf(callerSession.id);
        const liveIds = [...participants];
        if (isSharedScope(callerSession.scopeId)) {
          const members = await deps.currentScopeMembers(callerSession.scopeId);
          if (!members?.length || members.some((member) => member.type !== "internal"))
            return {
              ok: false,
              message: "Reply blocked: the asking conversation is no longer confirmed internal-only.",
            };
          for (const member of members) liveIds.push(member.id);
        }
        if (!liveIds.length)
          return { ok: false, message: "Reply blocked: the asking conversation has no verified audience." };
        for (const id of liveIds) {
          if (deps.classifyPrincipal(id).type !== "internal")
            return {
              ok: false,
              message: "Reply blocked: an external guest is in the asking conversation.",
            };
          if (!ask.callerAudienceIds.some((allowed) => samePerson(allowed, id)))
            return {
              ok: false,
              message: "Reply blocked: the asking conversation's audience grew since the question was sent.",
            };
        }
        return { ok: true, askMsg, ask, callerSession, replyText };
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
          const list = asks.map((ask) => `${ask.askId} from ${ask.callerLabel}`).join("; ");
          return `Pending bot question(s) in this chat: ${list}. Call bots list to read and bots reply to answer.`;
        },

        async ask(bot, rawQuestion) {
          const targetQuery = bot.trim();
          const question = rawQuestion.trim();
          if (!targetQuery || !question) return { ok: false, message: "ask requires both bot and question." };
          if (question.length > MAX_BOT_MESSAGE_CHARS)
            return { ok: false, message: `question exceeds ${MAX_BOT_MESSAGE_CHARS} characters.` };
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
          const target =
            askable.find((entry) => entry.id === targetQuery) ??
            askable.find((entry) => entry.name.toLowerCase() === lower);
          if (!target)
            return {
              ok: false,
              message: `No askable bot matched "${targetQuery}". Call bots list to see bots you can ask.`,
            };
          const pinnedSessionId = await deps.sessions.latestPinnedSessionId(
            binding.tenant,
            scopeId("persona", target.id),
          );
          const targetSession = pinnedSessionId ? await deps.sessions.get(pinnedSessionId) : null;
          if (!targetSession || targetSession.threadRef.startsWith("swarm:"))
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
          const callerAudienceHash = createHash("sha256").update(callerAudienceIds.join(",")).digest("hex");
          const sharedAccess =
            callerUseRole !== null &&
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
            callerAudienceIds,
            callerAudienceHash,
            ...(!audience.inOwnPrivate ? { callerSharedChat: true } : {}),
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
          if (deps.deliveries) {
            const owners = await deps.personas.activeOwners(target.id);
            const askerName = binding.request.actor.displayName?.trim() || actorId;
            const note = `${askerName} asked ${target.name} (from ${callerTitle}): "${snippet(question, 180)}"\nOpen ${target.name}'s pinned chat in QM to draft and approve a reply (askId: ${askId}).`;
            for (const ownerId of owners) {
              await deps.deliveries
                .enqueue({
                  idempotencyKey: `bot-ask-notify:${askId}:${ownerId}`,
                  destination: principalDestination(ownerId, actorId),
                  text: note,
                })
                .catch(swallowAs("bot-exchange: notify owner", undefined));
            }
          }
          return {
            ok: true,
            askId,
            message: `Sent your question to ${target.name}'s pinned chat (askId: ${askId}) and notified its owner. Because this crosses owners, its owner will draft and approve the reply before it arrives here.`,
          };
        },

        async prepareReply(askId, rawText) {
          const checked = await validateReply(askId, rawText);
          if (!checked.ok || !checked.ask.crossOwner) return null;
          const items = await deps.sessions.getItems(binding.session.id, { limit: 120 });
          const sources = sourcesReadInTurn(items);
          const toBase = audienceLabel(checked.ask);
          const toLine = checked.ask.callerSharedChat
            ? `${toBase} · Shared-chat members can invite others later.`
            : toBase;
          const sourcesLine = sources.length ? sources.join(", ") : "None (answered from conversation context)";
          return {
            reason: "Cross-owner bot reply requires owner approval before delivery",
            purpose: `Send ${checked.ask.targetPersonaName}'s reply to ${toBase}`,
            summary: "bots reply",
            summaryDetail: `To: ${toLine}\nSources read: ${sourcesLine}`,
            untruncatedCommand: true,
          };
        },

        async reply(askId, rawText, opts) {
          const checked = await validateReply(askId, rawText);
          if (!checked.ok) return checked;
          if (checked.ask.crossOwner && !opts.approved)
            return { ok: false, message: "Cross-owner bot replies require explicit human approval." };
          return deps.advisoryLock.withLock(`bot-ask:${checked.ask.askId}`, async (): Promise<BotExchangeResult> => {
            const marked = await deps.mailbox.markBotAskAnswered(binding.session.id, checked.ask.askId);
            if (!marked) return { ok: false, message: "That bot question was already answered." };
            const approver = checked.ask.crossOwner ? binding.request.actor.displayName?.trim() || actorId : undefined;
            const botReply: BotReplyMeta = {
              askId: checked.ask.askId,
              fromPersonaId: checked.ask.targetPersonaId,
              fromPersonaName: checked.ask.targetPersonaName,
              ...(approver ? { approvedBy: approver } : {}),
            };
            const replyId = `reply-${randomBytes(8).toString("hex")}`;
            const replyXml = renderBotReply(botReply, checked.replyText);
            const nextDepth = Math.min(SESSION_MESSAGE_DEPTH_CAP, (checked.askMsg.peerDepth ?? 0) + 1);
            const outcome = await wakeBotSession(
              deps,
              binding.session,
              checked.callerSession,
              {
                actor: checked.askMsg.actor,
                runId: binding.request.runId,
                peerDepth: nextDepth,
              },
              { id: replyId, text: replyXml, botReply },
            ).catch((error: unknown) => ({ failed: errMessage(error) }));
            if (typeof outcome === "object")
              return { ok: false, message: `Could not deliver reply to ${checked.ask.callerLabel}: ${outcome.failed}` };
            return {
              ok: true,
              askId: checked.ask.askId,
              message: `Delivered reply to ${checked.ask.callerLabel} (askId: ${checked.ask.askId}).`,
            };
          });
        },
      };
    },
  };
}
