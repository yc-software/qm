import { readFileSync } from "node:fs";
import type { MergeTarget, ReviewedTarget } from "./merge-gate.ts";
import { pullIdentity, requestedPulls, reassessAfterHours } from "./merge-context.ts";
import { pullRef } from "./pull-watch.ts";
import { endingJson } from "./review.ts";
import type { AskReviewer } from "./service.ts";
import type { holdViews } from "./merge-chat.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";
import type { Run } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { typedText } from "../core/turn-origin.ts";
import { errorCategory } from "../util/errors.ts";
import { untrustedText } from "../util/text.ts";

const MERGE_CONSENT_PROMPT = readFileSync(new URL("./merge-consent.md", import.meta.url), "utf8").replace(
  "{reassessHours}",
  String(reassessAfterHours),
);
const MERGE_PROPOSAL_PROMPT =
  MERGE_CONSENT_PROMPT + "\n" + readFileSync(new URL("./merge-proposal.md", import.meta.url), "utf8");
const MERGE_FOLLOW_UP_PROMPT = readFileSync(new URL("./merge-follow-up.md", import.meta.url), "utf8");

export function describeMerge(target: MergeTarget): string {
  return `${pullRef(target)} at ${target.sha}`;
}

export type Chat = Parameters<typeof holdViews>[1] & {
  sessionId: string;
  questionRunId: string;
  askedAt: number;
};
export type Recorded = Exclude<Awaited<ReturnType<MergeQuestionStore["matches"]>>, string | null>;

export function chatJudge(
  tenant: Tenant,
  questions: MergeQuestionStore,
  ask: AskReviewer,
  target: ReviewedTarget,
  chat: Chat,
  replied: Run,
  proposal: Recorded | null,
) {
  const started = Date.now();
  const hours = (at: number) => Math.floor((started - at) / 3_600_000);
  const context = {
    scope: (resolve: () => Promise<Record<string, unknown>>, evidence: string, age: number) =>
      questions.scope(tenant, replied, chat.questionRunId, proposal, chat.text, evidence, age, resolve),
    age: hours(replied.createdAt),
    question: proposal,
    questionAge: hours(proposal?.at ?? replied.createdAt),
  };
  const reply = typedText(replied.request);
  return (pending: string, before = chat.text) => judgeMergeConsent(ask, target, before, reply, context, pending);
}

async function judgeMergeConsent(
  ask: AskReviewer,
  target: ReviewedTarget,
  chat: string,
  reply: string,
  context: {
    question: (ReviewedTarget & { disclosure?: string; at: number }) | null;
    questionAge: number;
    age: number;
    scope: (
      resolve: () => Promise<Record<string, unknown>>,
      evidence: string,
      age: number,
    ) => Promise<Record<string, unknown>>;
  },
  pending: string,
): Promise<{ consent: boolean | "ask"; reason: string; withdrawal?: { reason: string; model: string } }> {
  const { question } = context;
  const prompt = [
    ...(pending ? [`<merge>${describeMerge(target)}</merge>`] : []),
    ...(pending
      ? []
      : [
          question
            ? `Recorded proposal: ${describeMerge(question)}, ${context.questionAge} hours ago.`
            : "No recorded proposal.",
          ...(question?.disclosure
            ? [`<required_disclosure>${untrustedText(question.disclosure)}</required_disclosure>`]
            : []),
          `Reply: ${context.age} hours ago.`,
        ]),
    `<chat_before>\n${untrustedText(chat)}\n</chat_before>`,
    `<reply>\n${untrustedText(reply)}\n</reply>`,
    ...(pending ? [`<pending>\n${untrustedText(pending)}\n</pending>`] : []),
  ].join("\n");
  const resolve = async (): Promise<Record<string, unknown>> => {
    const instructions = question ? MERGE_PROPOSAL_PROMPT : MERGE_CONSENT_PROMPT;
    const judged = await ask(pending ? MERGE_FOLLOW_UP_PROMPT : instructions, prompt);
    if (!judged) return { reason: "no model is available to read the reply" };
    let decision: Record<string, unknown> = {};
    const unreadable = "QM could not read a merge decision from the response";
    const invalid = (rule: string, reason = rule, category?: string) => {
      const { requests } = decision;
      console.warn("auto-pilot: invalid merge decision", {
        model: judged.model,
        rule,
        category,
        count: Array.isArray(requests) ? requests.length : 0,
      });
      return { reason };
    };
    try {
      decision = endingJson(judged.answer, "consent");
      const { consent, requests, proposal, exactRevision, disclosureApproved } = decision;
      if (consent !== true && consent !== false && (pending || consent !== "ask"))
        return invalid("invalid consent decision", unreadable);
      if (consent === true) {
        if (pending) return { consent };
        const independent = requestedPulls(requests);
        const answered = requestedPulls(proposal === undefined ? [] : [proposal]);
        if (!independent || !answered || !(independent.size + answered.size))
          return invalid("missing or invalid requested PR set");
        const recorded = question && pullIdentity(question);
        if (recorded && independent.has(recorded)) return invalid("the proposal needs an unambiguous answer");
        if (answered.size) {
          if (!recorded || !answered.has(recorded))
            return invalid("the visible question did not uniquely identify the proposal");
          if (question.disclosure && disclosureApproved !== true) return invalid("missing disclosure approval");
          if (typeof exactRevision !== "boolean") return invalid("missing revision limit");
        }
        if (exactRevision !== undefined && exactRevision !== false && (!answered.size || independent.size))
          return invalid("a revision limit applies only to the proposal alone");
        return {
          consent,
          requests: [...answered, ...independent],
          exactRevision: exactRevision === true,
        };
      }
      if (pending) {
        const { reason } = decision;
        return {
          consent: false,
          reason: "another message may withdraw or change the approval",
          withdrawal: { reason: typeof reason === "string" ? reason : "", model: judged.model },
        };
      }
      if (consent === false) return { consent, reason: "the person did not authorize this merge" };
      return { consent, reason: "the requested merge or its scope needs clarification" };
    } catch (err) {
      return invalid("malformed decision", unreadable, errorCategory(err));
    }
  };
  const { consent, reason, requests, exactRevision, withdrawal } = await context.scope(
    resolve,
    pending ? prompt : reply,
    pending ? 0 : context.questionAge,
  );
  const identified = requestedPulls(requests);
  if (!pending && consent === true && !identified?.has(pullIdentity(target)))
    return {
      consent: false,
      reason: Array.isArray(requests)
        ? `${pullRef(target)} is not among the requested PRs`
        : "the merge decision omitted the requested PR list",
    };
  if (!pending && exactRevision && (question?.sha !== target.sha || question.from !== target.from))
    return { consent: "ask", reason: "the approved revision changed" };
  return {
    consent: consent === "ask" ? consent : consent === true,
    ...(withdrawal ? { withdrawal: withdrawal as { reason: string; model: string } } : {}),
    reason: typeof reason === "string" ? reason : "the judge gave no reason",
  };
}
