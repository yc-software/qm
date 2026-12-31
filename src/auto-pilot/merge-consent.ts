import type { PullEvidence, ReviewedTarget } from "./merge-gate.ts";
import { brokerRun, liveBrokerRun, brokerChatRun, originalChatReply, openingChatRun } from "./broker-chat-run.ts";
import { requestEvidence, pullIdentity } from "./merge-context.ts";
import { pullRef } from "./pull-watch.ts";
import { heldElsewhere, upFrontRequest, type NoUpFrontApproval } from "./merge-opened.ts";
import { settleApproval, type Approval, type Consent, type MergeReplies, type Refusal } from "./merge-submission.ts";
import { chatJudge, describeMerge, type Recorded } from "./merge-judge.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { chatBefore, followUps, unverifiedSender, type ChatSignals } from "./merge-chat.ts";
import type { Tenant } from "../tenants/context.ts";
import type { ApprovalRule, MergeQuestionStore } from "./merge-questions.ts";
import { delegatedAuthorization, sessionTreeRoot } from "../sessions/session-syscalls.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

export const refusalStatus = ({ refusal }: Refusal) => (refusal.error === "consent_used" ? 409 : 403);

type ChatDeps = {
  questions: MergeQuestionStore;
  signals: ChatSignals;
  runs: Pick<RunStore, "get">;
  sessions: Pick<SessionStore, "get" | "getByThread" | "getItems">;
  ask?: AskReviewer;
  questionOnly?: boolean;
  pull: PullEvidence | undefined;
  watch?: { threadRef?: string | undefined; hold?: string };
  lowRisk?: true;
};

export async function chatMergeConsent(
  tenant: Tenant,
  deps: ChatDeps,
  claims: Pick<CapabilityClaims, "actorId" | "chatReplyRunId" | "runId" | "runLeaseToken" | "threadRef" | "exp">,
  target: ReviewedTarget,
): Promise<Consent> {
  const refusal = (reason: string, recorded: boolean) => ({
    refusal: {
      error: recorded ? "merge_consent_required" : "auto_pilot_merge_held",
      pullRequest: describeMerge(target),
      reason,
      message: recorded
        ? `Explain any change or uncertainty in the reason and ask whether to merge ${pullRef(target)} including routine fixes once reviewed and green. Include its full reference or link. End the turn. On reply, recheck the gates and PUT the latest reviewed head.`
        : `Leave the PR open: ${reason}.`,
    },
  });
  const refuse = (reason: string, cause = reason): Refusal => ({ ...refusal(reason, false), cause });
  const rule: ApprovalRule = { live: !deps.lowRisk || !!deps.watch, spend: !deps.lowRisk };
  const liveRun = () => (rule.live ? liveBrokerRun : brokerRun)(deps.runs, claims);
  const run = await liveRun();
  if (!run) return refuse("this turn's run is no longer live");
  const question = (id: string, threadRef: string) => ({
    key: `chat-pr-question:${id}`,
    threadRef,
    actorId: claims.actorId,
  });
  const askAgain = async (reason: string, source = run, disclosure?: string) => {
    const next = { ...question(source.id, source.sessionId), ...target, ...(disclosure ? { disclosure } : {}) };
    if (!(await deps.questions.record(tenant, next, deps.questionOnly)))
      return refuse(
        `${reason}; do not ask about this PR on this turn. Use mergeStatusFor to list PRs and prepare just one merge question.`,
      );
    return refusal(reason, true);
  };
  const ask = deps.ask;
  if (!ask) return refuse("no model is configured to read the reply");
  const validContinuation = (live: Run, original: Run) =>
    !live.request.approval || (live.request.approval.approved && original.sessionId === live.sessionId);
  const used = (reason: string, { disclosure }: Recorded, source?: Run) =>
    deps.questionOnly
      ? askAgain(reason, source, disclosure)
      : { refusal: { error: "consent_used", reason, message: `Ask again before merging: ${reason}.` } };
  const withdrawStopped = (replied: Run, recorded: Recorded, reason: string) =>
    deps.questions.withdraw(tenant, replied.id, recorded, { reason });
  const settle = (
    approval: Omit<Approval, "current"> & { original: (live: Run) => Promise<Run | null | undefined> },
  ) => {
    const current = async () => {
      const live = await liveRun();
      if (!live) return { why: "the turn stopped or its lease changed before submission" };
      const original = await approval.original(live);
      if (!original) return { why: "the original reply changed" };
      if (!approval.opened && !validContinuation(live, original))
        return { why: "the continuation expired before submission" };
      return { live, original };
    };
    const elsewhere = approval.opened && approval.elsewhere;
    const replies: MergeReplies = {
      refuse,
      used,
      askAgain: async (reason, source, disclosure) =>
        elsewhere ? refuse(reason) : askAgain(reason, source, disclosure),
    };
    return settleApproval(tenant, { ...deps, ask }, claims, run, rule, { ...approval, current }, target, replies);
  };
  const conversation = async (live: Run) => {
    if (deps.watch) return deps.watch.threadRef;
    if (deps.lowRisk) {
      const session = await deps.sessions.getByThread(live.sessionId);
      return session && (await sessionTreeRoot(deps.sessions, session)).threadRef;
    }
    return claims.chatReplyRunId && (await openingChatRun(deps, live, claims.chatReplyRunId))?.sessionId;
  };
  const fromOpened = async (): Promise<Consent | NoUpFrontApproval> => {
    if (deps.watch?.hold && !deps.questionOnly) return refuse(deps.watch.hold);
    if (deps.watch && rule.spend && run.request.surface !== "cron")
      return refuse("only the scheduled check itself may use an approval given with the request");
    const threadRef = await conversation(run);
    if (!threadRef && !deps.lowRisk) return { why: "this turn does not answer the person's own message", absent: true };
    const opened = await upFrontRequest(
      tenant,
      { ...deps, ask, rule, headBranch: deps.pull?.headBranch },
      threadRef,
      claims.actorId,
      target,
    );
    if ("why" in opened) return opened.unread ? refuse(opened.why) : opened;
    const { elsewhere, recorded, replied, chat } = opened;
    const initial = await followUps(tenant, deps, chat, run, replied);
    if ("why" in initial) {
      if (initial.stopped) await withdrawStopped(replied, recorded, initial.why);
      if (elsewhere) return { why: heldElsewhere(target, initial.why, replied.id) };
      return initial.running
        ? refuse(initial.why)
        : { why: initial.why, disclosure: initial.stopped ? initial.why : undefined };
    }
    const settled = await settle({
      ...opened,
      initial,
      opened: true,
      original: async (live) => ((await conversation(live)) === threadRef ? deps.runs.get(replied.id) : null),
    });
    if (!elsewhere) return settled;
    const held = ({ cause, refusal }: Refusal) => heldElsewhere(target, cause ?? refusal.error, replied.id);
    if ("refusal" in settled) return { why: held(settled) };
    return {
      consent: async (...asked) => {
        const outcome = await settled.consent(...asked);
        if (outcome === true) return { absent: "another conversation opened this PR" };
        return "absent" in outcome ? outcome : refuse(held(outcome));
      },
    };
  };
  const first = deps.lowRisk || !claims.chatReplyRunId ? await fromOpened() : undefined;
  if (first && !("why" in first)) return first;
  if (first?.absent && deps.lowRisk) return { consent: async () => ({ absent: first.why }) };
  if (!claims.chatReplyRunId) return askAgain(first!.why, run, first!.disclosure);
  const replyId = claims.chatReplyRunId;
  const replyFor = (live: Run) => originalChatReply(deps.runs, live, replyId);
  const replied = await replyFor(run);
  if (!replied) return refuse("the original turn no longer answers the person's own message");
  if (!validContinuation(run, replied)) return askAgain("the original reply is no longer valid for this continuation");
  const source = run.sessionId === replied.sessionId ? run : replied;
  const before = await chatBefore(deps.sessions, replied);
  if (before.why !== undefined) return askAgain(before.why, source);
  const asker = before.questionRunId ? await deps.runs.get(before.questionRunId) : null;
  const chat = { ...before, askedAt: asker?.createdAt ?? before.everyone[0]?.at ?? replied.createdAt };
  const matches = (id: string) => deps.questions.matches(tenant, question(id, replied.sessionId), replied.createdAt);
  let questionId = chat.questionRunId;
  let proposal = questionId ? await matches(questionId) : null;
  if (proposal === null && chat.questionRunId) {
    if (asker?.sessionId === replied.sessionId && asker.request.actor.id === claims.actorId) {
      const parent = await delegatedAuthorization(asker.request, deps);
      if (parent?.chatReplyRunId && !parent.readOnly) {
        questionId = parent.chatReplyRunId;
        proposal = await matches(questionId);
      }
    }
  }
  if (typeof proposal === "string") {
    const given = await fromOpened();
    return "why" in given ? askAgain(proposal, source, given.disclosure) : given;
  }
  const matched = proposal && pullIdentity(proposal) === pullIdentity(target) ? proposal : null;
  if (deps.questionOnly && matched && run.id !== replied.id)
    return refuse("a continuation cannot prepare another question for this reply");
  const upFront = matched ? undefined : (first ?? (await fromOpened()));
  if (upFront && !("why" in upFront)) return upFront;
  if (await unverifiedSender(tenant, deps.signals, chat.unnamed))
    return askAgain("an earlier message has no verified sender", source);
  const delegated = !matched && run.sessionId !== replied.sessionId && !!run.request.delegatingRunId;
  if (delegated && !(await brokerChatRun(deps, run, replyId)))
    return refuse("the delegated request does not trace to the person");
  const direct = matched
    ? null
    : await requestEvidence(
        tenant,
        deps.questions,
        chat,
        questionId,
        run.id === replied.id || delegated ? undefined : run.createdAt,
        replied,
        target,
      );
  if (typeof direct === "string")
    return askAgain(
      upFront?.absent ? `${upFront.why}; ${direct}` : (upFront?.why ?? direct),
      source,
      upFront?.disclosure,
    );
  const recorded = matched ?? direct!.recorded;
  const prior = await deps.questions.spent(tenant, replied.id, recorded);
  if (prior) return used(prior, recorded, source);
  const initial = await followUps(tenant, deps, chat, run, replied);
  if ("why" in initial) return refuse(initial.why);
  const judge = chatJudge(tenant, deps.questions, ask, target, chat, replied, proposal);
  const decision = await judge("");
  if (!decision.consent) return refuse(decision.reason);
  if (direct && decision.consent === "ask") return askAgain(decision.reason, source);
  return settle({
    recorded,
    replied,
    chat,
    judge,
    initial,
    source,
    ...(decision.consent === "ask"
      ? { concerns: [...(recorded.disclosure ? [recorded.disclosure] : []), decision.reason] }
      : {}),
    save: direct?.save,
    original: async (live) => (delegated ? ((await brokerChatRun(deps, live, replyId)) ?? null) : replyFor(live)),
  });
}
