import { isDeepStrictEqual } from "node:util";
import { errorCategory, swallow } from "../util/errors.ts";
import type { ApprovalPolicy } from "./approval-policy.ts";
import { pullRef, sameRange, type ChangesAt, type ReviewedTarget } from "./merge-gate.ts";
import { delegationBatch, liveBrokerRun, originalChatReply } from "./broker-chat-run.ts";
import { questionKey, readExchange, requestEvidence } from "./merge-context.ts";
import { describeMerge, MergeDecisionError } from "./merge-intent.ts";
import { compareRevisions } from "./revision-evidence.ts";
import type { MergeReviewers } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { hasChatAttachments, recordedReply, historyWindow, interruptedReply } from "./merge-chat.ts";
import { currentInstruction, followUps, type ChatSignals } from "./merge-instruction.ts";
import type { Tenant } from "../tenants/context.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

type Refusal = { refusal: { error: string; message: string } };
export type ConsentCheck = (current: ReviewedTarget) => Promise<true | Refusal>;

function sameReply(current: Run | null | undefined, original: Run): current is Run {
  return (
    current?.id === original.id &&
    current.sessionId === original.sessionId &&
    current.turnUserSeq === original.turnUserSeq &&
    current.createdAt === original.createdAt &&
    isDeepStrictEqual(current.request, original.request)
  );
}

export async function chatMergeConsent(
  tenant: Tenant,
  deps: {
    questions: MergeQuestionStore;
    reviews: Parameters<typeof readExchange>[1]["reviews"];
    policyFor: (repo: string) => Promise<ApprovalPolicy>;
    signals: ChatSignals;
    questionOnly: boolean;
    changesAt: ChangesAt | undefined;
    runs: Pick<RunStore, "get" | "delegationRuns">;
    sessions: Pick<SessionStore, "get" | "getMany" | "getByThread" | "getItems">;
    ask?: MergeReviewers;
  },
  claims: Pick<CapabilityClaims, "actorId" | "chatReplyRunId" | "runId" | "runLeaseToken" | "threadRef" | "exp">,
  target: ReviewedTarget,
  disconnect?: AbortSignal,
): Promise<{ consent: ConsentCheck } | Refusal> {
  const refuse = (reason: string, recorded = false) => ({
    refusal: {
      error: recorded ? "merge_consent_required" : "auto_pilot_merge_held",
      pullRequest: describeMerge(target),
      reason,
      message: recorded
        ? `Explain any change or uncertainty in the reason and ask whether to merge ${pullRef(target)} including routine fixes once reviewed and green. Include its GitHub link. End the turn. On reply, recheck the gates and PUT the latest reviewed head.`
        : `Leave the PR open: ${reason}.`,
    },
  });
  const failed = (stage: string) => (error: unknown) => {
    swallow(`auto-pilot: ${stage}`, error);
    const why = error instanceof MergeDecisionError ? error.message : errorCategory(error);
    return refuse(`QM could not verify ${stage}: ${why}`);
  };
  const liveRun = () => liveBrokerRun(deps.runs, claims);
  const run = await liveRun();
  if (!run) return refuse("this turn's run is no longer live");
  const question = (source: Run) => ({
    key: questionKey(source.id),
    threadRef: source.sessionId,
    actorId: claims.actorId,
    ...target,
  });
  const askAgain = async (reason: string, source = run, disclosure?: string) => {
    const next = { ...question(source), ...(disclosure ? { disclosure } : {}) };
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
  if (replied.request.chatDelivery !== "original")
    return refuse(
      replied.request.chatDelivery === "signal-replay"
        ? "a replayed message cannot authorize a merge"
        : "the original delivery cannot be verified; ask the person to send a fresh message naming the intended PR and action",
    );
  if (!validContinuation(run, replied)) return askAgain("the original reply is no longer valid for this continuation");
  const source = run.sessionId === replied.sessionId ? run : replied;
  const delegated = run.sessionId !== replied.sessionId && !!run.request.delegatingRunId;
  const deadline = Math.min(run.leaseExpiresAt!, claims.exp || Infinity);
  const window = historyWindow(deadline, disconnect);
  const refresh = async (live: Run) =>
    delegated
      ? (await delegationBatch(tenant, deps, [live.id], deadline, window.signal)).submission(live, replyId)
      : replyFor(live);
  if (delegated && !(await refresh(run))) return refuse("the delegated request does not trace to the person");
  const start = await recordedReply(tenant, deps.sessions, replied, window);
  if (start.why) return refuse(start.why);
  if (replied.request.attachments?.length || hasChatAttachments(start.reply))
    return refuse("the merge reply includes attachments");
  const initial = await followUps(tenant, deps, start, run, replied, window);
  if ("why" in initial) return refuse(initial.why);
  const message = currentInstruction(start, run, replied, initial);
  const exchange = await readExchange(tenant, deps, ask, replied, message, target, deadline, window.signal).catch(
    failed("merge evidence"),
  );
  if ("refusal" in exchange) return exchange;
  if (!exchange.ok) return refuse(exchange.why);
  const { evidence, intent, binding } = exchange;
  const ref = pullRef(target).toLowerCase();
  const missing = "no verified status for this person, conversation and PR";
  if (!binding && !deps.questionOnly) {
    await deps.questions.invalidateConflict(tenant, question(source));
    return refuse(missing);
  }
  if (deps.questionOnly && binding?.proposal && run.id !== replied.id)
    return refuse("a continuation cannot prepare another question for this reply");
  const decision = await intent.resolve().catch(failed("merge intent"));
  if ("refusal" in decision) return decision;
  if ("hold" in decision) return refuse(decision.hold);
  const requested = "requested" in decision ? decision.requested : undefined;
  if (requested && !requested.has(ref)) return refuse(`${pullRef(target)} is not among the requested PRs`);
  if (!binding) return requested || !evidence.ranges.size ? askAgain(missing, source) : refuse(missing);
  const { proposal, status, unique, required } = binding;
  if ("ask" in decision && !proposal) return askAgain(decision.ask, source, required);
  const allowAnswer =
    requested?.size === 1 &&
    unique &&
    exchange.continuous(initial.evidence.length) &&
    !!proposal &&
    proposal.at <= replied.createdAt;
  const request =
    allowAnswer || !requested
      ? null
      : await requestEvidence(
          tenant,
          deps.questions,
          message.prior ? (status ?? proposal) : status,
          run.id === replied.id || delegated ? undefined : run.createdAt,
          replied,
          target,
          message.prior ? message.reply.seq : undefined,
        );
  if (typeof request === "string") return refuse(request);
  const recorded = proposal ?? request?.recorded;
  if (!recorded) return refuse("no verified review for the request");
  const policyFor = () => deps.policyFor(`${target.owner}/${target.repo}`).catch(failed("current merge policy"));
  const policy = await policyFor();
  if ("refusal" in policy) return policy;
  const confirm = (pending: string, beforeSeq?: number) =>
    intent
      .confirmed(target, pending, "expanded" in decision && decision.expanded, beforeSeq)
      .catch(failed("follow-up instructions"));
  const snapshot = async () => {
    const live = await liveRun();
    if (!live) return { why: "the turn stopped or its lease changed before submission" };
    const original = await refresh(live);
    if (!sameReply(original, replied)) return { why: "the original reply changed" };
    if (!validContinuation(live, original)) return { why: "the continuation expired before submission" };
    return followUps(tenant, deps, start, live, original, window);
  };
  if (message.pending) {
    const repeated = await confirm(message.pending);
    if (typeof repeated === "object") return repeated;
    if (!repeated) return refuse("a follow-up changed the original approval");
  }
  const permission =
    "ask" in decision
      ? decision
      : await intent
          .limits(policy, { ...recorded, disclosure: required }, target, allowAnswer, decision)
          .catch(failed("merge limits"));
  if ("refusal" in permission) return permission;
  if ("hold" in permission) {
    swallow("auto-pilot: merge limits", permission.hold);
    return refuse(permission.hold);
  }
  let independent = false;
  const checkReplies = async (verified: typeof initial.evidence, latest: typeof initial) => {
    const update = await message.update(verified, latest, {
      answer: "answer" in permission && permission.answer,
      intakeInterrupted: exchange.interrupted,
      crossedSender: evidence.crossedSender,
    });
    if (update.why !== undefined) return refuse(update.why);
    const requiredTarget = evidence.independentTarget(update.interruptedOrder);
    if (requiredTarget !== undefined) {
      if (!message.personal || requiredTarget !== ref)
        return refuse("the personal instruction does not independently identify this PR");
      if (independent) return update;
      const proof = await intent.independent().catch(failed("independent merge instruction"));
      if (typeof proof === "object") return proof;
      if (!proof) return refuse("the reply does not independently identify this merge");
      independent = true;
    }
    return update;
  };
  if ("until" in permission) {
    const checked = await checkReplies(initial.evidence, initial);
    if ("refusal" in checked) return checked;
    if (permission.answer && message.earlier) {
      const consistent = await confirm(message.earlier, start.reply.seq);
      if (typeof consistent === "object") return consistent;
      if (!consistent) return refuse("the replies do not affirm the same proposal");
    }
    if (request && !(await request.save())) return refuse(`conflicting request for ${describeMerge(target)}`);
    if (deps.questionOnly)
      return {
        refusal: {
          error: "merge_request_recorded",
          message: `The person already requested ${pullRef(target)}. No merge attempted. Once green, submit the latest reviewed head without asking again.`,
        },
      };
  }
  const concerns = new Set<string>();
  if ("ask" in permission) {
    if (required) concerns.add(required);
    concerns.add(permission.ask);
  }
  let disclosure = required;
  if (!sameRange(recorded, target)) {
    if (!deps.changesAt) return refuse("cannot compare the reviewed revisions");
    const chat = await evidence
      .context(requested ?? new Set([ref]), "expanded" in decision && decision.expanded)
      .catch(failed("revision context"));
    if (typeof chat !== "string") return chat;
    const result = await compareRevisions(
      deps.changesAt,
      recorded,
      target,
      (system, prompt) => ask.review(system, prompt, window.signal),
      `${chat}\n${message.text}`,
      deadline,
    );
    if (result !== true) {
      if ("hold" in result) return refuse(result.hold);
      concerns.add(result.why);
      disclosure = [required, result.why].filter(Boolean).join("\n");
    }
  }
  if (!("until" in permission) || concerns.size) return askAgain([...concerns].join("\n"), source, disclosure);
  const consent: ConsentCheck = async (current) => {
    if (!isDeepStrictEqual(current, target)) return refuse("the reviewed range changed before submission");
    let verified = initial.evidence;
    while (!window.signal.aborted && Date.now() < deadline) {
      const latest = await snapshot();
      if ("why" in latest) return refuse(latest.why);
      if (permission.answer && !exchange.continuous(latest.evidence.length)) return refuse(interruptedReply);
      const update = await checkReplies(verified, latest);
      if ("refusal" in update) return update;
      if (Date.now() >= deadline) break;
      if (!update.pending) {
        const refreshed = await policyFor();
        if ("refusal" in refreshed) return refreshed;
        if (refreshed.revision !== policy.revision) return refuse("the merge policy changed before submission");
        if (window.signal.aborted || Date.now() >= deadline) break;
        const claim = await deps.questions.claim(
          tenant,
          recorded,
          run,
          replied,
          latest.inputs,
          latest.lastUserItem,
          latest.completed,
          { until: permission.until, issuedAt: message.at, review: exchange.linkReview },
        );
        if (window.signal.aborted || Date.now() >= deadline) break;
        if (claim === "expired")
          return refuse("the merge question, linked review, deadline or lease expired or changed before submission");
        if (claim === "claimed") return true;
        if (claim === "changed") {
          verified = latest.evidence;
          continue;
        }
        return {
          refusal: {
            error: "consent_used",
            message: "This reply already approved a merge. Ask again for another one.",
          },
        };
      }
      const repeated = await confirm(update.pending);
      if (typeof repeated === "object") return repeated;
      if (!repeated) return refuse("a follow-up changed the original approval");
      verified = latest.evidence;
    }
    return refuse("submission expired or was cancelled while checking replies");
  };
  return { consent };
}
