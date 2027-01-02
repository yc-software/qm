import { contentId } from "../sandbox/review-gate.ts";
import type { DeployFile } from "../deploy/deploy-service.ts";
import { errMessage, swallow } from "../util/errors.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { HOLD_REVIEW, type ApprovalPolicy } from "./approval-policy.ts";
import { referencesTo, type References } from "./references.ts";
import {
  cleared,
  parseTier,
  findingText,
  parseReview,
  readCheckout,
  repoFacts,
  REVIEWER_PROMPT,
  reviewPrompt,
  tierPrompt,
  TIER_REVIEWER_PROMPT,
  type Checkout,
  type CredentialHost,
  type ReviewRecord,
  type ReviewSource,
  type ReviewStore,
  type Run,
  type Tier,
} from "./review.ts";

export type AskReviewer = ((
  system: string,
  prompt: string,
  signal?: AbortSignal,
) => Promise<{ answer: string; model: string } | undefined>) & {
  room?: () => Promise<number | undefined>;
};

export interface AutoPilotTurn {
  store: ReviewStore;
  ask: AskReviewer;
  credentialHost(handle: string, actorId: string): ReturnType<CredentialHost>;
  gitProxy?: string;
  actorId: string;
  fullAutonomy?: { on: boolean };
  run(sandboxId?: string): Promise<Run>;
  collect(dir: string, sandboxId?: string): Promise<DeployFile[]>;
  ownNotebook(): Promise<string>;
  approvalPolicy(repo: string): Promise<ApprovalPolicy>;
  searchMemory(query: string, limit: number): Promise<string[]>;
  signal?: AbortSignal;
}

type ReviewRequest = { dir: string; base?: string; sandboxId?: string } | { publishDir: string; sandboxId?: string };

export interface ReviewOutcome {
  record: ReviewRecord;
  repoGuardrails?: { count: number; memoryProblem?: string };
}

export interface AutoPilot {
  policy(repo: string): Promise<string>;
  review(request: ReviewRequest): Promise<ReviewOutcome>;
  waive(id: string, waivers: ReadonlyArray<{ finding: string; reason: string }>): Promise<ReviewRecord>;
  contentReviewed(files: readonly DeployFile[], reviewDir?: string): Promise<{ id: string; reviewed: boolean }>;
}

type ApprovalRules = ApprovalPolicy | { problem: string };

const MEMORY_PAGE = 50;
const ANSWER_ROOM_TOKENS = 16_000;

export class ReviewTooLarge extends Error {}

export const reviewRoom = (contextWindow: number | undefined) =>
  contextWindow ? Math.max(0, contextWindow - ANSWER_ROOM_TOKENS) : undefined;

export function assertReviewFits(system: string, prompt: string, contextWindow: number | undefined): void {
  if (!contextWindow) return;
  const budget = reviewRoom(contextWindow)!;
  const systemTokens = countTokensUntilOverBudget(system, budget);
  const remaining = budget - systemTokens;
  const measured = systemTokens + (remaining < 0 ? 0 : countTokensUntilOverBudget(prompt, remaining));
  if (measured > budget)
    throw new ReviewTooLarge(
      `the change is too large to review: at least ${measured} tokens, and the reviewer reads at most ${Math.max(0, budget)}.`,
    );
}

export function createAutoPilot(turn: AutoPilotTurn): AutoPilot {
  async function ask(system: string, prompt: string) {
    const asked = await turn.ask(system, prompt, turn.signal);
    if (!asked) throw new Error("no model is available to review with");
    return asked;
  }

  async function decide(
    checkout: Checkout,
    references: () => Promise<References>,
    rules: ApprovalRules,
  ): Promise<Tier> {
    if ("problem" in rules)
      return {
        decision: "needs-human",
        reason: `QM could not read this repo's auto-approval policy: ${rules.problem}`,
      };
    let answer = "";
    let tier: Tier;
    try {
      const prompt = tierPrompt(rules.repo, checkout, await references(), rules.policy);
      ({ answer } = await ask(TIER_REVIEWER_PROMPT, prompt));
      tier = parseTier(answer);
    } catch (error) {
      if (turn.signal?.aborted) throw error;
      swallow("auto-pilot tier review", error);
      const problem = [errMessage(error), answer].filter(Boolean).join(": ");
      return { decision: "needs-human", reason: `The tier review did not finish: ${problem}` };
    }
    if (tier.decision === "low-risk" && (rules.guidance || rules.holds.length)) {
      const limits = {
        repo: rules.repo,
        conversationGuidance: rules.guidance,
        additionalHolds: rules.holds,
      };
      try {
        const check = async (input: object): Promise<unknown> =>
          JSON.parse((await ask(HOLD_REVIEW, JSON.stringify(input))).answer).held;
        const first = await check({ ...limits, files: checkout.paths });
        if ((first === "diff" ? await check({ ...limits, change: checkout.source.change }) : first) !== false)
          return {
            decision: "needs-human",
            reason: "The conversation's merge limits require a person or are unclear.",
          };
      } catch (error) {
        if (turn.signal?.aborted) throw error;
        swallow("auto-pilot standing limits review", error);
        return { decision: "needs-human", reason: "Could not verify the conversation's merge limits." };
      }
    }
    return tier;
  }

  async function judge(
    id: string,
    subject: ReviewRecord["subject"],
    source: ReviewSource,
    commit?: { checkout: Checkout; approval: ApprovalRules; references: () => Promise<References> },
  ) {
    const asked = await ask(REVIEWER_PROMPT, reviewPrompt(source));
    const review = parseReview(asked.answer);
    const tier =
      commit && review.verdict === "accept" && !turn.fullAutonomy?.on
        ? await decide(commit.checkout, commit.references, commit.approval)
        : undefined;
    const record: ReviewRecord = {
      id,
      subject,
      ...review,
      ...(tier ? { tier } : {}),
      ...(tier && commit && "revision" in commit.approval ? { approvalRevision: commit.approval.revision } : {}),
      model: asked.model,
      by: turn.actorId,
      at: Date.now(),
    };
    await turn.store.put(id, record);
    return record;
  }

  async function reviewContent(files: readonly DeployFile[], dir: string, id = contentId(files)) {
    const source: ReviewSource = {
      change: {
        name: `app published from ${dir}`,
        body: `Every file below ships as it is: ${files.map((f) => f.path).join(", ")}`,
      },
      material: files.map((f) => ({ name: `app: ${f.path}`, body: Buffer.from(f.data).toString("utf8") })),
      carried: [],
      facts: [],
    };
    return judge(id, { kind: "content" }, source);
  }

  async function guardrailFacts(repo: string): Promise<string[]> {
    const own = repoFacts((await turn.ownNotebook()).split("\n"), repo);
    for (let limit = MEMORY_PAGE; ; limit *= 2) {
      const found = repoFacts(await turn.searchMemory(`Auto-pilot guardrail ${repo}`, limit), repo);
      if (found.length < limit) return [...new Set([...own, ...found])];
    }
  }

  return {
    async policy(repo) {
      const { revision, policy, holds, guidance } = await turn.approvalPolicy(repo);
      return JSON.stringify({
        repo: repo.toLowerCase(),
        revision,
        defaultPolicy: TIER_REVIEWER_PROMPT,
        organizationOverrides: policy,
        additionalHolds: holds,
        conversationGuidance: guidance,
        requires:
          "Accepted review, no holds, current policy and reviewed range, passing checks, resolved threads, clean merge state. The request can further restrict delivery.",
      });
    },
    async review(request) {
      if ("publishDir" in request) {
        const files = await turn.collect(request.publishDir, request.sandboxId);
        return { record: await reviewContent(files, request.publishDir) };
      }
      const run = await turn.run(request.sandboxId);
      const checkout = await readCheckout(
        run,
        request.dir,
        request.base,
        (handle) => turn.credentialHost(handle, turn.actorId),
        turn.gitProxy,
      );
      const [memory, approval] = await Promise.all([
        guardrailFacts(checkout.repo).then(
          (facts) => ({ facts }),
          (error: unknown) => ({ facts: [], problem: errMessage(error) }),
        ),
        turn.approvalPolicy(checkout.repo).catch((error: unknown) => ({ problem: errMessage(error) })),
      ]);
      const record = await judge(
        checkout.sha,
        { kind: "commit", repo: checkout.repo, base: checkout.base, from: checkout.from },
        { ...checkout.source, facts: memory.facts },
        { checkout, approval, references: () => referencesTo(run, request.dir, checkout) },
      );
      const count = memory.facts.length + checkout.source.carried.length;
      return { record, repoGuardrails: { count, ...("problem" in memory ? { memoryProblem: memory.problem } : {}) } };
    },

    async waive(id, waivers) {
      if (waivers.some((w) => !w.reason.trim())) throw new Error("every waiver needs a reason");
      const now = Date.now();
      const updated = await turn.store.update(id, (record) => {
        const open = new Set(record.findings.map(findingText));
        const unknown = waivers.find((w) => !open.has(w.finding));
        if (unknown) throw new Error(`no finding of review ${id} reads exactly: ${unknown.finding}`);
        return {
          ...record,
          waivers: [
            ...(record.waivers ?? []),
            ...waivers.map((w) => ({
              finding: w.finding,
              reason: w.reason.trim(),
              by: turn.actorId,
              at: now,
              ...(turn.fullAutonomy?.on ? { fullAutonomy: true as const } : {}),
            })),
          ],
        };
      });
      if (!updated) throw new Error(`no review is recorded for ${id}`);
      return updated;
    },

    async contentReviewed(files, reviewDir) {
      const id = contentId(files);
      const stored = await turn.store.get(id);
      const reviewed = cleared(stored);
      if (reviewDir === undefined || reviewed) return { id, reviewed };
      const review = stored?.by === turn.actorId ? stored : await reviewContent(files, reviewDir, id);
      if (!cleared(review))
        throw new Error("App review requested changes: " + review.findings.map(findingText).join("\n"));
      return { id, reviewed: true };
    },
  };
}
