import { scopeId, type ActorAssertion, type TurnRequest } from "../types.ts";
import { pullSurfaceFiles } from "./surface-context-puller.ts";
import { personLabel } from "../identity/person-names.ts";
import type { TurnSurfaceOrigin } from "../surfaces/contract.ts";
import { slackSurfaceOrigin } from "../surfaces/slack/adapter.ts";
import { orgId as orgIdOf } from "../config.ts";
import type { OrchestratorInput } from "../core/orchestrator.ts";
import { fittingEntryCount } from "../security/security-posture.ts";
import { samePerson } from "../directory/person.ts";
import type { DirectoryMember } from "../directory/directory-store.ts";
import type { CachedMessage } from "../surface-cache/surface-cache.ts";
import { hasContent } from "../slack/message-gating.ts";
import { DEFAULT_ROLLUP_HOURS, type BotPolicy } from "../surface-cache/channel-policy-store.ts";
import {
  ambientWindow,
  judgeAmbientBatch,
  recentWakeMessages,
  renderAmbientPrompt,
  type AmbientBatch,
  type AmbientDecision,
} from "../surface-cache/ambient-judge.ts";
import type { AmbientJudgmentStore } from "../surface-cache/ambient-judgment-store.ts";
import { errMessage, reportFailureAs } from "../util/errors.ts";
import { buildWakeEnvelope, type WakeMessage } from "../wake/wake-envelope.ts";
import { liveTurnOf, routeIncoming } from "../wake/route-incoming.ts";
import type { AppHelpers } from "./app-helpers.ts";
import { swallow, swallowAs } from "../util/errors.ts";
import { withModelRequestContext } from "../model/request-context.ts";

import type { App, AppDeps } from "./app-types.ts";
import { ambientActorId } from "../resolution/ambient-wake.ts";

type Asker = { message: CachedMessage; member: DirectoryMember };

function botMarks(
  messages: readonly CachedMessage[],
  triggerTs: ReadonlySet<string>,
): { botActor?: true; botTrigger?: true } {
  const bots = messages.filter((m) => m.bot);
  if (!bots.length) return {};
  return bots.every((m) => triggerTs.has(m.ts)) ? { botActor: true, botTrigger: true } : { botActor: true };
}

const canAsk = (m: CachedMessage) => Boolean(!m.deleted && !m.bot && !m.self && m.authorId && (m.text ?? "").trim());

export function createAmbientHelpers(deps: AppDeps, app: App, h: AppHelpers) {
  function shouldRouteToSpine(input: OrchestratorInput): boolean {
    const { conversation } = input;
    return (
      input.surface !== "web" &&
      conversation.kind !== "dm" &&
      (input.origin.kind === "human" || input.origin.kind === "ambient")
    );
  }

  function markTriggerHandled(input: OrchestratorInput): void {
    if (input.origin.kind !== "human" || !input.origin.messageTs) return;
    const container = input.conversation.channelRef ?? input.conversation.threadRef;
    void deps.surfaceCache
      ?.markHandled(container, input.origin.messageTs, { surface: input.surface })
      .catch((e) => swallow("ambient: mark handled", e));
  }

  const ambientSelf = new Map<string, { name?: string; mentionId?: string }>();
  const recordJudgment = (j: Parameters<AmbientJudgmentStore["record"]>[0]): void => {
    void deps.ambientJudgments?.record(j).catch(reportFailureAs("ambient: record judgment", undefined));
  };
  async function threadAnchors(
    surface: string,
    container: string,
    triggers: CachedMessage[],
  ): Promise<CachedMessage[]> {
    const cache = deps.surfaceCache;
    const roots = [...new Set(triggers.flatMap((m) => (m.sub ? [m.sub] : [])))];
    if (!cache || !roots.length) return [];
    const [parents, ...ownReplies] = await Promise.all([
      cache.readMessages(container, { surface, timestamps: roots, noFallback: true }),
      ...roots.map((sub) => cache.readMessages(container, { surface, sub, self: true, limit: 1, noFallback: true })),
    ]);
    return [...parents!, ...ownReplies.flat()];
  }
  async function judgeAmbientContainer(
    surface: string,
    container: string,
    opts?: { reason?: "messages" | "scheduled" },
  ): Promise<AmbientDecision> {
    if (!deps.surfaceCache || !deps.ambientJudge) return { act: false };
    const scheduled = opts?.reason === "scheduled";
    const policy = await deps.channelPolicy?.get(container);
    const cursorKey = `${orgIdOf()}:${surface}:${container}`;
    const cursor = deps.ambientCursors ? await deps.ambientCursors.get(cursorKey) : null;
    const all = await deps.surfaceCache.readMessages(container, { surface, limit: 60, noFallback: true });
    const unclaimed = all.filter((m) => !m.self && !m.ambientClaimed);
    const ledger = new Map<string, BotPolicy>();
    for (const [name, b] of Object.entries(policy?.bots ?? {})) ledger.set(name.toLowerCase(), b);
    const botModeOf = (m: CachedMessage): BotPolicy["mode"] | undefined =>
      m.bot && m.authorName ? ledger.get(m.authorName.toLowerCase())?.mode : undefined;
    const asPolicy = (ms: CachedMessage[]): CachedMessage[] =>
      ms.filter((m) => botModeOf(m) !== "ignore").map((m) => (botModeOf(m) === "user" ? { ...m, bot: false } : m));
    const pending = asPolicy(unclaimed.filter((m) => !m.handled));
    if (!scheduled && pending.length && pending.every((m) => botModeOf(m) === "rollup")) {
      const lastAt = cursor?.lastJudgedAt;
      const held =
        lastAt !== undefined &&
        pending.every((m) => {
          const hours = ledger.get((m.authorName ?? "").toLowerCase())?.rollupHours ?? DEFAULT_ROLLUP_HOURS;
          return Date.now() - lastAt < hours * 3_600_000;
        });
      if (held) return { act: false };
    }
    const judging = scheduled || pending.length > 0;
    const watchReason =
      (policy?.orders ?? "").trim().length > 0 || Object.values(policy?.bots ?? {}).some((b) => b.mode === "action");
    let ambientOffReason: string | null = null;
    if (judging && (await deps.config?.getOrgAmbientDurable()) === false) {
      ambientOffReason = "ambient is switched off org-wide";
    } else if (policy?.ambientEnabled === false) {
      ambientOffReason = "ambient is switched off for this channel";
    } else if (policy?.ambientEnabled === undefined && !watchReason) {
      ambientOffReason =
        "ambient defaults off — no standing orders or action-bot triggers here, so only @mentions engage";
    }
    const state = judging && !ambientOffReason ? await deps.surfaceCache.containerState(container, { surface }) : null;
    const won = new Set(
      await deps.surfaceCache.claimForAmbient(
        container,
        unclaimed.map((m) => m.ts),
        { surface },
      ),
    );
    const rawDelta = unclaimed.filter((m) => won.has(m.ts));
    const delta = pending.filter((m) => won.has(m.ts));
    if (deps.ambientCursors && rawDelta.length)
      await deps.ambientCursors
        .put(cursorKey, { lastJudgedAt: Date.now() })
        .catch(swallowAs("ambient: cursor write", undefined));
    if (!delta.length && !scheduled) return { act: false };
    const tsFrom = delta.reduce((min, m) => (min === "" || m.ts < min ? m.ts : min), "");
    const tsTo = delta.reduce((max, m) => (m.ts > max ? m.ts : max), "");
    if (ambientOffReason) {
      recordJudgment({
        surface,
        container,
        decision: "ignore",
        reason: ambientOffReason,
        ...(tsFrom ? { tsFrom } : {}),
        ...(tsTo ? { tsTo } : {}),
        createdAt: Date.now(),
      });
      return { act: false };
    }
    const self = ambientSelf.get(`${orgIdOf()}:${surface}`);
    const unmentioned = delta.filter((m) => !m.mentionsSelf);
    const forJudge = unmentioned.filter((m) => hasContent(m.text, m.files ?? []));
    if (unmentioned.length < delta.length)
      recordJudgment({
        surface,
        container,
        decision: "fastlane",
        ...(tsFrom ? { tsFrom } : {}),
        ...(tsTo ? { tsTo } : {}),
        createdAt: Date.now(),
      });
    const actionBots = [
      ...new Set(
        delta
          .filter((m) => botModeOf(m) === "action")
          .map((m) => m.authorName ?? "")
          .filter(Boolean),
      ),
    ];
    const actionLines = actionBots.map((n) => `Posts from bot "${n}" are triggers you should act on.`);
    const ordersForJudge = actionLines.length
      ? [actionLines.join("\n"), policy?.orders ?? ""].filter((s) => s.trim()).join("\n")
      : (policy?.orders ?? "");
    let decision: AmbientDecision = { act: false };
    if (forJudge.length || scheduled) {
      const containerScope = scopeId(state?.kind === "group" ? "group" : "channel", container);
      const judgeBatch: AmbientBatch = {
        container,
        surface,
        ...(state?.kind ? { kind: state.kind } : {}),
        ...(state?.source ? { source: state.source } : {}),
        orders: ordersForJudge,
        ...(self ? { self } : {}),
        messages: forJudge,
        recent: ambientWindow(
          asPolicy(all),
          forJudge,
          asPolicy(
            await threadAnchors(surface, container, forJudge).catch(reportFailureAs("ambient: thread anchors", [])),
          ),
        ),
        ...(scheduled ? { scheduled: true } : {}),
      };
      const prompt = renderAmbientPrompt(judgeBatch);
      const startedAt = Date.now();
      const judgeModel = deps.judgeModelId?.();
      const botTs = new Set(rawDelta.filter((m) => m.bot).map((m) => m.ts));
      const triggerTs = new Set(rawDelta.filter((m) => botModeOf(m) === "action").map((m) => m.ts));
      decision = await judgeAmbientBatch(
        {
          judge: (system, prompt) =>
            withModelRequestContext({ scopeId: containerScope }, () => deps.ambientJudge!(system, prompt)),
          spawnWorker: (b: AmbientBatch, d: AmbientDecision) =>
            spawnAmbientWorker(
              { ...b, messages: b.messages.map((m) => (botTs.has(m.ts) && !m.bot ? { ...m, bot: true } : m)) },
              d,
              triggerTs,
            ),
        },
        judgeBatch,
      ).catch((e: unknown) => {
        h.recordError(
          { category: "ambient", code: "judge_failed", message: errMessage(e), scopeLabel: containerScope },
          e,
        );
        return { act: false } as AmbientDecision;
      });
      if (decision.startError)
        h.recordError({
          category: "ambient",
          code: "worker_start_failed",
          message: decision.startError,
          scopeLabel: containerScope,
        });
      recordJudgment({
        surface,
        container,
        decision: decision.act ? "act" : "ignore",
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(decision.askedBy ? { askedBy: decision.askedBy } : {}),
        ...(decision.startError ? { startError: decision.startError } : {}),
        prompt,
        ...(judgeModel ? { model: judgeModel } : {}),
        latencyMs: Date.now() - startedAt,
        ...(tsFrom ? { tsFrom } : {}),
        ...(tsTo ? { tsTo } : {}),
        createdAt: Date.now(),
      });
    } else if (unmentioned.length) {
      recordJudgment({
        surface,
        container,
        decision: "ignore",
        reason: "no readable text in new messages",
        ...(tsFrom ? { tsFrom } : {}),
        ...(tsTo ? { tsTo } : {}),
        createdAt: Date.now(),
      });
    }
    return decision;
  }

  async function solicitedAsker(batch: AmbientBatch, decision: AmbientDecision): Promise<Asker | undefined> {
    if (!decision.askedBy) return undefined;
    const eligible = batch.messages.filter(canAsk);
    const asking = eligible.find((m) => m.ts === decision.askedBy);
    const newest = eligible.reduce<CachedMessage | undefined>((max, m) => (!max || m.ts > max.ts ? m : max), undefined);
    if (!asking?.authorId || asking.authorId !== newest?.authorId) return undefined;
    const authorId = asking.authorId;
    const roster = await deps.directory.list().catch(swallowAs("ambient: roster read", [] as DirectoryMember[]));
    const member = roster.find((r) => samePerson(r.principalId, authorId) || samePerson(r.slackId, authorId));
    if (!member) return undefined;
    if (batch.kind === "group") {
      const inGroup = await deps.directory.groupMember(batch.container, member.principalId).catch(() => false);
      return inGroup ? { message: asking, member } : undefined;
    }
    const isPrivate = await deps.directory.channelPrivacy(batch.container).catch(() => undefined);
    if (isPrivate === undefined) return undefined;
    if (isPrivate && !(await deps.directory.channelMember(batch.container, member.principalId).catch(() => false)))
      return undefined;
    return { message: asking, member };
  }

  function workerConversation(
    batch: AmbientBatch,
    threadRef: string,
    audience: ActorAssertion[],
  ): TurnRequest["conversation"] {
    const roster: Pick<TurnRequest["conversation"], "audience" | "publishMembers"> = audience.length
      ? { audience, publishMembers: audience }
      : { audience };
    return batch.kind === "group"
      ? { kind: "group" as const, threadRef, channelRef: batch.container, isMpim: true, ...roster }
      : { kind: "channel" as const, threadRef, channelRef: batch.container, ...roster };
  }

  async function conversationAudience(batch: AmbientBatch): Promise<ActorAssertion[] | undefined> {
    const members = await deps.directory
      .conversationMembers(batch.kind === "group" ? "group" : "channel", batch.container)
      .catch(() => undefined);
    if (!members?.length) return undefined;
    return members.map((member) => ({
      externalId: member.principalId,
      ...(member.displayName ? { displayName: member.displayName } : {}),
    }));
  }

  function sourceOrigin(batch: AmbientBatch, asker?: CachedMessage): TurnSurfaceOrigin | undefined {
    const userId = asker ? asker.authorId : batch.source?.assistant;
    if (!batch.source || !userId) return undefined;
    return slackSurfaceOrigin({ accountId: batch.source.account, teamId: batch.source.workspace, userId });
  }

  async function spawnAmbientWorker(
    batch: AmbientBatch,
    decision: AmbientDecision,
    triggerTs: ReadonlySet<string> = new Set(),
  ): Promise<string | undefined> {
    let solicited = await solicitedAsker(batch, decision);
    let audience: ActorAssertion[] = [];
    if (solicited) {
      const askerId = solicited.member.principalId;
      const resolved = await conversationAudience(batch);
      if (!resolved?.some((member) => samePerson(member.externalId, askerId))) {
        console.error(`[ambient] solicited wake has no complete roster (container=${batch.container})`);
        solicited = undefined;
      } else {
        audience = resolved;
      }
    }
    const asked = batch.messages.some((m) => m.ts === decision.askedBy && canAsk(m));
    const activeIds =
      solicited || !deps.signals
        ? []
        : await deps.runs.activeSessionIds().catch(swallowAs("ambient: active session ids", [] as string[]));
    const context = { solicited, audience, activeIds, triggerTs };
    const part = (bot: boolean): AmbientBatch => {
      const other = new Set(batch.messages.filter((m) => Boolean(m.bot) !== bot).map((m) => m.ts));
      return {
        ...batch,
        messages: batch.messages.filter((m) => !other.has(m.ts)),
        recent: batch.recent.filter((m) => !other.has(m.ts)),
      };
    };
    const outcomes = await Promise.allSettled(
      !solicited && asked && batch.messages.some((m) => m.bot)
        ? [
            startAmbientWorker(part(true), { act: true }, false, context),
            startAmbientWorker(part(false), decision, true, context),
          ]
        : [startAmbientWorker(batch, decision, asked, context)],
    );
    return (
      outcomes
        .map((o) => (o.status === "fulfilled" ? o.value : `failed: ${errMessage(o.reason)}`))
        .filter(Boolean)
        .join("; ") || undefined
    );
  }

  async function startAmbientWorker(
    batch: AmbientBatch,
    decision: AmbientDecision,
    asked: boolean,
    {
      solicited,
      audience,
      activeIds,
      triggerTs,
    }: { solicited?: Asker; audience: ActorAssertion[]; activeIds: string[]; triggerTs: ReadonlySet<string> },
  ): Promise<string | undefined> {
    const latestTs = batch.messages.reduce((max, m) => (m.ts > max ? m.ts : max), "");
    const threadRef = `${batch.surface}:${batch.container}:ambient:${latestTs}`;
    const surfaceOrigin = sourceOrigin(batch, solicited?.message);
    const conversation = workerConversation(batch, threadRef, audience);
    if (decision.askedBy && !solicited)
      console.error(
        `[ambient] solicited wake degraded to proactive (asked_by=${decision.askedBy}, container=${batch.container})`,
      );
    const recent = solicited ? [] : recentWakeMessages(batch);
    const screened = ({ authorId, authorName, ts, text }: WakeMessage) => ({ authorId, authorName, ts, text });
    const judgeReason = decision.reason ?? null;
    const screenDataOf = (messages: ReturnType<typeof screened>[]) => JSON.stringify({ messages, judgeReason });
    const sizes = recent.map((m) => JSON.stringify(screened(m)).length + 1);
    const omitted = recent.length - fittingEntryCount(sizes.toReversed(), screenDataOf([]).length);
    const shown = recent.slice(omitted);
    if (omitted)
      console.error(
        `[ambient] wake left out ${omitted} earlier messages past the content screen's input limit (container=${batch.container})`,
      );
    const fileFields = await pullSurfaceFiles(app, batch.surface, batch.container, [
      ...new Set(
        batch.messages
          .filter((m) => !m.deleted && (!solicited || m.authorId === solicited.message.authorId))
          .flatMap((m) => (m.files ?? []).map((f) => f.fileId)),
      ),
    ]);
    const req: TurnRequest = solicited
      ? {
          surface: batch.surface,
          ...(surfaceOrigin ? { surfaceOrigin } : {}),
          actor: {
            externalId: solicited.member.principalId,
            ...(solicited.member.displayName ? { displayName: solicited.member.displayName } : {}),
          },
          conversation,
          deliveryTarget: batch.container,
          text: solicited.message.text,
          origin: { kind: "human", ...(solicited.message.ts ? { messageTs: solicited.message.ts } : {}) },
          ...fileFields,
          surfaceTools: true,
          async: true,
          spawned: true,
          idempotencyKey: `ambient:${orgIdOf()}:${batch.surface}:${batch.container}:${latestTs}`,
        }
      : {
          surface: batch.surface,
          ...(surfaceOrigin ? { surfaceOrigin } : {}),
          actor: { externalId: ambientActorId() },
          ...botMarks(batch.messages, triggerTs),
          conversation,
          deliveryTarget: batch.container,
          text: buildWakeEnvelope({
            reason: "ambient",
            surface: batch.surface,
            channel: batch.container,
            at: new Date(),
            why: decision.reason ?? "The recent messages here may warrant a reply.",
            orders: batch.orders,
            recentMessages: shown,
            instructions: `You don't need to have been @mentioned. Reply about the trigger messages. Messages in other threads are separate conversations: don't carry their facts into your reply unless they are about the same subject. Respond with the \`${batch.surface}\` tool's \`post\` action — set \`ts\` to the triggering message id to reply in its thread, or \`broadcast: true\` to post at the channel top level — or stay silent if nothing is needed. To include an image or file, name its workspace path in \`post\`'s \`files\` (it uploads with your message, in that thread). Use \`reach\` only to send to a DIFFERENT channel or person. Use the \`read_thread\` or \`search\` action if you need more context than shown.${omitted ? ` The ${omitted} oldest of the recent messages are left out because together they pass the content screen's input limit; read them with \`read_thread\` or \`search\`.` : ""}`,
          }),
          origin: {
            kind: "automation",
            screenData: screenDataOf(shown.map(screened)),
          },
          ...fileFields,
          surfaceTools: true,
          async: true,
          spawned: true,
          idempotencyKey: `ambient:${orgIdOf()}:${batch.surface}:${batch.container}:${latestTs}`,
        };
    if (!solicited && (await steerIntoLiveAmbientRun(batch, latestTs, req, asked, activeIds))) return undefined;
    const result = await app.turn(req);
    return result.status === "refused" || result.status === "failed"
      ? `${result.status}: ${result.reason ?? "no reason given"}`
      : undefined;
  }

  async function steerIntoLiveAmbientRun(
    batch: AmbientBatch,
    latestTs: string,
    req: TurnRequest,
    asked: boolean,
    activeIds: string[],
  ): Promise<boolean> {
    const prefix = `${batch.surface}:${batch.container}:ambient:`;
    const live = await deps.runs.activeForThreads(
      activeIds.filter((id) => id.startsWith(prefix) && id !== req.conversation.threadRef),
    );
    const incoming = {
      origin: "ambient" as const,
      person: asked,
      text: req.text,
      hasFiles: Boolean(req.attachments?.length),
      actorId: req.actor.externalId,
      modelAccount: "company",
      ...(req.botActor ? { bot: true } : {}),
      ...(req.idempotencyKey ? { dedupKey: req.idempotencyKey } : {}),
      routed: false,
    };
    const target = [...live.values()].find(
      (run) =>
        run.request.actor.id === ambientActorId() &&
        (!req.botActor || Boolean(run.request.botTrigger) === Boolean(req.botTrigger)) &&
        routeIncoming(incoming, liveTurnOf(run), { midTurn: "steer" }).kind === "steer",
    );
    if (!target) return false;
    await h.steerRun(target, {
      kind: "steer",
      text: req.text,
      ts: latestTs,
      request: req,
      ...(req.idempotencyKey ? { dedupeKey: req.idempotencyKey } : {}),
    });
    return true;
  }

  async function addressedWakeText(input: OrchestratorInput): Promise<string> {
    const container = input.conversation.channelRef ?? input.conversation.threadRef;
    const policy = deps.channelPolicy ? await deps.channelPolicy.get(container).catch(() => undefined) : undefined;
    const orders = policy?.orders;
    const sender = personLabel(input.actor.id, { displayName: input.actor.displayName });
    const surface = input.surface ?? "slack";
    return buildWakeEnvelope({
      reason: "addressed",
      surface,
      channel: container,
      at: new Date(),
      why: `${sender} addressed you directly; they expect a response.`,
      ...(orders ? { orders } : {}),
      recentMessages: [],
      addressedMessages: [
        {
          ts: input.origin.kind === "human" ? (input.origin.messageTs ?? "") : "",
          ...(input.actor.displayName ? { authorName: input.actor.displayName } : {}),
          authorId: input.actor.id,
          ...(input.botActor ? { bot: true } : {}),
          text: input.text,
        },
      ],
      instructions: `Act on the addressed message above. Respond with the \`${surface}\` tool's \`post\` action — set \`ts\` to the triggering message id to reply in its thread, or \`broadcast: true\` to post at the channel top level. To include an image or file, name its workspace path in \`post\`'s \`files\`. Use \`reach\` only to send to a DIFFERENT channel or person. Use the \`read_thread\` or \`search\` action if you need more context than shown.`,
    });
  }

  return { shouldRouteToSpine, markTriggerHandled, judgeAmbientContainer, addressedWakeText, ambientSelf };
}

export type AmbientHelpers = ReturnType<typeof createAmbientHelpers>;
