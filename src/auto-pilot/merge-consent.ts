import { isDeepStrictEqual } from "node:util";
import type { ChangesAt, ReviewedTarget } from "./merge-gate.ts";
import { liveBrokerRun, brokerChatRun, originalChatReply } from "./broker-chat-run.ts";
import { requestEvidence, pullIdentity } from "./merge-context.ts";
import { pullRef } from "./pull-watch.ts";
import { compareRevisions } from "./revision-evidence.ts";
import { describeMerge, judgeMergeConsent } from "./merge-judge.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { chatBefore, followUps, holdViews, unverifiedSender, type ChatSignals } from "./merge-chat.ts";
import type { Tenant } from "../tenants/context.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { delegatedAuthorization } from "../sessions/session-syscalls.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

type Refusal = { refusal: { error: string; message: string } };
export const refusalStatus = ({ refusal }: Refusal) => (refusal.error === "consent_used" ? 409 : 403);
export type ConsentCheck = (current: ReviewedTarget) => Promise<true | Refusal>;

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
  if (!claims.chatReplyRunId) return askAgain("this turn does not answer the person's own message");
  const replyId = claims.chatReplyRunId;
  const replyFor = (live: Run) => originalChatReply(deps.runs, live, replyId);
  const validContinuation = (live: Run, original: Run) =>
    !live.request.approval || (live.request.approval.approved && original.sessionId === live.sessionId);
  const replied = await replyFor(run);
  if (!replied) return refuse("the original turn no longer answers the person's own message");
  if (!validContinuation(run, replied)) return askAgain("the original reply is no longer valid for this continuation");
  const source = run.sessionId === replied.sessionId ? run : replied;
  const chat = await chatBefore(deps.sessions, replied);
  if (chat.why) return askAgain(chat.why, source);
  if (await unverifiedSender(tenant, deps.signals, chat.unnamed))
    return askAgain("an earlier message has no verified sender", source);
  const asker = chat.questionRunId ? await deps.runs.get(chat.questionRunId) : null;
  const askedAt = asker?.createdAt ?? chat.everyone[0]!.at;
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
  if (typeof direct === "string") return askAgain(direct, source);
  const recorded = matched ?? direct!.recorded;
  const spent = async () => {
    const state = await deps.questions.spent(tenant, replyId, recorded);
    if (!state) return;
    const reason =
      state === "withdrawn"
        ? "another message may have withdrawn or changed this approval"
        : "this reply already approved a merge";
    if (deps.questionOnly) return askAgain(reason, source, recorded.disclosure);
    return { refusal: { error: "consent_used", reason, message: `Ask again before merging: ${reason}.` } };
  };
  const prior = await spent();
  if (prior) return prior;
  const initial = await followUps(tenant, deps, chat, run, replied, undefined, askedAt);
  if ("why" in initial) return refuse(initial.why);
  const reply = initial.evidence[0]!.text;
  const started = Date.now();
  const hours = (at: number) => Math.floor((started - at) / 3_600_000);

  const questionAge = hours(proposal?.at ?? replied.createdAt);
  const context = {
    scope: (resolve: () => Promise<Record<string, unknown>>, evidence: string, age: number) =>
      deps.questions.scope(tenant, replied, chat.questionRunId, proposal, chat.text, evidence, age, resolve),
    age: hours(replied.createdAt),
    question: proposal,
    questionAge,
  };
  const judge = (before: string, pending: string) => judgeMergeConsent(ask, target, before, reply, context, pending);
  const decision = await judge(chat.text, "");
  if (!decision.consent) return refuse(decision.reason);
  if (direct && decision.consent === "ask") return askAgain(decision.reason, source);
  const snapshot = async () => {
    const live = await liveRun();
    if (!live) return { why: "the turn stopped or its lease changed before submission" };
    const original = delegated ? ((await brokerChatRun(deps, live, replyId)) ?? null) : await replyFor(live);
    if (
      !original ||
      original.sessionId !== replied.sessionId ||
      original.turnUserSeq !== replied.turnUserSeq ||
      original.createdAt !== replied.createdAt ||
      !isDeepStrictEqual(original.request, replied.request)
    )
      return { why: "the original reply changed" };
    if (!validContinuation(live, original)) return { why: "the continuation expired before submission" };
    return followUps(tenant, deps, chat, live, original, undefined, askedAt);
  };
  const concerns = new Set<string>();
  if (decision.consent === "ask") {
    if (recorded.disclosure) concerns.add(recorded.disclosure);
    concerns.add(decision.reason);
  }
  const followUpHold = async (update: Parameters<typeof holdViews>[2]) => {
    for (const view of await holdViews(deps.sessions, chat, update)) {
      const pending = await judge(view.chat, view.pending);
      if (pending.consent === true) continue;
      if (!pending.withdrawal) return refuse(pending.reason);
      await deps.questions.withdraw(tenant, replyId, recorded, pending.withdrawal);
      return (await spent()) ?? refuse(pending.reason);
    }
  };
  const held = await followUpHold(initial);
  if (held) return held;
  if (direct && !(await direct.save())) return refuse(`conflicting request for ${describeMerge(target)}`);
  if (deps.questionOnly && !concerns.size)
    return {
      refusal: {
        error: "merge_request_recorded",
        message: `The person already requested ${pullRef(target)}. No merge attempted. Once green, submit the latest reviewed head without asking again.`,
      },
    };
  const deadline = claims.exp || run.leaseExpiresAt!;
  if (recorded.sha !== target.sha || recorded.from !== target.from) {
    if (!deps.changesAt) return refuse("cannot compare the reviewed revisions");
    const result = await compareRevisions(deps.changesAt, recorded, target, ask, `${chat.text}\n${reply}`, deadline);
    if (result !== true) {
      if ("hold" in result) return refuse(result.hold);
      concerns.add(result.why);
    }
  }
  if (concerns.size) {
    const disclosure = [...concerns].join("\n");
    return askAgain(disclosure, source, disclosure);
  }
  const consent: ConsentCheck = async (current) => {
    if (!isDeepStrictEqual(current, target)) return refuse("the reviewed range changed before submission");
    let verified = initial.evidence;
    while (Date.now() < deadline) {
      const latest = await snapshot();
      if ("why" in latest) return refuse(latest.why);
      let i = 0;
      for (const prior of verified) {
        while (i < latest.evidence.length && latest.evidence[i]!.id !== prior.id) i++;
        const current = latest.evidence[i++];
        if (
          !current ||
          current.text !== prior.text ||
          current.from !== prior.from ||
          (prior.confirmed && !current.confirmed)
        )
          return refuse("the recorded approval changed");
      }
      if (Date.now() >= deadline) break;
      if (latest.evidence.length === verified.length) {
        const claim = await deps.questions.claim(
          tenant,
          recorded,
          run,
          replied,
          latest.inputs,
          latest.lastUserItem,
          latest.completed,
          askedAt,
          latest.boundary,
        );
        if (claim === "expired") return refuse("the merge question or lease expired or changed before submission");
        if (claim === "claimed") return true;
        if (claim === "changed") {
          verified = latest.evidence;
          continue;
        }
        return (await spent()) ?? refuse("the approval record disappeared before submission");
      }
      const held = await followUpHold(latest);
      if (held) return held;
      verified = latest.evidence;
    }
    return refuse("the submission capability or initial lease elapsed while checking replies");
  };
  return { consent };
}
