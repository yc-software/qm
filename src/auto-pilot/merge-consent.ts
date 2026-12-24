import { isDeepStrictEqual } from "node:util";
import { errorCategory, swallow } from "../util/errors.ts";
import type { ApprovalPolicy } from "./approval-policy.ts";
import { pullRef, sameRange, type ChangesAt, type ReviewedTarget } from "./merge-gate.ts";
import { delegationBatch, liveBrokerRun, originalChatReply } from "./broker-chat-run.ts";
import { questionKey, readExchange, requestEvidence, type PreparedExchange } from "./merge-context.ts";
import { describeMerge, requestedPulls, MergeDecisionError } from "./merge-intent.ts";
import { compareRevisions } from "./revision-evidence.ts";
import type { MergeReviewers } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { followUps, followUpTimeline, type ChatSignals } from "./merge-chat.ts";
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
    policyFor: (repo: string) => Promise<ApprovalPolicy>;
    signals: ChatSignals;
    questionOnly: boolean;
    changesAt: ChangesAt | undefined;
    runs: Pick<RunStore, "get" | "delegationRuns">;
    sessions: Pick<SessionStore, "get" | "getMany" | "getByThread" | "getItems">;
    ask?: MergeReviewers;
    prepared?: PreparedExchange;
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
        ? `Explain any change or uncertainty in the reason and ask whether to merge ${pullRef(target)} including routine fixes once reviewed and green. Include its GitHub link. End the turn. On reply, recheck the gates and PUT the latest reviewed head.`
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
    if (!(await deps.questions.record(tenant, next, deps.questionOnly, source)))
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
  const deadline = claims.exp || run.leaseExpiresAt!;
  const start = await deps.questions.exchangeStart(tenant, replied, deps.questionOnly && run.id === replied.id);
  const saved = deps.prepared;
  const exchange =
    saved && saved.opening === start?.opening && sameReply(saved.replied, replied)
      ? saved.exchange
      : await readExchange(tenant, deps, deps.questions, ask, replied, start?.opening, deadline);
  if (!exchange.ok) return exchange.clarify ? askAgain(exchange.why, source) : refuse(exchange.why);
  const { chat, evidence, intent } = exchange;
  const ref = pullRef(target).toLowerCase();
  const matching = evidence.proposals.filter((q) => pullRef(q).toLowerCase() === ref);
  const matched = matching.at(-1);
  if (matched && matching.some((q) => !sameRange(q, matched) || q.disclosure !== matched.disclosure))
    return refuse("conflicting registrations for this PR");
  if (deps.questionOnly && matched && run.id !== replied.id)
    return refuse("a continuation cannot prepare another question for this reply");
  const delegated = run.sessionId !== replied.sessionId && !!run.request.delegatingRunId;
  const refresh = async (live: Run) =>
    delegated ? (await delegationBatch(tenant, deps, [live.id])).submission(live, replyId) : replyFor(live);
  if (delegated && !(await refresh(run))) return refuse("the delegated request does not trace to the person");
  const statuses = evidence.statuses.filter((s) => pullRef(s).toLowerCase() === ref);
  if (!matched && !statuses.length) return askAgain("no verified status for this person, conversation and PR", source);
  if (matched && statuses.some((s) => !sameRange(s, matched)))
    return refuse("the visible status and proposal have different reviewed revisions");
  const files = chat.reply.body.attachments;
  if (replied.request.attachments?.length || (files != null && (!Array.isArray(files) || files.length)))
    return refuse("the merge reply includes attachments");
  const initial = await followUps(tenant, deps, chat, run, replied);
  if ("why" in initial) return refuse(initial.why);
  const reply = initial.evidence[0]!.text;
  const failed = (stage: string) => (error: unknown) => {
    swallow(`auto-pilot: ${stage}`, error);
    const why = error instanceof MergeDecisionError ? error.message : errorCategory(error);
    return refuse(`QM could not verify ${stage}: ${why}`);
  };
  const policyFor = () => deps.policyFor(`${target.owner}/${target.repo}`).catch(failed("current merge policy"));
  let decision;
  try {
    decision = await intent.resolve();
  } catch (error) {
    return failed("merge intent")(error);
  }
  if (decision.consent !== true && decision.consent !== "ask")
    return refuse(typeof decision.reason === "string" ? decision.reason : "the person did not authorize this merge");
  let clarify =
    typeof decision.reason === "string" ? decision.reason : "the requested merge or its scope needs clarification";
  if (decision.consent === "ask" && !matched) return askAgain(clarify, source);
  const requested = requestedPulls(decision.requests);
  if (decision.consent === true && !requested?.has(ref))
    return refuse(`${pullRef(target)} is not among the requested PRs`);
  const allowAnswer = requested?.size === 1 && !!matched && matching.length === evidence.proposals.length;
  const request =
    allowAnswer || decision.consent === "ask"
      ? null
      : await requestEvidence(
          tenant,
          deps.questions,
          statuses,
          run.id === replied.id || delegated ? undefined : run.createdAt,
          replied,
          target,
        );
  if (typeof request === "string") return refuse(request);
  const recorded = matched ?? request?.recorded;
  if (!recorded) return refuse("no verified review for the request");
  const policy = await policyFor();
  if ("refusal" in policy) return policy;
  const confirm = (pending: string) => intent.confirmed(target, pending).catch(failed("follow-up instructions"));
  const snapshot = async () => {
    const live = await liveRun();
    if (!live) return { why: "the turn stopped or its lease changed before submission" };
    const original = await refresh(live);
    if (!sameReply(original, replied)) return { why: "the original reply changed" };
    if (!validContinuation(live, original)) return { why: "the continuation expired before submission" };
    return followUps(tenant, deps, chat, live, original);
  };
  const timeline = followUpTimeline(initial.evidence, 1);
  if (timeline) {
    const repeated = await confirm(timeline);
    if (typeof repeated === "object") return repeated;
    if (!repeated) return refuse("a follow-up changed the original approval");
  }
  const withinLimits = async () => {
    if (!requested || decision.consent === "ask") return "ask";
    const result = await intent.limits(policy, recorded, target, allowAnswer, requested);
    const hold = (why: string) => {
      swallow("auto-pilot: merge limits", why);
      return refuse(why);
    };
    if (result.consent === "ask") {
      if (typeof result.reason === "string") clarify = result.reason;
      return "ask";
    }
    if (result.consent !== true)
      return hold(
        typeof result.reason === "string" ? result.reason : "the independent policy check declined this merge",
      );
    const permitted = requestedPulls(result.requests);
    if (!permitted?.has(ref)) return hold("the policy check did not confirm this PR");
    if (![...permitted].every((pr) => requested.has(pr)))
      return hold("the policy check named a PR outside the requested scope");
    if (result.source === "answer")
      return allowAnswer ? "answer" : hold("the reply does not match a single verified merge proposal");
    if (result.source === "instruction") {
      if (!allowAnswer && replied.request.origin.kind !== "human")
        return hold("the merge instruction is not a personal message");
      return allowAnswer ? "answer" : "instruction";
    }
    return hold("the policy verdict did not identify a source of consent");
  };
  const permitted = await withinLimits().catch(failed("merge limits"));
  if (typeof permitted === "object") return permitted;
  const concerns = new Set<string>();
  if (permitted === "ask") {
    if (recorded.disclosure) concerns.add(recorded.disclosure);
    concerns.add(clarify);
  }
  if (request && permitted === "instruction" && !(await request.save()))
    return refuse(`conflicting request for ${describeMerge(target)}`);
  if (deps.questionOnly && !concerns.size)
    return {
      refusal: {
        error: "merge_request_recorded",
        message: `The person already requested ${pullRef(target)}. No merge attempted. Once green, submit the latest reviewed head without asking again.`,
      },
    };
  if (!sameRange(recorded, target)) {
    if (!deps.changesAt) return refuse("cannot compare the reviewed revisions");
    const result = await compareRevisions(
      deps.changesAt,
      recorded,
      target,
      ask.review,
      `${chat.text}\n${reply}`,
      deadline,
    );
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
      const repeated = await confirm(update);
      if (typeof repeated === "object") return repeated;
      if (!repeated) return refuse("a follow-up changed the original approval");
      verified = latest.evidence;
    }
    return refuse("the submission capability or initial lease elapsed while checking replies");
  };
  return { consent };
}
