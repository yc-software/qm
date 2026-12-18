import { sessionTurnOrigin } from "../core/turn-origin.ts";
import { principalDestination } from "../reach/reach.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { deliveryCandidatesFor } from "../core/orchestrator/turn-helpers.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import type { Principal, Session, SpawnMeta, StopScope } from "../types.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { RunSignalStore } from "../runs/run-signal-store.ts";
import type { SessionStore } from "./session-store.ts";
import { armedWatches, finalWakeMonitorId, type MonitorStore } from "../monitors/monitor-store.ts";
import type { SessionMailbox, SessionMessage } from "./session-mailbox.ts";
import { xmlAttrEscape, xmlEscape } from "../util/message-tag.ts";
import { swallowAs } from "../util/errors.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { type Item, proseText } from "./items.ts";
import {
  ANCESTOR_STOP,
  doesBotWork,
  isSidebarSession,
  isSubagentThreadRef,
  PARENT_INTERRUPT,
  requiresDelegation,
  runStopped,
  stoppedIn,
  sparesDescendants,
  storedContext,
  sameScopeDescendants,
} from "./session-syscalls.ts";
import { snippet } from "../util/text.ts";

const MAIL_ERROR_CAP = 1_000;
const COMPLETION_WAKE =
  "A delegated task finished. Check internal messages with subagents wait (timeoutMs: 0), then report any new result or blocker relevant to the user's request. If it was already handled or no message is available, end without posting.";
const MESSAGE_WAKE =
  "A subagent sent you a message. Check internal messages with subagents wait (timeoutMs: 0) and decide whether it affects the user's request; report only what is relevant. If it does not, end without posting.";
const MESSAGE_DISPLAY = "Subagent sent a message";
const PEER_WAKE =
  "Another conversation handed you a task. Read it with subagents wait (timeoutMs: 0), then do it, or decline it and tell the sender with sessions send_message and wake:false.";
const PEER_DISPLAY = "Another conversation handed over a task";
const RESULT_MAIL = "subagent-mail-";
const returnWakeKey = (runId: string) => `subagent-return:${runId}`;

export type SubagentMailKind =
  "final_answer" | "in_progress" | "no_reply" | "awaiting_input" | "errored" | "refused" | "stopped";

export function renderSubagentMail(input: {
  title: string;
  sessionId: string;
  kind: SubagentMailKind;
  body: string;
  stopScope?: StopScope;
  retired?: boolean;
}): string {
  const why: Record<SubagentMailKind, string> = {
    final_answer: "finished a turn and sent back its result",
    in_progress: "ended a turn while its own subagents are still working; its final result follows when they finish",
    no_reply: "finished a turn without sending a reply",
    awaiting_input: "is blocked waiting for a human approval",
    errored: "failed",
    refused: "was refused",
    stopped: "was stopped",
  };
  const stopReasons: Partial<Record<StopScope, string>> = {
    run: ` ${PARENT_INTERRUPT}`,
    ancestor: ` ${ANCESTOR_STOP}`,
  };
  const stopReason = (input.stopScope && stopReasons[input.stopScope]) ?? "";
  return [
    `<wake reason="subagent" name="${xmlAttrEscape(input.title)}" sessionId="${input.sessionId}" kind="${input.kind}" at="${new Date().toISOString()}">`,
    `  <why>Your subagent session "${xmlEscape(input.title)}" ${why[input.kind]}${xmlEscape(stopReason)}.</why>`,
    `  <content>${xmlEscape(input.body)}</content>`,
    `  <instructions>If the person who asked for this work is waiting on it, relay what matters in your own words. Otherwise act on it internally without acknowledging it. Never repeat a result already reported or send a no-action-needed update. The subagent's full transcript is kept with it; ${input.retired ? "it has retired, so read it with the subagents tool and open a fresh subagent for new work" : "use the subagents tool to read it or give it another task"}.</instructions>`,
    "</wake>",
  ].join("\n");
}

export interface SubagentMailDeps {
  signals?: Pick<RunSignalStore, "steeredRuns">;
  deliveries?: Pick<DeliveryStore, "enqueue">;
  mailbox: SessionMailbox;
  sessions: Pick<SessionStore, "get" | "getByThread" | "visibleTurnMessages" | "descendantsOf" | "setSpawnMeta">;
  runs: Pick<
    RunStore,
    | "enqueue"
    | "inFlightForThread"
    | "inFlightForThreads"
    | "getByDedupKey"
    | "withdraw"
    | "stopLineage"
    | "wakeStatuses"
  > &
    Partial<Pick<RunStore, "get">>;
  monitors?: Pick<MonitorStore, "ownedBy">;
  maxAttempts: number;
  prepareRequest?: (request: OrchestratorInput) => Promise<OrchestratorInput>;
}

type ParentMailDeps = Pick<SubagentMailDeps, "mailbox" | "runs" | "maxAttempts" | "prepareRequest">;

interface ParentSource {
  actor: Principal;
  botActor?: boolean;
  runId?: string;
  delegatingRunId?: string;
  peerDepth?: number;
}

interface ParentWake {
  dedupKey: string;
  text: string;
  displayText: string;
}

type ParentMail = Pick<
  SessionMessage,
  "id" | "text" | "wake" | "senderRunId" | "delegatingRunId" | "resultOf" | "peerDepth"
>;

const messageWake = (id: string, peer = false): ParentWake => ({
  dedupKey: `subagent-followup:${id}`,
  text: peer ? PEER_WAKE : MESSAGE_WAKE,
  displayText: peer ? PEER_DISPLAY : MESSAGE_DISPLAY,
});

export const isPeerMessage = (sender: Session, recipient: Session): boolean =>
  sender.id !== recipient.id &&
  sender.scopeId === recipient.scopeId &&
  isSidebarSession(sender) &&
  isSidebarSession(recipient);

async function delegatingRun(
  runs: ParentMailDeps["runs"],
  child: Session,
  runId: string | undefined,
): Promise<Run | undefined> {
  const seen = new Set<string>();
  for (let id = runId; id && !seen.has(id);) {
    seen.add(id);
    const run = await runs.get?.(id);
    if (!run || run.sessionId !== child.threadRef) return run ?? undefined;
    id = run.request.delegatingRunId;
  }
  return undefined;
}

export async function pendingWork(
  deps: Pick<SubagentMailDeps, "sessions" | "runs" | "mailbox" | "monitors">,
  session: Session,
  endedWatchId?: string,
): Promise<number> {
  return (await pendingState(deps, [session])).count(session, endedWatchId);
}

async function pendingState(
  deps: Pick<SubagentMailDeps, "sessions" | "runs" | "mailbox" | "monitors">,
  roots: Session[],
  arriving: Run[] = [],
) {
  const below = await sameScopeDescendants(deps.sessions, roots);
  const refs = new Set(roots.map((r) => r.threadRef));
  const [live, mail, watches] = await Promise.all([
    deps.runs.inFlightForThreads([...refs, ...below.map((s) => s.threadRef)]),
    roots.length ? deps.mailbox.pending(...roots.map((s) => s.id)) : [],
    roots[0] && deps.monitors ? armedWatches(deps.monitors, roots[0].scopeId, refs, Date.now()) : [],
  ]);
  const children = new Map(below.filter((s) => s.parentId === s.rootId).map((s) => [s.id, s]));
  const wakes = mail.flatMap((message) => {
    const sender = children.get(message.senderId);
    const key = message.wake ? messageWake(message.id).dedupKey : message.resultOf && returnWakeKey(message.resultOf);
    const id = message.resultOf ?? message.senderRunId ?? message.delegatingRunId;
    return sender?.rootId === message.recipientId && key
      ? [{ root: sender.rootId, thread: sender.threadRef, key, id }]
      : [];
  });
  const [statuses, lineage] = await Promise.all([
    deps.runs.wakeStatuses([...wakes.map((w) => w.key), ...arriving.map((r) => returnWakeKey(r.id))]),
    deps.runs.stopLineage([
      ...live.map((r) => r.id),
      ...wakes.flatMap((w) => w.id ?? []),
      ...arriving.map((r) => r.id),
    ]),
  ]);
  const active = new Set(
    live.filter((r) => !r.request.privateSessionMessage && !stoppedIn(lineage, r.id)).map((r) => r.sessionId),
  );
  const waiting = new Map(roots.map((r) => [r.id, new Set<string>()]));
  for (const s of below) if (active.has(s.threadRef)) waiting.get(s.rootId)?.add(s.threadRef);
  function note(root: string, thread: string, key: string, id: string | undefined) {
    const status = statuses.get(key);
    if (status ? status === "pending" || status === "running" : !stoppedIn(lineage, id)) waiting.get(root)?.add(thread);
  }
  for (const w of wakes) note(w.root, w.thread, w.key, w.id);
  return {
    busy: new Set(live.map((r) => r.sessionId)),
    recipients: new Set(mail.map((m) => m.recipientId)),
    note,
    count: (session: Session, ended?: string) =>
      (waiting.get(session.id)?.size ?? 0) +
      watches.filter((w) => w.threadRef === session.threadRef && w.id !== ended).length,
  };
}

async function parentTurn(
  deps: ParentMailDeps,
  child: Session,
  parent: Session,
  source: ParentSource,
  text: string,
  displayText: string,
) {
  if (parent.threadRef.startsWith("swarm:")) throw new Error("subagent returns cannot enter swarm workers");
  if (parent.scopeId !== child.scopeId) throw new Error("parent and child contexts no longer match");
  const peer = source.peerDepth !== undefined;
  const initiatingRun = peer ? undefined : await delegatingRun(deps.runs, child, source.delegatingRunId);
  const initiatingContext = initiatingRun?.request ?? child.spawnMeta;
  if (!peer && !initiatingContext) throw new Error("the subagent has no verified runtime context yet");
  const currentContext = storedContext(parent);
  const originalParent = !peer && parent.threadRef === initiatingContext!.conversation.threadRef;
  if (!originalParent && !currentContext) throw new Error("the current parent has no verified runtime context yet");
  const meta = originalParent
    ? initiatingContext!
    : {
        ...currentContext!,
        actor: source.actor,
        origin: {
          kind: "automation" as const,
          ...(currentContext!.origin?.kind === "automation" && currentContext!.origin.destination
            ? { destination: currentContext!.origin.destination }
            : {}),
        },
      };
  const { openFingerprint: _openFingerprint, ...request }: OrchestratorInput & Pick<SpawnMeta, "openFingerprint"> = {
    ...meta,
    ...(meta.botActor || doesBotWork(peer ? null : child, source) ? { botActor: true } : {}),
    sessionSenderId: child.id,
    conversation: {
      ...meta.conversation,
      ...(currentContext
        ? { audience: currentContext.conversation.audience, publishMembers: currentContext.conversation.publishMembers }
        : {}),
      threadRef: parent.threadRef,
    },
    origin: sessionTurnOrigin(meta.origin, text),
    text,
    displayText,
    envelopeWrapped: true,
  };
  for (const key of [
    "runId",
    "attempt",
    "runLeaseToken",
    "runStartedAt",
    "finalAttempt",
    "cancel",
    "shutdown",
    "modelAccount",
    "privateSessionMessage",
    "sessionMessageDepth",
    "delegatingRunId",
    "swarm",
    "approval",
    "proactiveOpener",
    "redeliveryKey",
    "attachments",
    "inboundNotes",
    "priorTurns",
    "overheard",
    "detectContext",
    "detectOpener",
    "conversationHeader",
    "cronScript",
    "infrequentCron",
    "personaId",
  ] as const)
    delete request[key];
  if (!originalParent) request.addressed = false;
  if (peer) request.sessionMessageDepth = source.peerDepth;
  const prepared = deps.prepareRequest ? await deps.prepareRequest(request) : request;
  return { meta, prepared, ...(originalParent && initiatingRun ? { delegatingRunId: initiatingRun.id } : {}) };
}

async function wakeParent(
  deps: ParentMailDeps,
  parent: Session,
  turn: Awaited<ReturnType<typeof parentTurn>>,
  mailId: string,
  wake: ParentWake,
): Promise<"woken" | "busy" | "settled"> {
  const { meta, prepared } = turn;
  const existing = await deps.runs.getByDedupKey(wake.dedupKey);
  if (!(await deps.mailbox.unread(parent.id, mailId))) {
    if (existing?.status === "pending") await deps.runs.withdraw(existing.id, { unstartedOnly: true });
    return "settled";
  }
  if (existing && (existing.status === "done" || existing.status === "failed")) return "settled";
  if ((await deps.runs.inFlightForThread(parent.threadRef)).length) return "busy";
  const surfaceTools = meta.surfaceTools === true || requiresDelegation(prepared);
  await deps.runs.enqueue({
    sessionId: parent.threadRef,
    dedupKey: wake.dedupKey,
    request: {
      ...prepared,
      ...(surfaceTools ? { surfaceTools } : {}),
      ...(turn.delegatingRunId ? { delegatingRunId: turn.delegatingRunId } : {}),
      origin: sessionTurnOrigin(prepared.origin, wake.text),
      text: wake.text,
      displayText: wake.displayText,
    },
    maxAttempts: deps.maxAttempts,
  });
  return "woken";
}

async function mailParent(
  deps: ParentMailDeps,
  child: Session,
  parent: Session,
  turn: Awaited<ReturnType<typeof parentTurn>>,
  mail: ParentMail,
  wake: ParentWake | undefined,
): Promise<"woken" | "busy" | "settled"> {
  await deps.mailbox.send({
    ...mail,
    recipientId: parent.id,
    senderId: child.id,
    actor: turn.prepared.actor,
    ...(turn.prepared.botActor ? { botActor: true } : {}),
    createdAt: Date.now(),
  });
  if (!wake) return "settled";
  return wakeParent(deps, parent, turn, mail.id, wake);
}

export async function wakeOwnParent(
  deps: ParentMailDeps & { sessions: Pick<SessionStore, "get"> },
  senderId: string,
  parent: Session,
  source: ParentSource,
  mail: Pick<SessionMessage, "id" | "text">,
): Promise<"woken" | "busy" | "settled" | undefined> {
  const sender = await deps.sessions.get(senderId);
  if (!sender || sender.parentSessionId !== parent.id || !isSubagentThreadRef(sender.threadRef)) return undefined;
  const turn = await parentTurn(deps, sender, parent, source, mail.text, MESSAGE_DISPLAY);
  const marked: ParentMail = {
    ...mail,
    wake: true,
    ...(source.runId ? { senderRunId: source.runId } : {}),
    ...(source.delegatingRunId ? { delegatingRunId: source.delegatingRunId } : {}),
  };
  return mailParent(deps, sender, parent, turn, marked, messageWake(mail.id));
}

export async function wakePeer(
  deps: ParentMailDeps,
  sender: Session,
  recipient: Session,
  source: ParentSource & { peerDepth: number },
  mail: Pick<SessionMessage, "id" | "text">,
): Promise<"woken" | "busy" | "settled" | undefined> {
  if (!isPeerMessage(sender, recipient)) return undefined;
  const turn = await parentTurn(deps, sender, recipient, source, mail.text, PEER_DISPLAY);
  const marked: ParentMail = {
    ...mail,
    wake: true,
    peerDepth: source.peerDepth,
    ...(source.runId ? { senderRunId: source.runId } : {}),
  };
  return mailParent(deps, sender, recipient, turn, marked, messageWake(mail.id, true));
}

type UnreadMailDeps = ParentMailDeps & {
  sessions: Pick<SessionStore, "get" | "getByThread">;
  signals: Pick<RunSignalStore, "pending">;
  advisoryLock: AdvisoryLock;
};

export async function wakeForUnreadMail(
  deps: UnreadMailDeps,
  run: Run,
): Promise<"woken" | "busy" | "settled" | undefined> {
  if (run.result?.stopped && !sparesDescendants(run.result.stopScope)) return undefined;
  const parent = await deps.sessions.getByThread(run.sessionId);
  return parent ? wakeParentForMail(deps, parent) : undefined;
}

export async function sweepUnreadMailWakes(deps: UnreadMailDeps): Promise<void> {
  await claimThenBind(deps.mailbox.claimWakeTenants, async () => {
    for (let page = await deps.mailbox.awaitingWake(); page.length;) {
      for (const recipientId of new Set(page.map((message) => message.recipientId))) {
        const parent = await deps.sessions.get(recipientId);
        if (parent && !(await deps.runs.inFlightForThread(parent.threadRef)).length)
          await wakeParentForMail(deps, parent).catch(swallowAs("sessions: recover unread mail wake", undefined));
      }
      page = await deps.mailbox.awaitingWake(page.at(-1)?.id);
    }
  });
}

async function wakeParentForMail(
  deps: UnreadMailDeps,
  parent: Session,
): Promise<"woken" | "busy" | "settled" | undefined> {
  for (const message of await deps.mailbox.wakesFor(parent.id)) {
    const child = await deps.sessions.get(message.senderId);
    const peer = !!child && isPeerMessage(child, parent);
    const wake = messageWake(message.id, peer);
    const existing = await deps.runs.getByDedupKey(wake.dedupKey);
    const outcome =
      existing?.status === "done" ||
      existing?.status === "failed" ||
      !child ||
      (!peer && (child.parentSessionId !== parent.id || !isSubagentThreadRef(child.threadRef)))
        ? "settled"
        : await deps.advisoryLock.withLock("session-tree-admission", async () => {
            if (await runStopped(deps.runs, message.senderRunId ?? message.delegatingRunId)) return "settled";
            const source = {
              actor: message.actor,
              ...(message.botActor ? { botActor: true } : {}),
              ...(message.delegatingRunId ? { delegatingRunId: message.delegatingRunId } : {}),
              ...(peer ? { peerDepth: message.peerDepth ?? 1 } : {}),
            };
            const turn = await parentTurn(deps, child, parent, source, message.text, wake.displayText).catch(
              swallowAs("sessions: unread mail wake", undefined),
            );
            return turn ? wakeParent(deps, parent, turn, message.id, wake) : "settled";
          });
    if (outcome !== "settled") return outcome;
    await deps.mailbox.settle(parent.id, message.id);
  }
  return undefined;
}

type ReturnDeps = SubagentMailDeps & { sessions: Pick<SessionStore, "getMany">; runs: Pick<RunStore, "getMany"> };

async function returnSessions({ sessions, runs, mailbox }: ReturnDeps, pending: Run[]) {
  const [children, sources, unread] = await Promise.all([
    sessions.getMany({ ids: [], threadRefs: pending.map((run) => run.sessionId) }),
    runs.getMany([...new Set(pending.flatMap((r) => r.request.delegatingRunId ?? []))]),
    mailbox.unreadRecipients(pending.map((r) => `${RESULT_MAIL}${r.id}`)),
  ]);
  const byId = new Map(sources.map((r) => [r.id, r]));
  const ids = [...new Set(children.flatMap((s) => s.parentSessionId ?? []))];
  const parents = await sessions.getMany({ ids, threadRefs: [] });
  return {
    unread,
    runs: { ...runs, get: async (id: string) => byId.get(id) ?? runs.get?.(id) ?? null },
    children: new Map(children.map((s) => [s.threadRef, s])),
    parents: new Map(parents.map((s) => [s.id, s])),
  };
}

async function prepareReturn(deps: SubagentMailDeps, run: Run, quiet?: Awaited<ReturnType<typeof returnSessions>>) {
  if (!isSubagentThreadRef(run.sessionId) || run.request.privateSessionMessage) return;
  const stopped = !quiet && (await runStopped(deps.runs, run.id));
  const child = quiet ? quiet.children.get(run.sessionId) : await deps.sessions.getByThread(run.sessionId);
  if (!child?.parentSessionId || !child.spawnMeta) return;
  const parent = quiet ? quiet.parents.get(child.parentSessionId) : await deps.sessions.get(child.parentSessionId);
  if (!parent) return;
  const title = child.title?.trim() || child.id;
  const result = run.result;
  const failed = run.status === "failed" || result?.status === "failed";
  const ending = failed ? "failed" : "completed";
  const wake = {
    dedupKey: returnWakeKey(run.id),
    text: COMPLETION_WAKE,
    displayText: `Delegated task ${result?.stopped ? "stopped" : ending}`,
  };
  const turn = await parentTurn(
    quiet ? { ...deps, runs: quiet.runs } : deps,
    child,
    parent,
    run.request,
    wake.text,
    wake.displayText,
  );
  const { prepared } = turn;
  const sinceSeq = run.turnUserSeq ?? result?.sourceUserSeq;
  const quote =
    (result?.stopped || failed) && sinceSeq != null
      ? {
          sessionId: child.id,
          turnId: run.id,
          sinceSeq,
          readers: [...new Set([prepared.actor.id, ...prepared.conversation.audience.map((p) => p.id)])],
        }
      : undefined;
  return { child, parent, turn, quote, failed, wake, title, stopped, spawn: child.spawnMeta };
}

async function prepareReturns(deps: SubagentMailDeps, runs: Run[], quiet?: Awaited<ReturnType<typeof returnSessions>>) {
  const returns = new Map<string, Awaited<ReturnType<typeof prepareReturn>> | { error: unknown }>();
  for (const run of runs) {
    try {
      returns.set(run.id, await prepareReturn(deps, run, quiet));
    } catch (error) {
      returns.set(run.id, { error });
    }
  }
  const quotes = [...returns.values()].flatMap((entry) =>
    entry && "quote" in entry && entry.quote ? [entry.quote] : [],
  );
  const candidates = runs.flatMap((run) => {
    const entry = returns.get(run.id);
    if (!entry || "error" in entry || entry.failed || run.result?.stopped) return [];
    return [{ id: run.id, child: entry.child }];
  });
  const [messages, steered, state] = await Promise.all([
    deps.sessions.visibleTurnMessages(quotes),
    deps.signals?.steeredRuns(candidates.map((c) => c.id)),
    pendingState(
      deps,
      candidates.map((c) => c.child),
      quiet && candidates.length ? runs : [],
    ),
  ]);
  return { returns, messages, quiet, steered, ...state };
}

export async function deliverSubagentMail(
  deps: SubagentMailDeps,
  run: Run,
  batch?: Awaited<ReturnType<typeof prepareReturns>>,
): Promise<boolean> {
  const { returns, messages, quiet, steered, busy, recipients, count, note } =
    batch ?? (await prepareReturns(deps, [run]));
  const entry = returns.get(run.id);
  if (!entry) return true;
  if ("error" in entry) throw entry.error;
  const { child, parent, turn, failed, wake, title, stopped, spawn } = entry;
  const { meta } = turn;
  const result = run.result;
  const said = turnText(messages.get(run.id) ?? []);
  const resultId = `${RESULT_MAIL}${run.id}`;
  const waiting =
    result?.stopped ||
    failed ||
    (quiet ? quiet.unread.get(resultId) === parent.id : await deps.mailbox.unread(parent.id, resultId))
      ? 0
      : count(child, finalWakeMonitorId(run.request.idempotencyKey));
  const { kind, body } = mailOf(run, failed, said, waiting);
  const retired =
    (kind === "final_answer" || kind === "no_reply") &&
    !spawn.persistent &&
    !steered?.has(run.id) &&
    !busy.has(child.threadRef) &&
    !recipients.has(child.id);
  const text = renderSubagentMail({
    title,
    sessionId: child.id,
    kind,
    retired,
    body:
      body.length > 16_000 ? `${body.slice(0, 16_000)}\n[truncated; read the child session for the full result]` : body,
    ...(result?.stopped && result.stopScope ? { stopScope: result.stopScope } : {}),
  });
  if (result?.attachments?.length && deps.deliveries && !result.stopped) {
    const delivery = deliveryCandidatesFor(meta, parent.scopeId);
    const candidate = delivery.candidates.find((item) => item.key === delivery.defaultKey);
    const destination =
      candidate ??
      (meta.origin?.kind === "automation" ? meta.origin.destination : undefined) ??
      principalDestination(meta.actor.id, meta.actor.id);
    await deps.deliveries.enqueue({
      destination,
      text: "",
      attachments: result.attachments,
      idempotencyKey: `subagent-files:${run.id}`,
      provenance: {
        trigger: "subagent",
        surface: meta.surface ?? "unknown",
        fireKey: `subagent-files:${run.id}`,
        sourceScopeId: child.scopeId,
        sourceThreadRef: child.threadRef,
        sourceSessionId: child.id,
      },
    });
  }
  const mail = {
    id: kind === "in_progress" ? `subagent-progress-${run.id}` : resultId,
    text,
    ...(kind === "in_progress" ? {} : { resultOf: run.id }),
  };
  const wakes =
    !quiet &&
    kind !== "in_progress" &&
    (!stopped ||
      (stopped === "self" && result?.stopped === true && ["tree", "session"].includes(result.stopScope ?? "tree")));
  const outcome = await mailParent(deps, child, parent, turn, mail, wakes ? wake : undefined);
  recipients.add(parent.id);
  if (mail.resultOf) note(parent.id, child.threadRef, wake.dedupKey, run.id);
  if (retired) await deps.sessions.setSpawnMeta(child.id, { ...spawn, retired: true });
  return outcome === "settled";
}

export async function returnSubagentRun(
  deps: SubagentMailDeps & { runs: Pick<RunStore, "markReturned" | "deferReturn"> },
  run: Run,
  batch?: ReturnType<typeof prepareReturns>,
): Promise<void> {
  try {
    if (await deliverSubagentMail(deps, run, await batch)) await deps.runs.markReturned(run.id);
  } catch (error) {
    await deps.runs.deferReturn(run.id, 60_000);
    throw error;
  }
}

export async function settleTreeWakes(
  deps: ReturnDeps & {
    runs: Pick<RunStore, "pendingReturns" | "markReturned" | "deferReturn">;
  },
  tree: readonly Pick<Session, "id" | "threadRef">[],
  botRunsOnly = false,
): Promise<void> {
  for (const message of await deps.mailbox.wakesFor(...tree.map((session) => session.id)))
    if (!botRunsOnly || message.botActor) await deps.mailbox.settle(message.recipientId, message.id);
  const threadRefs = tree.map((session) => session.threadRef);
  const pending = (await deps.runs.pendingReturns(Number.MAX_SAFE_INTEGER, "", threadRefs)).filter(
    (run) => !botRunsOnly || run.request.botActor,
  );
  if (!pending.length) return;
  const batch = returnSessions(deps, pending).then((quiet) => prepareReturns(deps, pending, quiet));
  for (const run of pending)
    await returnSubagentRun(deps, run, batch).catch(swallowAs("sessions: settle tree return", undefined));
}

function turnText(items: readonly Item[]): string | undefined {
  for (const item of items.toReversed()) {
    if (item.kind !== "AgentMessage" || item.variant === "files_delivered") continue;
    const text = proseText(item)?.trim();
    if (text) return text;
  }
  return undefined;
}

export function mailOf(
  run: Run,
  failed: boolean,
  said: string | undefined,
  waiting: number,
): { kind: SubagentMailKind; body: string } {
  const result = run.result;
  if (result?.stopped) return { kind: "stopped", body: said ?? "It stopped before saying anything." };
  if (failed) {
    const reason = snippet(result?.reason ?? "the turn failed", MAIL_ERROR_CAP);
    return { kind: "errored", body: said ? `${reason}\n\nLast output before the failure:\n${said}` : reason };
  }
  if (result?.pendingApprovals?.length || result?.status === "pending_approval")
    return {
      kind: "awaiting_input",
      body: snippet(
        result.pendingApprovals?.map((a) => a.command).join("; ") ?? "a command needs human approval",
        MAIL_ERROR_CAP,
      ),
    };
  if (result?.status === "refused")
    return { kind: "refused", body: snippet(result.reason ?? "the turn was refused", MAIL_ERROR_CAP) };
  const files = result?.attachments?.map((file) => file.name) ?? [];
  const reply = result?.reply?.trim() || (files.length ? `Produced ${files.join(", ")}.` : "");
  if (waiting) {
    const note = `Still waiting on ${waiting} subagent${waiting === 1 ? "" : "s"} or watched background job${waiting === 1 ? "" : "s"}.`;
    return { kind: "in_progress", body: reply ? `${reply}\n\n${note}` : note };
  }
  if (result?.status === "ok" && reply) return { kind: "final_answer", body: reply };
  return { kind: "no_reply", body: "completed without sending a reply." };
}
