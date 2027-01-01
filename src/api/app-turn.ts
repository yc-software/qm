import { inTenant } from "../tenants/claim.ts";
import type { ModelAccount } from "../resolution/config-store.ts";
import { isSystemActor, personaSlackAccount } from "../types.ts";
import { AUTOMATION_SESSION_SURFACES } from "../../plugins/chassis/src/session-surfaces.ts";
import { surfaceClient } from "../../plugins/chassis/src/client-surface.ts";
import { externalSlackRequestAllowed } from "../resolution/external-slack.ts";
import { createPersonNames } from "../identity/person-names.ts";
import { cleanDisplayName } from "../identity/user-store.ts";
import { turnModelRefusal } from "./runtime-config.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import {
  classifySteerResult,
  type SignalLookupRef,
  type SignalOutcome,
  type SteerResult,
} from "../runs/run-signal-store.ts";
import {
  USER_STOP,
  USER_STOP_ALL,
  isSubagentThreadRef,
  sessionTreeRuns,
  stopSessionRuns,
  stopSessionTree,
} from "../sessions/session-syscalls.ts";
import { isUserItem } from "../sessions/items.ts";
import type { Conversation, Principal, TurnRequest, TurnResult } from "../types.ts";
import { LINKED_CHAT_QUEUE_ONLY, linkedDirectChatRef } from "./linked-web-session.ts";
import { conversationWriteAccess } from "./conversation-write-access.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import { unsharedAppRefusal } from "../personas/persona-service.ts";
import {
  liveTurnOf,
  mayMeetLiveTurn,
  routeIncoming,
  stopsLiveWork,
  type Incoming,
  type LiveTurn,
} from "../wake/route-incoming.ts";
import type { OrchestratorInput } from "../core/orchestrator.ts";
import { replayableRequest } from "../core/orchestrator/turn-helpers.ts";
import { rosterChanged } from "../core/orchestrator/admit.ts";
import {
  fromWebhook,
  desktopClientForTurn,
  isOwnWork,
  isPersonAuthored,
  isSessionTurn,
  personSpokeTurn,
  spokenByPerson,
  withMessageId,
} from "../core/turn-origin.ts";
import { isTerminal, leaseLapsed } from "../runs/run-store.ts";
import type { SessionStateEvent } from "../runs/session-state-bus.ts";
import { turnRuntimePurpose, usesModelPicker } from "../core/turn-options.ts";
import { turnModelOptions } from "../agent/runtime-choice.ts";
import { canonicalPerson, personIds, samePerson } from "../directory/person.ts";
import { reportFailureAs, swallowAs } from "../util/errors.ts";
import { APPROVAL_DECISION_SIGNAL_TEXT, executesOnApprove } from "../core/orchestrator/approvals.ts";
import { visibleApproval } from "../core/approval-requester.ts";
import { sleep } from "../util/async.ts";
import { APPROVAL_SURFACE } from "../surfaces/approval-cards.ts";

import type { App, AppDeps } from "./app-types.ts";
import { STALE_LEASE_GRACE_MS } from "./app-types.ts";

const PARTICIPANT_REHYDRATE_TIMEOUT_MS = 5_000;
import type { AppHelpers } from "./app-helpers.ts";
import type { AmbientHelpers } from "./app-ambient.ts";

const freshSteerTs = () => `${Date.now()}.${crypto.randomUUID().slice(0, 8)}`;

function personalQueueInput({ request }: Run) {
  return (
    isPersonAuthored(request.origin.kind) &&
    !isSessionTurn(request) &&
    !request.botActor &&
    !request.approval &&
    !request.envelopeWrapped &&
    !request.proactiveOpener
  );
}

export function createTurnMethods(
  deps: AppDeps,
  h: AppHelpers,
  ambient: AmbientHelpers,
): Pick<
  App,
  | "turn"
  | "getApproval"
  | "subscribeSessionStates"
  | "subscribeLedgerEvents"
  | "listSessionApprovals"
  | "pendingApprovalForThread"
  | "getRun"
  | "getRunToolItems"
  | "subscribeRun"
  | "syncRunStream"
  | "activeRunForThread"
  | "withdrawRun"
  | "editQueuedRun"
  | "signalRun"
  | "replayOrphanedRunSignals"
  | "steerRun"
  | "resolveDedupedSteer"
> {
  const {
    withAdminLink,
    awaitRun,
    approvalRecordIsCurrent,
    approvalResumable,
    approvalVisibleToViewer,
    pendingApprovalForSession,
    approvalsAwaitingDecision,
    pendingApprovalResultForThread,
    viewerMayUseRun,
    runsVisibleTo,
    sessionForViewer,
    ownedSignalRun,
    resolveSteeredSignal,
    resolveDedupedSteer,
    replayOrphanedRunSignals,
    steerRun,
  } = h;
  const { shouldRouteToSpine, markTriggerHandled, addressedWakeText } = ambient;
  async function viewerSteerRequest(run: Run, viewer: string, text: string): Promise<TurnRequest> {
    const displayName = (await deps.directory.get(viewer).catch(swallowAs("signal: steer author display name", null)))
      ?.displayName;
    const {
      surface,
      scopeVersion,
      deliveryTarget,
      deliveryCandidates,
      surfaceOrigin,
      personaId,
      readOnly,
      skipMemory,
      memoryNotebookOnly,
      surfaceTools,
      liveReplies,
      conversation,
    } = replayableRequest(run.request);
    const resolvedOrigin =
      surfaceOrigin && !samePerson(viewer, run.request.actor.id)
        ? {
            ...surfaceOrigin,
            author: { surface: surfaceOrigin.author.surface, account: surfaceOrigin.author.account },
          }
        : surfaceOrigin;
    return {
      surface,
      ...(scopeVersion ? { scopeVersion } : {}),
      ...(deliveryTarget ? { deliveryTarget } : {}),
      ...(deliveryCandidates ? { deliveryCandidates } : {}),
      ...(resolvedOrigin ? { surfaceOrigin: resolvedOrigin } : {}),
      ...(personaId ? { personaId } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(skipMemory ? { skipMemory: true } : {}),
      ...(memoryNotebookOnly ? { memoryNotebookOnly: true } : {}),
      ...(surfaceTools ? { surfaceTools: true } : {}),
      ...(liveReplies ? { liveReplies: true } : {}),
      actor: { externalId: viewer, ...(displayName ? { displayName } : {}) },
      conversation,
      text,
      origin: { kind: "human" },
    };
  }
  function settledOutcomeResult(
    runId: string,
    outcome: SignalOutcome | undefined,
    asyncTurn: boolean,
  ): Promise<TurnResult> | TurnResult | "consumed" | undefined {
    if (!outcome || outcome.status === "dropped") return { status: "refused", reason: "target run already ended" };
    if (outcome.status === "consumed") return "consumed";
    if (outcome.status === "replayed") {
      if (!outcome.runId) return { status: "queued", runId, steered: true };
      return asyncTurn ? { status: "queued", runId: outcome.runId } : awaitRun(outcome.runId);
    }
    if (outcome.status === "result") return outcome.result;
    return undefined;
  }
  async function resolveSteeredTurn(
    runId: string,
    ref: SignalLookupRef,
    asyncTurn: boolean,
  ): Promise<TurnResult | "consumed" | undefined> {
    const resolved = await resolveSteeredSignal(runId, ref);
    if (!resolved.terminal) return undefined;
    if (resolved.error) throw resolved.error;
    const settled = await settledOutcomeResult(runId, resolved.outcome, asyncTurn);
    if (settled) return settled;
    if (resolved.deferred === "pending_approval") return { status: "pending_approval" };
    if (asyncTurn) return { status: "queued", runId, steered: true };
    const refused = rosterChanged();
    if (resolved.outcome)
      await deps.advisoryLock.withLock(`run-signal-replay:${runId}`, async () => {
        await deps.signals!.acknowledge(runId, resolved.outcome!.id, { kind: "result", result: refused });
      });
    const final = await deps.signals!.outcome(runId, ref);
    return (await settledOutcomeResult(runId, final, false)) ?? refused;
  }
  async function settleSteeredTurn(
    targetRunId: string,
    signal: { id: string } | { dedupeKey: string; knownOwner?: boolean } | undefined,
    threadRef: string,
    asyncTurn: boolean,
    opts?: { steerTs?: string; joined?: boolean },
  ): Promise<TurnResult> {
    let ownerRunId = targetRunId;
    if (signal && "dedupeKey" in signal && !signal.knownOwner) {
      const matched = await ownedSignalRun(signal.dedupeKey, threadRef);
      if (matched && "mismatch" in matched)
        return { status: "refused", reason: "idempotency key already used in another conversation" };
      ownerRunId = matched?.runId ?? targetRunId;
    }
    let signalRef: SignalLookupRef | undefined;
    if (signal) signalRef = "id" in signal ? { id: signal.id } : { dedupeKey: signal.dedupeKey };
    const settled = signalRef ? await resolveSteeredTurn(ownerRunId, signalRef, asyncTurn) : undefined;
    if (settled && settled !== "consumed") return settled;
    if (asyncTurn) {
      const omitSteered = Boolean(opts?.joined && ownerRunId === targetRunId);
      return {
        status: "queued",
        runId: ownerRunId,
        ...(omitSteered ? {} : { steered: true as const }),
        ...(opts?.steerTs ? { steerTs: opts.steerTs } : {}),
      };
    }
    const runResult = await awaitRun(ownerRunId);
    if (!signalRef || settled === "consumed") return runResult;
    const after = await resolveSteeredTurn(ownerRunId, signalRef, false);
    return after && after !== "consumed" ? after : runResult;
  }
  async function liveTurnsFor(
    threadRef: string,
    ambientRef: string | undefined,
    halting: boolean,
  ): Promise<Array<{ run?: Run; turn: LiveTurn }>> {
    const live: Array<{ run?: Run; turn: LiveTurn }> = [];
    const own = await deps.runs.activeForThread(threadRef);
    if (own && !isTerminal(own.status)) live.push({ run: own, turn: liveTurnOf(own) });
    if (ambientRef && (await deps.sessions.getByThread(ambientRef))) {
      const worker = await deps.runs.activeForThread(ambientRef);
      if (worker && !isTerminal(worker.status)) live.push({ run: worker, turn: liveTurnOf(worker, true) });
    }
    if (live.length || !halting) return live;
    const root = await deps.sessions.getByThread(threadRef);
    const descendants = root ? await sessionTreeRuns(deps.sessions, deps.runs, root) : [];
    if (descendants.length)
      live.push({ turn: { kind: "descendants", actorIds: descendants.map((run) => run.request.actor.id) } });
    return live;
  }
  async function stopThread(
    threadRef: string,
    run: Run | undefined,
    tree: boolean,
    botRunsOnly = false,
  ): Promise<boolean> {
    if (!deps.signals) return false;
    const stopDeps = { sessions: deps.sessions, runs: deps.runs, signals: deps.signals };
    const scope = tree ? undefined : "session";
    const reason = tree ? USER_STOP_ALL : USER_STOP;
    const pressedIn = botRunsOnly ? undefined : threadRef;
    const stop = async () => {
      const session = await deps.sessions.getByThread(threadRef);
      if (session && tree) {
        const stopped = await stopSessionTree(stopDeps, session, reason, botRunsOnly, pressedIn);
        await deps.settleTreeWakes?.(session, botRunsOnly);
        return stopped;
      }
      if (session)
        return (await stopSessionRuns(stopDeps, session, { reason, scope, botRunsOnly, pressedIn })).length > 0;
      if (!run || run.status === "done" || run.status === "failed" || (botRunsOnly && !run.request.botActor))
        return false;
      const signal = {
        reason,
        ...(scope ? { scope: "session" as const } : {}),
        ...(botRunsOnly ? { botRunsOnly: true as const } : {}),
      };
      await inTenant(run.tenantId, (tenant) =>
        stopDeps.signals.abort(tenant, [{ runId: run.id, signal }], pressedIn ? { in: pressedIn, reason } : undefined),
      );
      if (run.status === "pending") await deps.runs.withdraw(run.id);
      return true;
    };
    return deps.advisoryLock.withLock("session-tree-admission", stop);
  }
  const stopRun = (run: Run, tree: boolean, botRunsOnly = false) => stopThread(run.sessionId, run, tree, botRunsOnly);
  async function turnAccount(principal: string, chosen: ModelAccount | undefined, person: boolean) {
    const allowed = chosen && !(person && chosen === "company" && (await deps.config.getIndividualModelAuthDurable()));
    return allowed ? chosen : await deps.config.getModelAccountDurable(principal);
  }

  const methods: ReturnType<typeof createTurnMethods> = {
    async turn(
      req: TurnRequest,
      replay?: { signalDedupKey: string },
      queue?: RunStore["enqueue"],
    ): Promise<TurnResult> {
      const historicalSlack = Object.keys(deps.externalSlackPolicies ?? {}).length
        ? (await deps.sessions.getByThread(req.conversation.threadRef))?.surface === "slack"
        : false;
      if (!externalSlackRequestAllowed(req, deps.externalSlackPolicies, historicalSlack))
        return {
          status: "refused",
          reason: "External Slack requests require their current authenticated source context.",
        };
      await deps.refreshModels?.();
      await deps.identity.refresh();
      const personNames = createPersonNames({ users: deps.users });
      const withStoredNames = async (people: Principal[]): Promise<Principal[]> => {
        const names = await personNames.storedNames(people.filter((p) => !p.displayName?.trim()).map((p) => p.id));
        return people.map((p) => (names.has(p.id) ? { ...p, displayName: names.get(p.id)! } : p));
      };
      const [actor] = (await withStoredNames([deps.identity.resolve(req.actor)])) as [Principal];
      const signIn = req.actor.externalId;
      if (
        personIds(signIn).length > 1 &&
        (req.actor.isBot || (await deps.users?.botSignIns([signIn, canonicalPerson(signIn)]))?.length)
      )
        return {
          status: "refused",
          refusalKind: "linked_bot",
          reason:
            "I can't run this: a sign-in in this principal link is marked as a bot or app, and a bot can't act as a person. An org admin can delete the link.",
        };
      if (!deps.identity.isInternal(actor)) {
        return {
          status: "refused",
          refusalKind: "internal_only",
          reason: "internal-only: non-internal principals cannot interact",
        };
      }
      const access = await conversationWriteAccess(deps, h, req, actor, Boolean(replay));
      if (!access.ok) return { status: "refused", reason: access.reason };
      const roster = access.roster;
      const conversationRef = req.conversation.channelRef;
      let sessionParticipantIds = roster ? [...roster.memberIds] : undefined;

      if (
        req.surface &&
        AUTOMATION_SESSION_SURFACES.has(req.surface) &&
        req.origin?.kind === "automation" &&
        !sessionParticipantIds &&
        !isSystemActor(actor.id)
      ) {
        sessionParticipantIds = [actor.id];
      }

      async function withCurrentRoster<T>(fn: () => Promise<T>): Promise<T | null> {
        if (!roster) return fn();
        if (!conversationRef) return null;
        return (await deps.managedGroups.withVersion(conversationRef, roster.version, fn)) ?? null;
      }

      async function routeApprovalIntoLiveRun(
        request: TurnRequest,
        decision: NonNullable<TurnRequest["approval"]>,
        actorId: string,
        threadRef: string,
      ): Promise<TurnResult | null> {
        const [record, session, live] = await Promise.all([
          deps.approvals?.get(decision.requestId),
          deps.sessions.getByThread(threadRef),
          deps.runs.activeForThread(threadRef),
        ]);
        if (!record?.call || !session || decision.also) return null;
        if (decision.approved && (decision.scope ?? "once") !== "once") return null;
        if (record.sessionId !== session.id || (await approvalResumable(session, actorId, record)) !== "ok")
          return null;
        if (!live || live.status !== "running" || leaseLapsed(live, Date.now())) return null;
        const linked = request.linkedWebContinuation;
        const liveLinked = live.request.linkedWebContinuation;
        const liveRoot = liveLinked && (liveLinked === true ? live.id : liveLinked.sourceRunId);
        if (linked && (linked === true || linked.sourceRunId !== liveRoot)) return null;
        const liveOrigin = live.request.origin;
        if (fromWebhook(record.request?.origin) && !fromWebhook(liveOrigin)) return null;
        if (
          !samePerson(live.request.actor.id, actorId) ||
          isSessionTurn(live.request) ||
          !(
            isPersonAuthored(liveOrigin.kind) ||
            spokenByPerson(liveOrigin) ||
            (liveOrigin.kind === "automation" && liveOrigin.fire === true)
          )
        )
          return null;
        const dedupeKey = `approval:${decision.requestId}:${record.createdAt ?? 0}:${decision.approved}:${live.id}`;
        let signalId: string | undefined;
        const routedRunId = await withCurrentRoster(async () => {
          signalId = await deps.signals!.send(live.id, {
            kind: "steer",
            text: APPROVAL_DECISION_SIGNAL_TEXT,
            ts: dedupeKey,
            request: { ...request, approval: decision },
            dedupeKey,
          });
          return live.id;
        });
        if (!routedRunId) return rosterChanged();
        return settleSteeredTurn(live.id, signalId ? { id: signalId } : { dedupeKey }, threadRef, true);
      }

      if (req.approval?.also) {
        const { also: asked, ...decision } = req.approval;
        const session = await deps.sessions.getByThread(req.conversation.threadRef);
        const shown = session
          ? await pendingApprovalForSession(session.id, { blockingOnly: false, viewer: actor.id })
          : [];
        const runnable = new Set(shown.filter((a) => a.executesOnApprove).map((a) => a.requestId));
        runnable.delete(decision.requestId);
        const cards = session
          ? await deps.approvals?.selectEntries({ where: { field: "sessionId", anyOfFold: [session.id] } })
          : undefined;
        const hooked = new Set(cards?.filter(([, card]) => fromWebhook(card.request?.origin)).map(([id]) => id));
        const mine = hooked.has(decision.requestId);
        const also = [...new Set(asked)].filter(
          (id) => runnable.has(id) && (!decision.approved || hooked.has(id) === mine),
        );
        req = { ...req, approval: also.length ? { ...decision, also } : decision };
      }
      const approvedRequest = req.approval ? (await deps.approvals?.get(req.approval.requestId))?.request : undefined;
      const sameApprovedMessage =
        approvedRequest?.text === req.text &&
        samePerson(approvedRequest.actor.externalId, req.actor.externalId) &&
        approvedRequest.conversation.threadRef === req.conversation.threadRef;
      let privateRequest = req.privateSessionMessage ? req : undefined;
      if (approvedRequest?.privateSessionMessage) privateRequest = approvedRequest;
      const storedApproval = privateRequest && privateRequest === approvedRequest ? privateRequest : undefined;
      const sessionTurn =
        (req.spawned && isSessionTurn(req)) ||
        (sameApprovedMessage && approvedRequest && isSessionTurn(approvedRequest));
      const sent = storedApproval?.origin ?? req.origin ?? { kind: "direct" };
      const held = sameApprovedMessage ? approvedRequest?.origin : undefined;
      const heldId = held && held.kind !== "automation" ? held.id : undefined;
      const origin = withMessageId(
        heldId && sent.kind !== "automation" ? { ...sent, id: heldId } : sent,
        Boolean(sessionTurn),
      );

      const modelAccount =
        req.surfaceOrigin?.audience !== "external" &&
        deps.userModelCredentials &&
        isOwnWork({
          actorId: actor.id,
          scopeId: conversationScope(req.conversation, actor.id),
          typed: origin.kind === "human" && !sessionTurn,
          botActor: req.botActor,
          personaId: req.personaId,
        })
          ? await turnAccount(actor.id, req.modelAccount, origin.kind === "human")
          : "company";
      const individualAuth = origin.kind === "human" && !sessionTurn && modelAccount !== "company";
      const automated = req.origin?.kind === "automation";
      const runtimePurpose = turnRuntimePurpose(
        { surface: req.surface, automated, infrequentCron: req.infrequentCron },
        isSubagentThreadRef(req.conversation.threadRef),
      );
      const modelRefusal = await turnModelRefusal(
        deps,
        req,
        actor.id,
        individualAuth ? modelAccount : undefined,
        runtimePurpose,
      );
      if (modelRefusal) return { status: "refused", reason: modelRefusal };

      const signedActor = req.actor;
      const rawAudience = req.conversation.audience ?? [req.actor];
      const audience: Principal[] =
        roster?.audience ??
        (await withStoredNames(
          rawAudience.map((a) => {
            const p = deps.identity.classify(a.externalId, a.isExternalGuest);
            if (p.id === actor.id && a.outsiderKey === signedActor.outsiderKey) return actor;
            return {
              ...p,
              ...(a.displayName ? { displayName: a.displayName } : {}),
              ...(a.outsiderKey ? { outsiderKey: a.outsiderKey } : {}),
            };
          }),
        ));
      if (!audience.some((p) => p.id === actor.id)) audience.push(actor);

      const publishMembers =
        roster?.audience ??
        req.conversation.publishMembers?.map((a) => deps.identity.classify(a.externalId, a.isExternalGuest));

      const typedOn = req.approval ? sameApprovedMessage && approvedRequest?.typedOn : req.typedOn;
      const { desktopName: sentDesktopName, ...withoutDesktopName } = req;
      const desktopName = req.desktopClientId ? cleanDisplayName(sentDesktopName) : undefined;
      req = desktopName ? { ...withoutDesktopName, desktopName } : withoutDesktopName;
      const conversation: Conversation = {
        kind: req.conversation.kind,
        threadRef: req.conversation.threadRef,
        ...(req.conversation.channelRef ? { channelRef: req.conversation.channelRef } : {}),
        ...(roster?.name || req.conversation.channelName
          ? { channelName: roster?.name ?? req.conversation.channelName }
          : {}),
        audience,
        ...(req.conversation.isPrivate !== undefined ? { isPrivate: req.conversation.isPrivate } : {}),
        ...(req.conversation.isMpim !== undefined ? { isMpim: req.conversation.isMpim } : {}),
        ...(publishMembers ? { publishMembers } : {}),
      };

      const input = {
        ...surfaceClient(req.surface, req.clientSurface),
        ...(req.linkedWebContinuation ? { linkedWebContinuation: req.linkedWebContinuation } : {}),
        ...(req.surfaceOrigin ? { surfaceOrigin: req.surfaceOrigin } : {}),
        ...(req.spawned && req.sessionSenderId ? { sessionSenderId: req.sessionSenderId } : {}),
        ...(req.spawned && req.reportTo ? { reportTo: req.reportTo } : {}),
        ...(req.spawned && req.delegatingRunId ? { delegatingRunId: req.delegatingRunId } : {}),
        ...(req.continuesRunId && origin.kind === "automation" ? { continuesRunId: req.continuesRunId } : {}),
        ...(sameApprovedMessage && approvedRequest?.sessionSenderId
          ? { sessionSenderId: approvedRequest.sessionSenderId }
          : {}),
        ...(sameApprovedMessage && approvedRequest?.delegatingRunId
          ? { delegatingRunId: approvedRequest.delegatingRunId }
          : {}),
        ...(sameApprovedMessage && approvedRequest?.continuesRunId
          ? { continuesRunId: approvedRequest.continuesRunId }
          : {}),
        ...(req.deliveryTarget ? { deliveryTarget: req.deliveryTarget } : {}),
        ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
        ...(req.deliveryCandidates?.length ? { deliveryCandidates: req.deliveryCandidates } : {}),
        actor,
        conversation,
        origin,
        modelAccount,
        text: req.text,
        ...(req.gatewayContext ? { gatewayContext: req.gatewayContext } : {}),
        ...(req.proactiveOpener ? { proactiveOpener: true } : {}),
        ...(req.conversationHeader ? { conversationHeader: req.conversationHeader } : {}),
        ...(req.priorTurns?.length ? { priorTurns: req.priorTurns } : {}),
        ...(req.overheard?.length ? { overheard: req.overheard } : {}),
        ...(req.detectContext ? { detectContext: req.detectContext } : {}),
        ...(req.detectOpener ? { detectOpener: req.detectOpener } : {}),
        ...(req.attachments?.length ? { attachments: req.attachments } : {}),
        ...(req.inboundNotes?.length ? { inboundNotes: req.inboundNotes } : {}),
        ...((!individualAuth || usesModelPicker(req)) && req.model ? { model: req.model } : {}),
        ...turnModelOptions({ ...req, automated }),
        ...(req.readOnly ? { readOnly: true } : {}),
        ...(privateRequest
          ? {
              privateSessionMessage: true as const,
              sessionMessageDepth: privateRequest.sessionMessageDepth,
              readOnly: true,
            }
          : {}),
        ...(req.ephemeral ? { ephemeral: true } : {}),
        ...(req.fireAndForget ? { fireAndForget: true } : {}),
        ...(req.skipMemory ? { skipMemory: true } : {}),
        ...(req.replyOptional ? { replyOptional: true } : {}),
        ...(req.memoryNotebookOnly ? { memoryNotebookOnly: true } : {}),
        ...(req.cronScript && origin.kind === "automation" ? { cronScript: req.cronScript } : {}),
        ...(req.cronScriptTrial && origin.kind === "automation" ? { cronScriptTrial: true } : {}),
        ...(req.infrequentCron && origin.kind === "automation" ? { infrequentCron: true } : {}),
        ...(req.personaId &&
        ((origin.kind === "automation" && ["cron", "webhook", "loop"].includes(req.surface)) ||
          (req.surface === "slack" && req.surfaceOrigin?.author.account === personaSlackAccount(req.personaId)))
          ? { personaId: req.personaId }
          : {}),
        ...(req.botActor ? { botActor: true } : {}),
        ...(req.surfaceTools ? { surfaceTools: true } : {}),
        ...(req.clientTools?.length ? { clientTools: req.clientTools } : {}),
        desktopClientId: desktopClientForTurn({ ...req, origin }),
        ...(typedOn ? { typedOn } : {}),
        ...(req.desktopName ? { desktopName: req.desktopName } : {}),
        ...(req.envelopeWrapped ? { envelopeWrapped: true } : {}),
        ...(req.liveReplies ? { liveReplies: true } : {}),
        ...(typeof req.displayText === "string" && req.displayText ? { displayText: req.displayText } : {}),
        ...(req.addressed || origin.kind === "human" ? { addressed: true } : {}),
        ...(typeof req.turnWallClockMs === "number" ? { turnWallClockMs: req.turnWallClockMs } : {}),
        ...(typeof req.timezone === "string" && req.timezone ? { timezone: req.timezone } : {}),
        ...(req.approval ? { approval: req.approval } : {}),
        ...(req.declinePendingApprovals && !req.approval && origin.kind === "human"
          ? { declinePendingApprovals: true }
          : {}),
        ...(sessionParticipantIds ? { sessionParticipantIds } : {}),
        ...(roster ? { scopeVersion: roster.version } : {}),
      };

      if (roster && req.approval) {
        const [approval, approvalSession] = await Promise.all([
          deps.approvals?.get(req.approval.requestId),
          deps.sessions.getByThread(conversation.threadRef),
        ]);
        if (!approvalSession || (await approvalResumable(approvalSession, actor.id, approval)) !== "ok") {
          return { status: "refused", reason: "approval isn't visible to you in this conversation" };
        }
      }
      const sealedByApproval = async (): Promise<TurnResult | undefined> => {
        const approval = req.approval;
        if (!approval) return undefined;
        const blocked = await pendingApprovalResultForThread(conversation.threadRef, actor.id, { alwaysBlock: true });
        if (!blocked) return undefined;
        const record = await deps.approvals?.get(approval.requestId);
        const blockedSession = blocked.sessionId ? await deps.sessions.get(blocked.sessionId) : null;
        let cause: Awaited<ReturnType<typeof approvalResumable>> | "no_session" | "nonblocking" = blockedSession
          ? await approvalResumable(blockedSession, actor.id, record)
          : "no_session";
        if (cause === "ok" && record?.blocksInput === false) cause = "nonblocking";
        if (cause === "ok") return undefined;
        h.recordAudit({
          at: Date.now(),
          principalId: actor.id,
          action: `command_approval.${approval.approved ? "approve" : "deny"}`,
          resource: approval.requestId,
          scopeLabel: blockedSession?.scopeId ?? conversation.threadRef,
          status: "refused",
          detail: JSON.stringify({ approvalOutcome: "sealed_thread", cause }),
        });
        return blocked;
      };
      let request = input;

      if (!replay && req.approval && deps.signals && !isSubagentThreadRef(conversation.threadRef)) {
        const routed = await routeApprovalIntoLiveRun(req, req.approval, actor.id, conversation.threadRef);
        if (routed) return routed;
      }
      const firedBy = approvedRequest?.origin;
      const continuesFire = firedBy?.kind === "automation" && firedBy.fire === true && req.surface !== APPROVAL_SURFACE;
      if (req.approval && continuesFire && deps.continueApproval) return deps.continueApproval(req.approval, actor.id);

      const redeliveryKey = req.approval ? undefined : req.redeliveryKey;
      if (redeliveryKey && deps.signals) {
        const prior = await deps.runs.getByDedupKey(redeliveryKey);
        if (prior) {
          if (prior.request.conversation.threadRef !== conversation.threadRef)
            console.error(
              `[turn] redelivery ${redeliveryKey} names ${conversation.threadRef} but its run lives in ${prior.request.conversation.threadRef}`,
            );
          return { status: "silent" };
        }
        if (await deps.signals.runForDedupeKey(redeliveryKey)) return { status: "silent" };
      }
      let dedupKey: string | undefined = redeliveryKey;
      if (req.idempotencyKey) {
        dedupKey = roster ? `${req.idempotencyKey}:project-${roster.version}` : req.idempotencyKey;
        if (req.approval) dedupKey = `${dedupKey}:approval:${req.approval.requestId}:${req.approval.approved}`;
      }

      if (replay && !(req.approval && req.idempotencyKey)) dedupKey = replay.signalDedupKey;

      if (origin.kind === "human" && !isSessionTurn(input) && !req.approval) deps.reaperPoke?.();

      const spineRouted =
        req.surfaceOrigin?.audience !== "external" && !req.approval && shouldRouteToSpine(request as OrchestratorInput);
      const steeredBefore =
        req.idempotencyKey && dedupKey && !replay ? await ownedSignalRun(dedupKey, conversation.threadRef) : undefined;
      if (steeredBefore) {
        if ("mismatch" in steeredBefore)
          return { status: "refused", reason: "idempotency key already used in another conversation" };
        return settleSteeredTurn(
          steeredBefore.runId,
          { dedupeKey: dedupKey!, knownOwner: true },
          conversation.threadRef,
          Boolean(req.async),
        );
      }
      const queuedBefore = req.idempotencyKey && dedupKey && !replay ? await deps.runs.getByDedupKey(dedupKey) : null;
      if (queuedBefore && queuedBefore.sessionId !== conversation.threadRef)
        return { status: "refused", reason: "idempotency key already used in another conversation" };
      const incoming: Incoming = {
        origin: origin.kind,
        person: spokenByPerson(origin),
        text: req.text,
        ...(req.gatewayContext?.botHandle ? { selfHandle: req.gatewayContext.botHandle } : {}),
        hasFiles: Boolean(req.attachments?.length),
        actorId: actor.id,
        modelAccount,
        ...(dedupKey ? { dedupKey } : {}),
        routed: Boolean(req.approval || req.spawned || replay),
        ...(req.botActor ? { bot: true } : {}),
      };
      const notShared = approvedRequest
        ? undefined
        : await unsharedAppRefusal(deps.personas, input, actor.id, conversationScope(req.conversation, actor.id));
      if (notShared && !stopsLiveWork(incoming)) return notShared;
      let botTurn: Run | undefined;
      if (deps.signals && !queuedBefore && mayMeetLiveTurn(incoming)) {
        const ambientRef =
          spineRouted && origin.kind === "human" && origin.messageTs
            ? `${req.surface}:${conversation.channelRef ?? conversation.threadRef}:ambient:${origin.messageTs}`
            : undefined;
        const candidates = await liveTurnsFor(conversation.threadRef, ambientRef, stopsLiveWork(incoming, true));
        if (redeliveryKey && candidates.some(({ run }) => run?.dedupKey === redeliveryKey)) return { status: "silent" };
        const prefs = req.midTurn ? { midTurn: req.midTurn } : {};
        const routes = candidates.map((candidate) => ({
          ...candidate,
          route: routeIncoming(incoming, candidate.turn, prefs),
        }));
        const live = routes.find(({ route }) => route.kind !== "turn") ?? routes[0];
        const route = live?.route ?? routeIncoming(incoming, null, prefs);
        if (route.kind === "abort") {
          const stopped = await withCurrentRoster(async () => {
            const own = candidates.find(({ run }) => run?.sessionId === conversation.threadRef)?.run;
            let any = await stopThread(conversation.threadRef, own, true, incoming.bot);
            for (const { run } of routes.filter((r) => r.route.kind === "abort"))
              if (run && run.sessionId !== conversation.threadRef)
                any = (await stopRun(run, true, incoming.bot)) || any;
            return any;
          });
          if (stopped === null) return rosterChanged();
          if (!stopped)
            console.error(
              `[turn] stop in ${conversation.threadRef} found no live ${incoming.bot ? "bot " : ""}work to stop`,
            );
          return { status: "silent", steered: true, stopped };
        }
        if (route.kind === "drop") return { status: "refused", reason: "empty message" };
        if (route.kind === "turn" && route.reason === "bot-turn" && prefs.midTurn === "steer") botTurn = live?.run;
        if (live?.run && route.kind !== "turn") {
          const target = live.run;
          const steerTs =
            (origin.kind === "human" ? (origin.messageTs ?? origin.entryTs) : undefined) ??
            (origin.kind === "ambient" ? origin.entryTs : undefined) ??
            freshSteerTs();
          let signalId: string | undefined;
          const steerDedupeKey = redeliveryKey ?? dedupKey;
          const routedRunId = await withCurrentRoster(async () => {
            if (route.kind === "steer") {
              signalId = await deps.signals!.send(target.id, {
                kind: "steer",
                ...(req.text ? { text: req.text } : {}),
                ts: steerTs,
                request: { ...req, origin },
                ...(steerDedupeKey ? { dedupeKey: steerDedupeKey } : {}),
              });
            }
            return target.id;
          });
          if (!routedRunId) return rosterChanged();
          if (route.kind === "steer") {
            if (!signalId && redeliveryKey) return { status: "silent" };
            let steerSignal: { id: string } | { dedupeKey: string } | undefined;
            if (signalId) steerSignal = { id: signalId };
            else if (steerDedupeKey) steerSignal = { dedupeKey: steerDedupeKey };
            return settleSteeredTurn(target.id, steerSignal, conversation.threadRef, Boolean(req.async), {
              steerTs,
              joined: live.turn.kind === "run" && live.turn.handlesThisMessage,
            });
          }
          if (!req.async) return awaitRun(routedRunId);
          const joined = live.turn.kind === "run" && live.turn.handlesThisMessage;
          return { status: "queued", runId: routedRunId, ...(joined ? {} : { steered: true as const }) };
        }
      }
      if (notShared) return notShared;
      const sealed = await sealedByApproval();
      if (sealed) return sealed;
      if (spineRouted) {
        request = { ...input, surfaceTools: true };
        if (origin.kind !== "ambient")
          request = {
            ...request,
            text: await addressedWakeText(input as OrchestratorInput),
            displayText: input.text,
            envelopeWrapped: true,
          };
      }

      const enqueued = await withCurrentRoster(async () => {
        const input = {
          sessionId: conversation.threadRef,
          request,
          maxAttempts: request.cronScriptTrial ? 1 : deps.maxAttempts,
          ...(dedupKey ? { dedupKey } : {}),
        };
        const queued = await (queue ? queue(input) : deps.runs.enqueue(input));
        if (queued.deduped && queued.run.sessionId !== conversation.threadRef) return queued;
        if (botTurn)
          await stopRun(botTurn, false, true).catch(
            reportFailureAs("turn: stop the bot's turn behind a queued Steer", false, `run=${botTurn.id}`),
          );
        return queued;
      });
      if (!enqueued) return rosterChanged();
      const { run, deduped } = enqueued;
      if (deduped && redeliveryKey && run.dedupKey === redeliveryKey) return { status: "silent" };
      if (deduped && run.sessionId !== conversation.threadRef)
        return { status: "refused", reason: "idempotency key already used in another conversation" };
      if (spineRouted && !deduped) markTriggerHandled(input as OrchestratorInput);
      if (spineRouted) deps.engaged?.engage({ tenantId: run.tenantId, threadRef: conversation.threadRef });
      const terminalResult = deduped && isTerminal(run.status) ? run.result : null;
      if (req.async && (!terminalResult || replay)) return { status: "queued", runId: run.id };
      return terminalResult ? withAdminLink(terminalResult) : awaitRun(run.id);
    },

    subscribeSessionStates(cb, opts) {
      if (!deps.sessionStateBus) return () => {};
      const lookupParticipants = async (threadRef: string): Promise<string[]> => {
        const session = await deps.sessions.getByThread(threadRef);
        return session ? deps.sessions.participantsOf(session.id) : [];
      };
      const rehydrate = async (event: SessionStateEvent): Promise<SessionStateEvent> => {
        if (!event.participantsShed) return event;
        const { participantsShed: _shed, ...bare } = event;
        const participants = await Promise.race([
          lookupParticipants(event.threadRef),
          sleep(PARTICIPANT_REHYDRATE_TIMEOUT_MS, { unref: true }).then(() => null),
        ]).catch(swallowAs("session-state: rehydrate participants", null));
        return participants?.length ? { ...bare, participants } : bare;
      };
      let tail: Promise<void> = Promise.resolve();
      const queue = (step: () => void | Promise<void>): void => {
        tail = tail.then(step).catch(swallowAs("session-state: subscriber", undefined));
      };
      const onResync = opts?.onResync;
      return deps.sessionStateBus.subscribe(
        ({ tenantId: _tenant, ...event }) => queue(async () => cb(await rehydrate(event))),
        onResync ? { onResync: () => queue(onResync) } : undefined,
      );
    },

    subscribeLedgerEvents(cb, opts) {
      return deps.ledgerEventBus?.subscribe(cb, opts) ?? (() => {});
    },

    async getApproval(requestId, viewer) {
      const record = await deps.approvals?.get(requestId);
      if (!record || !(await approvalRecordIsCurrent(record))) return null;
      if (viewer) {
        const session = await deps.sessions.get(record.sessionId);
        if (!session || !(await approvalVisibleToViewer(session, viewer, record))) return null;
      }
      const { cardBatch } = record;
      let batch;
      if (cardBatch && record.request) {
        const leader = cardBatch.leader === requestId ? record : await deps.approvals?.get(cardBatch.leader);
        const members = leader?.cardBatch?.members;
        if (members?.includes(requestId)) {
          const pending = await pendingApprovalForSession(record.sessionId, {
            blockingOnly: false,
            viewer: viewer ?? record.request.actor.externalId,
          });
          const byId = new Map(pending.filter((p) => p.executesOnApprove).map((p) => [p.requestId, p]));
          if (!byId.has(requestId)) return null;
          batch = members.flatMap((id) => byId.get(id) ?? []);
        }
      }
      const {
        cardBatch: _cardBatch,
        call: _call,
        classifiedAttachments: _classifiedAttachments,
        allowedInputBy: _allowedInputBy,
        ...view
      } = record;
      return {
        requestId,
        ...view,
        ...(batch && batch.length > 1 ? { batch } : {}),
        ...(record.grant ? { grantCovers: record.grant.covers } : {}),
        ...(record.grant?.caution ? { grantCaution: record.grant.caution } : {}),
        ...executesOnApprove(record),
        ...visibleApproval(record),
      };
    },

    async listSessionApprovals(tenant, sessionId, viewer) {
      const session = await sessionForViewer(sessionId, viewer);
      return session ? approvalsAwaitingDecision(tenant, session, viewer) : [];
    },

    pendingApprovalForThread(threadRef, viewer) {
      return pendingApprovalResultForThread(threadRef, viewer);
    },

    subscribeRun(runId, listener, onResync) {
      return (
        deps.runStreamEvents?.subscribe((event) => (event.runId === runId ? listener(event) : undefined), {
          onResync,
        }) ?? (() => {})
      );
    },

    syncRunStream(runId, offset, reasoning) {
      deps.runStreamEvents?.emit({ runId, kind: "sync", offset, reasoning });
    },

    async getRun(runId, viewer) {
      const run = await deps.runs.get(runId);
      if (!run) return null;
      if (viewer && !(await viewerMayUseRun(run, viewer))) return null;
      const partial = deps.turnStream?.snapshot(runId);
      const goal = deps.turnStream?.goal(runId);
      const runtime = deps.turnStream?.runtime(runId) ?? run.result?.runtime;
      const firstBlock = deps.turnStream?.firstBlock(runId);
      const surfacePosted = deps.turnStream?.surfacePosted(runId) ?? false;
      const alive = run.status === "running" && !leaseLapsed(run, Date.now());
      const replying = deps.turnStream?.replying(runId) ?? false;
      const replyComplete = deps.turnStream?.isReplyDone(runId) ?? false;
      const activity = await deps.runActivity?.list(runId);
      const reasoning = deps.turnStream?.reasoning(runId) ?? [];
      const plannedRequeue = run.lastStop?.kind === "parked" || run.lastStop?.kind === "shutdown";
      const stale =
        run.status === "pending"
          ? run.attempts > 0 && !plannedRequeue
          : !alive && leaseLapsed(run, Date.now() - STALE_LEASE_GRACE_MS);
      return {
        status: run.status,
        attempt: run.attempts,
        result: run.result ? await withAdminLink(run.result) : run.result,
        ...(run.request.surface === "web" &&
        !run.request.approval &&
        !run.request.envelopeWrapped &&
        !(run.request.proactiveOpener && !run.request.text.trim()) &&
        isPersonAuthored(run.request.origin.kind)
          ? {
              input: {
                runId: run.id,
                seq: run.turnUserSeq,
                text: run.request.displayText ?? run.request.text ?? "",
                createdAt: run.createdAt,
                ...(personSpokeTurn(run.request, run.request.conversation.kind)
                  ? { speakerId: run.request.actor.id }
                  : {}),
                ...(run.request.actor.displayName?.trim() ? { speaker: run.request.actor.displayName.trim() } : {}),
                ...(run.request.attachments?.length
                  ? {
                      attachments: run.request.attachments.map(({ name, mimetype, sizeBytes }) => ({
                        name,
                        mimetype,
                        sizeBytes,
                      })),
                    }
                  : {}),
              },
            }
          : {}),
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        ...(goal ? { goal } : {}),
        ...(runtime ? { runtime } : {}),
        ...(partial ? { partial, partialStartOffset: deps.turnStream!.startOffset(runId) } : {}),
        ...(firstBlock
          ? { firstBlock: firstBlock.text, ...(firstBlock.closed ? { firstBlockClosed: true } : {}) }
          : {}),
        ...(surfacePosted ? { surfacePosted: true } : {}),
        ...(alive ? { alive: true } : {}),
        ...(stale ? { stale: true } : {}),
        ...(replying ? { replying: true } : {}),
        ...(replyComplete ? { replyComplete: true } : {}),
        ...(activity && activity.length ? { activity } : {}),
        ...(reasoning.length ? { reasoning } : {}),
      };
    },

    async getRunToolItems(runId, viewer, afterSeq) {
      const run = await deps.runs.get(runId);
      if (!run || run.turnUserSeq === null) return [];
      if (viewer && !(await viewerMayUseRun(run, viewer))) return [];
      const session = await deps.sessions.getByThread(run.sessionId);
      if (!session) return [];
      const items = await deps.sessions.getItems(session.id, {
        sinceSeq: Math.max(run.turnUserSeq, (afterSeq ?? -1) + 1),
      });
      const nextRun = items.findIndex((item) => isUserItem(item) && item.turnId !== null && item.turnId !== runId);
      return items
        .slice(0, nextRun < 0 ? undefined : nextRun)
        .filter((item) => item.kind === "ToolCall" || item.kind === "ToolResult");
    },

    async activeRunForThread(threadRef, viewer) {
      const inFlight = await deps.runs.inFlightForThread(threadRef);
      const visible = viewer ? await runsVisibleTo(inFlight, viewer) : inFlight;
      const live = visible[0];
      if (!live) return null;
      const queued = visible
        .slice(1)
        .filter((run) => personalQueueInput(run) && (!viewer || samePerson(run.request.actor.id, viewer)))
        .map((run) => ({
          runId: run.id,
          text: run.request.displayText ?? run.request.text ?? "",
          ...(run.request.attachments?.length ? { hasAttachments: true } : {}),
        }));
      return { runId: live.id, ...(queued.length ? { queued } : {}) };
    },

    async editQueuedRun(runId, text, expectedText, viewer) {
      const run = await deps.runs.get(runId);
      if (!run || (viewer && (!samePerson(run.request.actor.id, viewer) || !(await viewerMayUseRun(run, viewer)))))
        return { edited: false, reason: "not_found" };
      if (run.request.surface !== "web" || !personalQueueInput(run)) return { edited: false, reason: "not_editable" };
      if (!text.trim() && !run.request.attachments?.length) return { edited: false, reason: "empty_text" };
      return (await deps.runs.editPendingText(runId, text, expectedText))
        ? { edited: true }
        : { edited: false, reason: "changed_or_started" };
    },

    async withdrawRun(runId, viewer) {
      const run = await deps.runs.get(runId);
      if (!run) return { withdrawn: false, reason: "not_found" };
      if (viewer && !(await viewerMayUseRun(run, viewer))) return { withdrawn: false, reason: "not_found" };
      return (await deps.runs.withdraw(runId)) ? { withdrawn: true } : { withdrawn: false, reason: "started" };
    },

    async signalRun(tenant, runId, { remark, ...signal }, viewer) {
      if (!deps.signals) return { accepted: false, reason: "signals_unavailable" };
      const run = await deps.runs.get(runId);
      if (!run) return { accepted: false, reason: "not_found" };
      if (viewer && !(await viewerMayUseRun(run, viewer))) return { accepted: false, reason: "not_found" };
      if (
        signal.kind === "steer" &&
        viewer &&
        deps.linkedWebContinuation &&
        linkedDirectChatRef(run.request.conversation.threadRef)
      )
        return { accepted: false, ...LINKED_CHAT_QUEUE_ONLY };
      if (
        signal.kind === "steer" &&
        run.request.surface === "web" &&
        /^web:.+:inbox$/.test(run.request.conversation.threadRef) &&
        !signal.request
      )
        return { accepted: false, reason: "conversation_mismatch" };
      const signalSteerReply = (steered: SteerResult) => {
        const delivery = classifySteerResult(steered);
        if (delivery === "steered") return { accepted: true };
        return delivery === "replayed"
          ? { accepted: false, reason: "terminal", replayed: true }
          : { accepted: false, reason: "terminal" };
      };
      const queuedKey =
        signal.kind === "steer" && signal.queuedRunId
          ? `queued-steer:${run.request.conversation.threadRef}:${signal.queuedRunId}`
          : undefined;
      if (queuedKey) {
        const prior = await resolveDedupedSteer(queuedKey, run.sessionId);
        if (prior)
          return "mismatch" in prior ? { accepted: false, reason: "conversation_mismatch" } : signalSteerReply(prior);
      }
      if (signal.kind === "abort" && (signal.tree || !isTerminal(run.status)))
        return (await stopRun(run, signal.tree === true))
          ? { accepted: true }
          : { accepted: false, reason: "terminal" };
      if (isTerminal(run.status)) return { accepted: false, reason: "terminal" };
      if (signal.kind === "client_result") {
        if (viewer && !samePerson(run.request.actor.id, viewer)) return { accepted: false, reason: "not_found" };
        if (!run.request.clientTools?.length) return { accepted: false, reason: "no_client_tools" };
        const sent = await deps.signals.send(runId, {
          kind: "client_result",
          callId: signal.callId,
          result: signal.result,
          dedupeKey: `client:${runId}:${signal.callId}`,
        });
        return sent ? { accepted: true } : { accepted: false, reason: "duplicate" };
      }
      if (signal.queuedRunId) {
        const queued = await deps.runs.get(signal.queuedRunId);
        if (
          !queued ||
          !personalQueueInput(queued) ||
          (viewer && (!samePerson(queued.request.actor.id, viewer) || !(await viewerMayUseRun(queued, viewer))))
        )
          return { accepted: false, reason: "not_found" };
        if (
          signal.kind !== "steer" ||
          !signal.request ||
          queued.request.conversation.threadRef !== run.request.conversation.threadRef
        )
          return { accepted: false, reason: "conversation_mismatch" };
        if (queued.id === run.id || queued.status !== "pending") return { accepted: false, reason: "queued_started" };
        const text = queued.request.displayText ?? queued.request.text;
        signal = {
          ...signal,
          text,
          ts: queuedKey,
          dedupeKey: queuedKey,
          request: { ...signal.request, text, attachments: queued.request.attachments, idempotencyKey: queuedKey },
        };
      }
      if (signal.request && signal.request.conversation.threadRef !== run.request.conversation.threadRef) {
        return { accepted: false, reason: "conversation_mismatch" };
      }
      const principal = viewer ?? signal.request?.actor.externalId ?? run.request.actor.id;
      const route = routeIncoming(
        {
          origin: "human",
          person: true,
          text: signal.text ?? "",
          hasFiles: Boolean(signal.request?.attachments?.length),
          actorId: principal,
          modelAccount: await turnAccount(principal, signal.request?.modelAccount, true),
          routed: false,
        },
        liveTurnOf(run),
        { midTurn: "steer" },
      );
      if (route.kind === "abort") {
        if (signal.queuedRunId) await deps.runs.withdraw(signal.queuedRunId);
        return (await stopRun(run, true)) ? { accepted: true } : { accepted: false, reason: "terminal" };
      }
      if (route.kind === "drop") return { accepted: false, reason: "text_required" };
      if (route.kind === "turn") {
        const request =
          signal.request ?? (viewer ? await viewerSteerRequest(run, viewer, signal.text ?? "") : undefined);
        if (route.reason === "bot-turn" && signal.queuedRunId) {
          await stopRun(run, false, true);
          return { accepted: false, reason: "queued_started" };
        }
        if (signal.queuedRunId || !request) return { accepted: false, reason: "not_steerable", why: route.reason };
        const own = await methods.turn({
          ...request,
          text: signal.text ?? "",
          ...(signal.ts ? { idempotencyKey: `signal-turn:${runId}:${signal.ts}` } : {}),
          midTurn: route.reason === "bot-turn" && !remark ? "steer" : "queue",
          async: true,
        });
        if (!own.runId) return { accepted: false, reason: own.reason ?? own.status };
        return own.steered ? { accepted: true } : { accepted: true, queuedRunId: own.runId };
      }
      const outbound = {
        ...signal,
        ts: signal.ts ?? freshSteerTs(),
        ...(!signal.request && viewer ? { request: await viewerSteerRequest(run, viewer, signal.text ?? "") } : {}),
      };
      const steered = await steerRun(
        run,
        outbound,
        signal.queuedRunId ? { tenant, id: signal.queuedRunId } : undefined,
      );
      if (!steered.sent) {
        if (!signal.queuedRunId) return { accepted: false, reason: "duplicate" };
        const queued = await deps.runs.get(signal.queuedRunId);
        return { accepted: false, reason: queued?.status === "pending" ? "queued_changed" : "queued_started" };
      }
      return signalSteerReply(steered);
    },

    async replayOrphanedRunSignals(runId) {
      const { errors } = await replayOrphanedRunSignals(runId);
      const first = errors.values().next();
      if (!first.done) throw first.value;
    },

    steerRun(run, signal) {
      return steerRun(run, signal);
    },

    resolveDedupedSteer(dedupeKey, threadRef) {
      return resolveDedupedSteer(dedupeKey, threadRef);
    },
  };
  return methods;
}
