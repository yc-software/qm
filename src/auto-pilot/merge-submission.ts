import { isDeepStrictEqual } from "node:util";
import type { WatchWrite } from "../cron/watch.ts";
import type { Run } from "../runs/run-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { followUps, holdViews, transcript, type ChatSignals } from "./merge-chat.ts";
import type { ChangesAt, ReviewedTarget } from "./merge-gate.ts";
import { describeMerge, type Chat, type chatJudge, type Recorded } from "./merge-judge.ts";
import type { MergeQuestionStore, OpenedPull } from "./merge-questions.ts";
import { pullRef } from "./pull-watch.ts";
import { compareRevisions } from "./revision-evidence.ts";
import type { AskReviewer } from "./service.ts";

type Read = Awaited<ReturnType<typeof followUps>>;
type FollowUps = Exclude<Read, { why: string }>;

export type Refusal = { refusal: { error: string; message: string } };
export type ConsentCheck = (current: ReviewedTarget, mode?: WatchWrite) => Promise<true | Refusal>;

type SubmissionDeps = {
  questions: MergeQuestionStore;
  signals: ChatSignals;
  sessions: Pick<SessionStore, "getItems">;
  ask: AskReviewer;
  questionOnly: boolean;
  changesAt: ChangesAt | undefined;
};

interface Approval {
  recorded: Recorded | (OpenedPull & { key: string });
  replied: Run;
  chat: Chat;
  judge: ReturnType<typeof chatJudge>;
  initial: FollowUps;
  concerns: string[];
  save?: (() => Promise<boolean>) | undefined;
  current: (mode?: WatchWrite) => Promise<{ live: Run; original: Run } | { why: string }>;
  refuse: (reason: string) => Refusal;
  askAgain: (disclosure: string) => Promise<Refusal>;
  spent: () => Promise<Refusal | undefined>;
}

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

export async function settleApproval(
  tenant: Tenant,
  deps: SubmissionDeps,
  approval: Approval,
  run: Run,
  target: ReviewedTarget,
  deadline: number,
): Promise<{ consent: ConsentCheck } | Refusal> {
  const { recorded, replied, chat, judge, initial, save, refuse, spent } = approval;
  const concerns = new Set(approval.concerns);
  const messages = async (update: FollowUps) => {
    for (const view of await holdViews(deps.sessions, chat, update)) {
      const { consent, withdrawal, reason } = await judge(view.pending, view.chat);
      if (consent === true) continue;
      if (!withdrawal) return refuse(reason);
      await deps.questions.withdraw(tenant, replied.id, recorded, withdrawal);
      return (await spent()) ?? refuse(reason);
    }
  };
  const held = await messages(initial);
  if (held) return held;
  if (save && !(await save())) return refuse(`conflicting request for ${describeMerge(target)}`);
  if (deps.questionOnly && !concerns.size)
    return {
      refusal: {
        error: "merge_request_recorded",
        message: `The person already requested ${pullRef(target)}. No merge attempted. Once green, submit the latest reviewed head without asking again.`,
      },
    };
  const from = "at" in recorded ? recorded : undefined;
  const change = async ({ evidence }: FollowUps) => {
    if (from && from.sha === target.sha && from.from === target.from) return;
    if (!deps.changesAt) return refuse("cannot compare the reviewed revisions");
    const request = evidence[0]!.text;
    const work = from
      ? `${chat.text}\n${request}`
      : JSON.stringify({ before: transcript(chat.everyone), request, later: transcript(evidence.slice(1)) });
    const { changesAt } = deps;
    const compare = () => compareRevisions(changesAt, from, target, deps.ask, work, deadline);
    if (from) {
      const result = await compare();
      if (result === true) return;
      if ("hold" in result) return refuse(result.hold);
      concerns.add(result.why);
      return;
    }
    let unsettled = "the comparison is no longer recorded";
    const compared = async (): Promise<Record<string, unknown>> => {
      const result = await compare();
      if (result === true) return { consent: true };
      if ("why" in result && result.model)
        return { consent: false, withdrawal: { reason: result.why, model: result.model } };
      unsettled = "hold" in result ? result.hold : result.why;
      return {};
    };
    const range = JSON.stringify(target);
    const found = await deps.questions.scope(tenant, replied, "change", null, work, range, 0, compared);
    if (found.consent === true) return;
    if (!found.withdrawal) return refuse(unsettled);
    const wider = found.withdrawal as { reason: string; model: string };
    concerns.add(wider.reason);
    await deps.questions.withdraw(tenant, replied.id, recorded, wider);
  };
  const raise = async () => (concerns.size ? approval.askAgain([...concerns].join("\n")) : undefined);
  const wider = (await change(initial)) ?? (await raise());
  if (wider) return wider;
  const snapshot = async (mode?: WatchWrite): Promise<Read> => {
    const current = await approval.current(mode);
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
    consent: async (current, mode) => {
      if (!isDeepStrictEqual(current, target)) return refuse("the reviewed range changed before submission");
      let verified = initial.evidence;
      while (Date.now() < deadline) {
        const latest = await snapshot(mode);
        if ("why" in latest) return refuse(latest.why);
        if (!keepsEvidence(verified, latest.evidence)) return refuse("the recorded approval changed");
        if (Date.now() >= deadline) break;
        if (latest.evidence.length === verified.length) {
          const claim = await deps.questions.claim(tenant, recorded, run, replied, latest, chat.askedAt);
          if (claim === "claimed") return true;
          if (claim === "expired") return refuse("the merge question or lease expired or changed before submission");
          if (claim === "used") return (await spent()) ?? refuse("the approval record disappeared before submission");
        } else {
          const hold = (await messages(latest)) ?? (from ? undefined : ((await change(latest)) ?? (await raise())));
          if (hold) return hold;
        }
        verified = latest.evidence;
      }
      return refuse("the submission capability or initial lease elapsed while checking replies");
    },
  };
}
