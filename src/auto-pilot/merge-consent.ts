import { isDeepStrictEqual } from "node:util";
import { errorCategory, swallow } from "../util/errors.ts";
import type { ApprovalPolicy } from "./approval-policy.ts";
import type { ChangesAt, ReviewedTarget } from "./merge-gate.ts";
import { liveBrokerRun, brokerChatRun, originalChatReply } from "./broker-chat-run.ts";
import { questionKey, requestEvidence, pullRef, requestedPulls, visibleEvidence } from "./merge-context.ts";
import { describeMerge, mergeIntent, MergeDecisionError } from "./merge-intent.ts";
import { compareRevisions } from "./revision-evidence.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { chatBefore, followUps, followUpTimeline, type ChatSignals } from "./merge-chat.ts";
import type { Tenant } from "../tenants/context.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

type Refusal = { refusal: { error: string; message: string } };
export type ConsentCheck = (current: ReviewedTarget) => Promise<true | Refusal>;

export async function chatMergeConsent(
  tenant: Tenant,
  deps: {
    questions: MergeQuestionStore;
    policyFor: (repo: string) => Promise<ApprovalPolicy>;
    signals: ChatSignals;
    questionOnly: boolean;
    changesAt: ChangesAt | undefined;
    runs: Pick<RunStore, "get" | "getMany" | "requestSources">;
    sessions: Pick<SessionStore, "get" | "getMany" | "getByThread" | "getItems">;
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
        ? `Explain any change or uncertainty in the reason and ask whether to merge ${pullRef(target)} including routine fixes once reviewed and green. Include its full PR reference or GitHub link. End the turn. On reply, recheck the gates and PUT the latest reviewed head.`
        : `Leave the PR open: ${reason}.`,
    },
  });
  const liveRun = () => liveBrokerRun(deps.runs, claims);
  const run = await liveRun();
  if (!run) return refuse("this turn's run is no longer live");
  const askAgain = async (reason: string, source = run, disclosure?: string) => {
    const next = {
      key: questionKey(source.id),
      threadRef: source.sessionId,
      actorId: claims.actorId,
      ...target,
      ...(disclosure ? { disclosure } : {}),
    };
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
  const evidence = await visibleEvidence(tenant, deps, chat, replied);
  if (typeof evidence === "string") return askAgain(evidence, source);
  const proposal = evidence.proposals.length === 1 ? evidence.proposals[0]! : null;
  const ref = pullRef(target).toLowerCase();
  const matching = evidence.proposals.filter((q) => pullRef(q).toLowerCase() === ref);
  if (matching.length > 1) return refuse("conflicting registrations for this PR");
  const [matched] = matching;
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
        evidence.posts,
        run.id === replied.id || delegated ? undefined : run.createdAt,
        replied,
        target,
      );
  if (typeof direct === "string") return askAgain(direct, source);
  const recorded = matched ?? direct!.recorded;
  const initial = await followUps(tenant, deps, chat, run, replied);
  if ("why" in initial) return refuse(initial.why);
  const reply = initial.evidence[0]!.text;
  const age = Math.floor((Date.now() - replied.createdAt) / 3_600_000);
  const intent = mergeIntent(ask, chat.text, reply, age);
  const failed = (stage: string) => (error: unknown) => {
    swallow(`auto-pilot: ${stage}`, error);
    const why = error instanceof MergeDecisionError ? error.message : errorCategory(error);
    return refuse(`QM could not verify ${stage}: ${why}`);
  };
  const policyFor = () => deps.policyFor(`${target.owner}/${target.repo}`).catch(failed("current merge policy"));
  let decision;
  try {
    decision = await deps.questions.scope(tenant, replied, chat.questionRunId, chat.text, reply, age, () =>
      intent.resolve(proposal),
    );
  } catch (error) {
    return failed("merge intent")(error);
  }
  if (decision.consent !== true && decision.consent !== "ask")
    return refuse(typeof decision.reason === "string" ? decision.reason : "the person did not authorize this merge");
  if (decision.consent === true && !requestedPulls(decision.requests)?.has(ref))
    return refuse(`${pullRef(target)} is not among the requested PRs`);
  const clarify = "the requested merge or its scope needs clarification";
  if (direct && decision.consent === "ask") return askAgain(clarify, source);
  const policy = await policyFor();
  if ("refusal" in policy) return policy;
  const withinLimits = (pending: string) =>
    intent.withinLimits(policy, recorded, target, pending).catch(failed("merge limits"));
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
    return followUps(tenant, deps, chat, live, original);
  };
  const timeline = followUpTimeline(initial.evidence, 1);
  const permitted = decision.consent === "ask" ? "ask" : await withinLimits(timeline);
  if (typeof permitted === "object") return permitted;
  if (permitted === false || (timeline && permitted !== true))
    return refuse("the current policy or a later instruction holds this merge");
  const concerns = new Set<string>();
  if (permitted === "ask") {
    if (recorded.disclosure) concerns.add(recorded.disclosure);
    concerns.add(clarify);
  }
  if (direct && permitted === true && !(await direct.save()))
    return refuse(`conflicting request for ${describeMerge(target)}`);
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
        while (latest.evidence[i]?.text === prior.text && latest.evidence[i]?.id !== prior.id) i++;
        const current = latest.evidence[i++];
        if (current?.id !== prior.id || current.text !== prior.text || (prior.confirmed && !current.confirmed))
          return refuse("the recorded approval changed");
      }
      const update = followUpTimeline(latest.evidence, i);
      if (Date.now() >= deadline) break;
      if (!update) {
        const refreshed = await policyFor();
        if ("refusal" in refreshed) return refreshed;
        if (refreshed.revision !== policy.revision) return refuse("the merge policy changed before submission");
        if (Date.now() >= deadline) break;
        const claim = await deps.questions.claim(
          tenant,
          recorded,
          run,
          replied,
          latest.inputs,
          latest.lastUserItem,
          latest.completed,
        );
        if (claim === "expired") return refuse("the merge question or lease expired or changed before submission");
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
      const permitted = await withinLimits(update);
      if (typeof permitted === "object") return permitted;
      if (permitted !== true) return refuse("a follow-up changed the original approval");
      verified = latest.evidence;
    }
    return refuse("the submission capability or initial lease elapsed while checking replies");
  };
  return { consent };
}
