import { isDeepStrictEqual } from "node:util";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import type { Run } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { chatText, followUps, holdViews, withFittingChat, type ChatSignals } from "./merge-chat.ts";
import type { PullEvidence, ReviewedTarget } from "./merge-gate.ts";
import { describeMerge, type Chat, type chatJudge, type Recorded } from "./merge-judge.ts";
import type { ApprovalRule, MergeQuestionStore } from "./merge-questions.ts";
import { pullRef } from "./pull-watch.ts";
import { compareRevisions } from "./revision-evidence.ts";
import type { AskReviewer } from "./service.ts";

type Read = Awaited<ReturnType<typeof followUps>>;
type FollowUps = Exclude<Read, { why: string }>;
type HeldChat = Parameters<typeof holdViews>[1];

export type Refusal = { refusal: { error: string; message: string; reason?: string }; cause?: string };
export interface SubmittingWatch {
  threadRef?: string | undefined;
  check: () => Promise<true | string>;
}
export type ConsentCheck = (
  current: ReviewedTarget,
  pull?: PullEvidence,
  watch?: SubmittingWatch,
) => Promise<true | Refusal | { absent: string }>;
export interface MergeApproval {
  asked: boolean;
  check: ConsentCheck;
}
export type SubmissionApproval = (watch?: SubmittingWatch) => ReturnType<ConsentCheck>;
export type Consent = { consent: ConsentCheck } | Refusal;

export interface MergeReplies {
  refuse: (reason: string, cause?: string) => Refusal;
  askAgain: (reason: string, source?: Run, disclosure?: string) => Promise<Refusal>;
  used: (reason: string, recorded: Recorded, source?: Run) => Refusal | Promise<Refusal>;
}

export interface Approval {
  recorded: Recorded;
  replied: Run;
  chat: Chat;
  judge: ReturnType<typeof chatJudge>;
  initial: FollowUps;
  concerns?: string[];
  source?: Run;
  save?: (() => Promise<boolean>) | undefined;
  current: () => Promise<{ live: Run; original: Run } | { why: string }>;
  opened?: true;
  elsewhere?: boolean;
}

type SubmissionDeps = {
  questions: MergeQuestionStore;
  signals: ChatSignals;
  sessions: Pick<SessionStore, "getItems">;
  ask: AskReviewer;
  questionOnly?: boolean;
  pull: PullEvidence | undefined;
};

function keepsEvidence(verified: FollowUps["evidence"], latest: FollowUps["evidence"]): boolean {
  let i = 0;
  return verified.every((prior) => {
    while (i < latest.length && latest[i]!.id !== prior.id) i++;
    const current = latest[i++];
    return (
      !!current && current.text === prior.text && current.from === prior.from && (!prior.confirmed || current.confirmed)
    );
  });
}

function approvalReview(
  tenant: Tenant,
  deps: SubmissionDeps,
  { recorded, replied, chat, judge, source, opened, ...approval }: Approval,
  target: ReviewedTarget,
  { refuse, askAgain, used }: MergeReplies,
  deadline: number,
) {
  const concerns = new Set(approval.concerns);
  const withdraw = (withdrawn: { reason: string; model?: string }) =>
    deps.questions.withdraw(tenant, replied.id, recorded, withdrawn);
  const spent = async (): Promise<Refusal> => {
    const reason = await deps.questions.spent(tenant, replied.id, recorded);
    if (!reason) return refuse("the approval record disappeared before submission");
    return { ...(await used(reason, recorded, source)), cause: "the approval was used or withdrawn" };
  };
  const fitted = async <R>(attempt: (shown: Chat & HeldChat) => Promise<R>) => {
    if (!chat.asked) return attempt(chat);
    const { seq, lines } = chat.asked;
    return (await withFittingChat(lines, seq, (everyone) => attempt({ ...chat, everyone, text: chatText(everyone) })))
      .result;
  };
  const messagesIn = async (update: FollowUps, shown: Chat & HeldChat) => {
    for (const view of await holdViews(deps.sessions, shown, update)) {
      const { consent, withdrawal, reason: unread } = await judge(view.pending, view.chat);
      if (consent === true) continue;
      if (!withdrawal) return refuse(unread);
      const reason = `another message may have withdrawn or changed this approval: ${withdrawal.reason}`;
      await withdraw({ ...withdrawal, reason });
      return spent();
    }
  };
  const messages = (update: FollowUps) => fitted((shown) => messagesIn(update, shown));
  const change = (update: FollowUps) => fitted((shown) => changeIn(update, shown));
  const changeIn = async (update: FollowUps, shown: Chat) => {
    const { pull } = deps;
    if (!pull) return refuse("cannot compare the reviewed revisions");
    const own = update.evidence.filter(({ from }) => from === "person");
    const said = own.slice(0, opened ? undefined : 1).map(({ text }) => text);
    const work = [shown.text, ...said].join("\n");
    const from = opened ? undefined : recorded;
    let unsettled: { hold: string; cause?: string } | { why: string } | undefined;
    const compared = async (): Promise<Record<string, unknown>> => {
      const result = await compareRevisions(pull.changesAt, from, target, deps.ask, work, deadline);
      if (result === true) return { consent: true };
      if ("why" in result && result.model)
        return { consent: false, withdrawal: { reason: result.why, model: result.model } };
      unsettled = result;
      return {};
    };
    const compares = JSON.stringify([!!opened, target]);
    const found = await deps.questions.scope(tenant, replied, "change", recorded, work, compares, 0, compared);
    if (found.consent === true) return;
    const wider = found.withdrawal as { reason: string; model: string } | undefined;
    if (wider) {
      concerns.add(wider.reason);
      if (opened) await withdraw(wider);
    } else if (unsettled && "why" in unsettled) concerns.add(unsettled.why);
    else return refuse(unsettled?.hold ?? "the comparison is no longer recorded", unsettled?.cause);
  };
  const raise = async (): Promise<Refusal | undefined> => {
    if (!concerns.size) return;
    const disclosure = [...concerns].join("\n");
    return {
      ...(await askAgain(disclosure, source, disclosure)),
      cause: "the finished change may go beyond what was asked",
    };
  };
  return { concerns, withdraw, spent, messages, change, raise };
}

export async function settleApproval(
  tenant: Tenant,
  deps: SubmissionDeps,
  claims: Pick<CapabilityClaims, "exp">,
  run: Run,
  rule: ApprovalRule,
  approval: Approval,
  target: ReviewedTarget,
  replies: MergeReplies,
): Promise<Consent> {
  const { recorded, replied, chat, initial, save, opened } = approval;
  const { refuse } = replies;
  const deadline = claims.exp || run.leaseExpiresAt!;
  const review = approvalReview(tenant, deps, approval, target, replies, deadline);
  const held = await review.messages(initial);
  if (held) return held;
  if (save && !(await save())) return refuse(`conflicting request for ${describeMerge(target)}`);
  const moved = recorded.sha !== target.sha || recorded.from !== target.from;
  if (opened || (moved && (!deps.questionOnly || review.concerns.size))) {
    const unread = await review.change(initial);
    if (unread) return unread;
  }
  const raised = await review.raise();
  if (raised) return raised;
  if (deps.questionOnly)
    return {
      refusal: {
        error: "merge_request_recorded",
        message: `The person already requested ${pullRef(target)}. No merge attempted. Once green, submit the latest reviewed head without asking again.`,
      },
    };
  const snapshot = async (): Promise<Read> => {
    const current = await approval.current();
    if ("why" in current) return current;
    const { live, original } = current;
    if (
      original.sessionId !== replied.sessionId ||
      original.turnUserSeq !== replied.turnUserSeq ||
      original.createdAt !== replied.createdAt ||
      !isDeepStrictEqual(original.request, replied.request)
    )
      return { why: "the original reply changed" };
    return followUps(tenant, deps, chat, live, original);
  };
  return {
    consent: async (current, _pull, watch) => {
      if (!isDeepStrictEqual(current, target)) return refuse("the reviewed range changed before submission");
      let verified = initial.evidence;
      while (Date.now() < deadline) {
        const latest = await snapshot();
        if ("why" in latest) {
          if (opened && latest.stopped) await review.withdraw({ reason: latest.why });
          return refuse(latest.why);
        }
        if (!keepsEvidence(verified, latest.evidence)) return refuse("the recorded approval changed");
        const watched = await watch?.check();
        if (watched !== undefined && watched !== true) return refuse(watched);
        if (Date.now() >= deadline) break;
        if (latest.evidence.length === verified.length) {
          const claimed = await deps.questions.claim(tenant, recorded, run, replied, latest, chat.askedAt, rule);
          if (claimed === "claimed") return true;
          if (claimed === "used") return review.spent();
          if (claimed === "expired") return refuse("the merge question or lease expired or changed before submission");
        } else {
          const hold =
            (await review.messages(latest)) ?? (opened && (await review.change(latest))) ?? (await review.raise());
          if (hold) return hold;
        }
        verified = latest.evidence;
      }
      return refuse("the submission capability or initial lease elapsed while checking replies");
    },
  };
}
