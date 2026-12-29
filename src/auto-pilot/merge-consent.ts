import { isDeepStrictEqual } from "node:util";
import type { ChangesAt, ReviewedTarget } from "./merge-gate.ts";
import { brokerRun, liveBrokerRun, brokerChatRun, originalChatReply, openingChatRun } from "./broker-chat-run.ts";
import { requestEvidence, pullIdentity, pullRef } from "./merge-context.ts";
import { upFrontRequest, type NoUpFrontApproval } from "./merge-opened.ts";
import { compareRevisions } from "./revision-evidence.ts";
import { chatJudge, describeMerge, type Chat, type Recorded } from "./merge-judge.ts";
import type { AskReviewer } from "./service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { chatBefore, followUps, holdViews, unverifiedSender, type ChatSignals } from "./merge-chat.ts";
import type { Tenant } from "../tenants/context.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import { delegatedAuthorization, sessionTreeRoot } from "../sessions/session-syscalls.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

type Refusal = { refusal: { error: string; message: string; reason?: string } };
export const refusalStatus = ({ refusal }: Refusal) => (refusal.error === "consent_used" ? 409 : 403);
export type ConsentCheck = (
  current: ReviewedTarget,
  changesAt?: ChangesAt,
) => Promise<true | Refusal | { absent: string }>;
type Consent = { consent: ConsentCheck } | Refusal;

type ChatDeps = {
  questions: MergeQuestionStore;
  signals: ChatSignals;
  runs: Pick<RunStore, "get">;
  sessions: Pick<SessionStore, "get" | "getByThread" | "getItems">;
  ask?: AskReviewer;
  questionOnly?: boolean;
  changesAt: ChangesAt | undefined;
  watch?: { threadRef?: string | undefined; hold?: string };
  lowRisk?: true;
};

type FollowUps = Exclude<Awaited<ReturnType<typeof followUps>>, { why: string }>;

export async function chatMergeConsent(
  tenant: Tenant,
  deps: ChatDeps,
  claims: Pick<CapabilityClaims, "actorId" | "chatReplyRunId" | "runId" | "runLeaseToken" | "threadRef" | "exp">,
  target: ReviewedTarget,
): Promise<Consent> {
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
  const lenient = deps.lowRisk && !deps.watch;
  const liveRun = () => (lenient ? brokerRun : liveBrokerRun)(deps.runs, claims);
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
  const validContinuation = (live: Run, original: Run) =>
    !live.request.approval || (live.request.approval.approved && original.sessionId === live.sessionId);
  const used = (reason: string, { disclosure }: Recorded, source?: Run) =>
    deps.questionOnly
      ? askAgain(reason, source, disclosure)
      : { refusal: { error: "consent_used", reason, message: `Ask again before merging: ${reason}.` } };
  const withdrawStopped = (replied: Run, recorded: Recorded, reason: string) =>
    deps.questions.withdraw(tenant, replied.id, recorded, { reason });
  const settle = async (basis: {
    recorded: Recorded;
    replied: Run;
    chat: Chat;
    judge: ReturnType<typeof chatJudge>;
    initial: FollowUps;
    concerns?: string[];
    source?: Run;
    direct?: { save: () => Promise<boolean> } | null;
    original: (live: Run) => Promise<Run | null | undefined>;
    opened?: true;
    stoppedSince?: () => Promise<boolean>;
  }): Promise<Consent> => {
    const { recorded, replied, chat, judge, initial, source, direct, original: originalOf, opened } = basis;
    const spent = async () => {
      const reason = await deps.questions.spent(tenant, replied.id, recorded);
      return reason ? used(reason, recorded, source) : refuse("the approval record disappeared before submission");
    };
    const snapshot = async (): ReturnType<typeof followUps> => {
      const live = await liveRun();
      if (!live) return { why: "the turn stopped or its lease changed before submission" };
      const original = await originalOf(live);
      if (
        !original ||
        original.sessionId !== replied.sessionId ||
        original.turnUserSeq !== replied.turnUserSeq ||
        original.createdAt !== replied.createdAt ||
        !isDeepStrictEqual(original.request, replied.request)
      )
        return { why: "the original reply changed" };
      if (!opened && !validContinuation(live, original)) return { why: "the continuation expired before submission" };
      if (await basis.stoppedSince?.()) return { why: "the work was stopped after it was asked for" };
      return followUps(tenant, deps, chat, live, original);
    };
    const concerns = new Set(basis.concerns);
    const followUpHold = async (update: FollowUps) => {
      for (const view of await holdViews(deps.sessions, chat, update)) {
        const { consent, withdrawal, reason: unread } = await judge(view.pending, view.chat);
        if (consent === true) continue;
        if (!withdrawal) return refuse(unread);
        const reason = `another message may have withdrawn or changed this approval: ${withdrawal.reason}`;
        await deps.questions.withdraw(tenant, replied.id, recorded, { ...withdrawal, reason });
        return spent();
      }
    };
    const held = await followUpHold(initial);
    if (held) return held;
    if (direct && !(await direct.save())) return refuse(`conflicting request for ${describeMerge(target)}`);
    const deadline = claims.exp || run.leaseExpiresAt!;
    const moved = recorded.sha !== target.sha || recorded.from !== target.from;
    if (opened || (moved && (!deps.questionOnly || concerns.size))) {
      if (!deps.changesAt) return refuse("cannot compare the reviewed revisions");
      const own = initial.evidence.filter(({ from }) => from === "person");
      const said = own.slice(0, opened ? undefined : 1).map(({ text }) => text);
      const work = [chat.text, ...said].join("\n");
      const result = await compareRevisions(deps.changesAt, opened ? undefined : recorded, target, ask, work, deadline);
      if (result !== true) {
        if ("hold" in result) return refuse(result.hold);
        concerns.add(result.why);
        if (opened && result.model)
          await deps.questions.withdraw(tenant, replied.id, recorded, { reason: result.why, model: result.model });
      }
    }
    if (deps.questionOnly && !concerns.size)
      return {
        refusal: {
          error: "merge_request_recorded",
          message: `The person already requested ${pullRef(target)}. No merge attempted. Once green, submit the latest reviewed head without asking again.`,
        },
      };
    if (concerns.size) {
      const disclosure = [...concerns].join("\n");
      return askAgain(disclosure, source, disclosure);
    }
    const consent: ConsentCheck = async (current) => {
      if (!isDeepStrictEqual(current, target)) return refuse("the reviewed range changed before submission");
      let verified = initial.evidence;
      while (Date.now() < deadline) {
        const latest = await snapshot();
        if ("why" in latest) {
          if (opened && latest.stopped) await withdrawStopped(replied, recorded, latest.why);
          return refuse(latest.why);
        }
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
          if (deps.lowRisk) return true;
          const claim = await deps.questions.claim(
            tenant,
            recorded,
            run,
            replied,
            latest.inputs,
            latest.lastUserItem,
            latest.completed,
            chat.askedAt,
            latest.boundary,
          );
          if (claim === "expired") return refuse("the merge question or lease expired or changed before submission");
          if (claim === "claimed") return true;
          if (claim === "changed") {
            verified = latest.evidence;
            continue;
          }
          return spent();
        }
        if (opened) return refuse("another message arrived during submission; check it and submit again");
        const held = await followUpHold(latest);
        if (held) return held;
        verified = latest.evidence;
      }
      return refuse("the submission capability or initial lease elapsed while checking replies");
    };
    return { consent };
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
    const threadRef = await conversation(run);
    if (!threadRef)
      return { why: deps.watch?.hold ?? "this turn does not answer the person's own message", absent: true };
    const opened = await upFrontRequest(tenant, { ...deps, ask, lenient }, threadRef, claims.actorId, target);
    if ("why" in opened) return opened.unread ? refuse(opened.why) : opened;
    const { recorded, replied, chat } = opened;
    const initial = await followUps(tenant, deps, chat, run, replied);
    if ("why" in initial) {
      if (initial.stopped) await withdrawStopped(replied, recorded, initial.why);
      return initial.running
        ? refuse(initial.why)
        : { why: initial.why, disclosure: initial.stopped ? initial.why : undefined };
    }
    return settle({
      ...opened,
      initial,
      opened: true,
      original: async (live) => ((await conversation(live)) === threadRef ? deps.runs.get(replied.id) : null),
    });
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
  if (typeof proposal === "string") return askAgain(proposal, source);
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
    direct,
    original: async (live) => (delegated ? ((await brokerChatRun(deps, live, replyId)) ?? null) : replyFor(live)),
  });
}
