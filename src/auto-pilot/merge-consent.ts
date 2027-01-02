import type { ChangesAt, ReviewedTarget } from "./merge-gate.ts";
import { liveBrokerRun, brokerChatRun, originalChatReply } from "./broker-chat-run.ts";
import { requestEvidence, pullIdentity } from "./merge-context.ts";
import { upFrontRequest } from "./merge-opened.ts";
import { pullRef } from "./pull-watch.ts";
import { settleApproval, type ConsentCheck, type Refusal } from "./merge-submission.ts";
import { chatJudge, describeMerge } from "./merge-judge.ts";
import { ReviewTooLarge, type AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { chatBefore, followUps, unverifiedSender, type ChatSignals } from "./merge-chat.ts";
import type { Tenant } from "../tenants/context.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { delegatedAuthorization } from "../sessions/session-syscalls.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { WatchWrite } from "../cron/watch.ts";
import type { watchAsker } from "./watch-submission.ts";

export type { ConsentCheck };
export const refusalStatus = ({ refusal }: Refusal) => (refusal.error === "consent_used" ? 409 : 403);

export async function chatMergeConsent(
  tenant: Tenant,
  deps: {
    questions: MergeQuestionStore;
    signals: ChatSignals;
    questionOnly: boolean;
    changesAt: ChangesAt | undefined;
    runs: Pick<RunStore, "get">;
    sessions: Pick<SessionStore, "get" | "getByThread" | "getItems">;
    ask?: AskReviewer;
    watch?: (run: Run, mode?: WatchWrite) => ReturnType<typeof watchAsker>;
  },
  claims: Pick<CapabilityClaims, "actorId" | "chatReplyRunId" | "runId" | "runLeaseToken" | "threadRef" | "exp">,
  target: ReviewedTarget,
): Promise<{ consent: ConsentCheck } | Refusal> {
  const refuse = (reason: string, recorded = false) => ({
    refusal: {
      error: recorded ? "merge_consent_required" : "auto_pilot_merge_held",
      pullRequest: describeMerge(target),
      reason,
      message: recorded
        ? `Explain any change or uncertainty in the reason and ask whether to merge ${pullRef(target)} including routine fixes once reviewed and green. Include its full reference or link. End the turn. On reply, recheck the gates and PUT the latest reviewed head.`
        : `Leave the PR open: ${reason}.`,
    },
  });
  const liveRun = () => liveBrokerRun(deps.runs, claims);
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
    return refuse(reason, true);
  };
  const ask = deps.ask;
  if (!ask) return refuse("no model is configured to read the reply");
  const replyId = claims.chatReplyRunId;
  const replyFor = async (live: Run) => (replyId ? originalChatReply(deps.runs, live, replyId) : undefined);
  const validContinuation = (live: Run, original: Run) =>
    !live.request.approval || (live.request.approval.approved && original.sessionId === live.sessionId);
  const replied = await replyFor(run);
  if (replyId && !replied) return refuse("the original turn no longer answers the person's own message");
  if (replied && !validContinuation(run, replied))
    return askAgain("the original reply is no longer valid for this continuation");
  const source = !replied || run.sessionId === replied.sessionId ? run : replied;
  const spentBy = async (
    { id }: Run,
    recorded: Parameters<typeof deps.questions.spent>[2] & { disclosure?: string },
  ) => {
    const state = await deps.questions.spent(tenant, id, recorded);
    if (!state) return;
    const reason =
      state.withdrawn === undefined
        ? "this reply already approved a merge"
        : "another message may have withdrawn or changed this approval";
    if (deps.questionOnly) return askAgain(reason, source, recorded.disclosure);
    return { refusal: { error: "consent_used", reason, message: `Ask again before merging: ${reason}.` } };
  };
  const current = async (original: (live: Run) => Promise<Run | string | null | undefined>) => {
    const live = await liveRun();
    if (!live) return { why: "the turn stopped or its lease changed before submission" };
    const answered = await original(live);
    if (!answered) return { why: "the original reply changed" };
    if (typeof answered === "string") return { why: answered };
    if (!validContinuation(live, answered)) return { why: "the continuation expired before submission" };
    return { live, original: answered };
  };
  const deadline = claims.exp || run.leaseExpiresAt!;
  const settle = (approval: Omit<Parameters<typeof settleApproval>[2], "refuse" | "askAgain" | "spent">) =>
    settleApproval(
      tenant,
      { ...deps, ask },
      {
        ...approval,
        refuse,
        askAgain: (disclosure) => askAgain(disclosure, source, disclosure),
        spent: () => spentBy(approval.replied, approval.recorded),
      },
      run,
      target,
      deadline,
    );
  const inChat = async (live: Run) => {
    const answered = await replyFor(live);
    if (live.sessionId !== answered?.sessionId || (live.id !== replyId && !live.request.approval?.approved)) return;
    return { threadRef: answered.sessionId, actorId: answered.request.actor.id };
  };
  const fromOpened = async (
    askedBy: (live: Run, mode?: WatchWrite) => ReturnType<typeof inChat | typeof watchAsker>,
  ) => {
    const asker = await askedBy(run);
    if (!asker) return;
    if (typeof asker === "string") return { why: asker, disclosure: undefined, held: true };
    const tooLong = (error: unknown) => {
      if (!(error instanceof ReviewTooLarge)) throw error;
      return { why: `this could not be checked against the request: ${error.message}`, disclosure: undefined };
    };
    const opened = await upFrontRequest(tenant, { ...deps, ask }, run, asker, target, deadline).catch(tooLong);
    if (!opened || "why" in opened) return opened;
    return settle({
      ...opened,
      concerns: [],
      current: (mode) =>
        current(async (live) => {
          const still = await askedBy(live, mode);
          return still && typeof still !== "string" ? deps.runs.get(opened.replied.id) : still;
        }),
    }).catch(tooLong);
  };
  if (!replyId || !replied) {
    const given = deps.watch && (await fromOpened(deps.watch));
    if (given && !("why" in given)) return given;
    if (given && "held" in given && given.held) return refuse(given.why);
    return askAgain(given?.why ?? "this turn does not answer the person's own message", source, given?.disclosure);
  }
  const before = await chatBefore(deps.sessions, replied);
  if (before.why !== undefined) {
    const given = await fromOpened(inChat);
    if (given && !("why" in given)) return given;
    return askAgain(given?.why ?? before.why, source, given?.disclosure);
  }
  if (await unverifiedSender(tenant, deps.signals, before.unnamed))
    return askAgain("an earlier message has no verified sender", source);
  const asker = before.questionRunId ? await deps.runs.get(before.questionRunId) : null;
  const chat = { ...before, askedAt: asker?.createdAt ?? before.everyone[0]!.at };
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
  if (typeof proposal === "string") return askAgain(proposal, source);
  const matched = proposal && pullIdentity(proposal) === pullIdentity(target) ? proposal : null;
  if (deps.questionOnly && matched && run.id !== replied.id)
    return refuse("a continuation cannot prepare another question for this reply");
  const delegated = !matched && run.sessionId !== replied.sessionId && !!run.request.delegatingRunId;
  if (delegated && !(await brokerChatRun(deps, run, replyId)))
    return refuse("the delegated request does not trace to the person");
  const upFront = matched ? undefined : await fromOpened(inChat);
  if (upFront && !("why" in upFront)) return upFront;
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
  if (typeof direct === "string") return askAgain(upFront?.why ?? direct, source, upFront?.disclosure);
  const recorded = matched ?? direct!.recorded;
  const prior = await spentBy(replied, recorded);
  if (prior) return prior;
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
    concerns:
      decision.consent === "ask" ? [...(recorded.disclosure ? [recorded.disclosure] : []), decision.reason] : [],
    save: direct?.save,
    current: () => current((live) => (delegated ? brokerChatRun(deps, live, replyId) : replyFor(live))),
  });
}
