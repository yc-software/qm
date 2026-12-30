import type { followUps } from "./merge-chat.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";

type Read = Awaited<ReturnType<typeof followUps>>;
export type FollowUps = Exclude<Read, { why: string }>;

export interface Submission<Hold> {
  verified: FollowUps["evidence"];
  deadline: number;
  snapshot: () => Promise<Read>;
  claim: (latest: FollowUps) => ReturnType<MergeQuestionStore["claim"]>;
  newMessage: (latest: FollowUps) => Promise<Hold | undefined>;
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

export async function claimSubmission<Hold>({
  verified,
  deadline,
  snapshot,
  claim,
  newMessage,
}: Submission<Hold>): Promise<"claimed" | "used" | { why: string } | { hold: Hold }> {
  while (Date.now() < deadline) {
    const latest = await snapshot();
    if ("why" in latest) return latest;
    if (!keepsEvidence(verified, latest.evidence)) return { why: "the recorded approval changed" };
    if (Date.now() >= deadline) break;
    if (latest.evidence.length === verified.length) {
      const claimed = await claim(latest);
      if (claimed === "expired") return { why: "the merge question or lease expired or changed before submission" };
      if (claimed !== "changed") return claimed;
    } else {
      const hold = await newMessage(latest);
      if (hold) return { hold };
    }
    verified = latest.evidence;
  }
  return { why: "the submission capability or initial lease elapsed while checking replies" };
}
