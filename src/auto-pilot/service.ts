import { contentId } from "../sandbox/review-gate.ts";
import type { DeployFile } from "../deploy/deploy-service.ts";
import { errMessage } from "../util/errors.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { tierOf, type Tier } from "./tier.ts";
import {
  cleared,
  endingJson,
  findingText,
  parseReview,
  readCheckout,
  repoFacts,
  REVIEWER_PROMPT,
  reviewPrompt,
  TIER_REVIEWER_PROMPT,
  type ReviewRecord,
  type ReviewSource,
  type ReviewStore,
  type Run,
} from "./review.ts";

export type AskReviewer = (
  system: string,
  prompt: string,
  signal?: AbortSignal,
) => Promise<{ answer: string; model: string } | undefined>;

export interface AutoPilotTurn {
  store: ReviewStore;
  ask: AskReviewer;
  actorId: string;
  run(sandboxId?: string): Promise<Run>;
  collect(dir: string, sandboxId?: string): Promise<DeployFile[]>;
  ownNotebook(): Promise<string>;
  approvalFacts(): Promise<Array<{ text: string; org: boolean }>>;
  searchMemory(query: string, limit: number): Promise<string[]>;
  signal?: AbortSignal;
}

type ReviewRequest = { dir: string; base?: string; sandboxId?: string } | { publishDir: string; sandboxId?: string };

export interface ReviewOutcome {
  record: ReviewRecord;
  repoGuardrails?: { count: number; memoryProblem?: string };
}

export interface AutoPilot {
  review(request: ReviewRequest): Promise<ReviewOutcome>;
  waive(id: string, waivers: ReadonlyArray<{ finding: string; reason: string }>): Promise<ReviewRecord>;
  contentReviewed(files: readonly DeployFile[]): Promise<{ id: string; reviewed: boolean }>;
}

type ApprovalRules = { policy: string[]; holds: string[] } | { problem: string };

const MEMORY_PAGE = 50;
const ANSWER_ROOM_TOKENS = 16_000;

export function assertReviewFits(system: string, prompt: string, contextWindow: number | undefined): void {
  if (!contextWindow) return;
  const budget = contextWindow - ANSWER_ROOM_TOKENS;
  const systemTokens = countTokensUntilOverBudget(system, budget);
  const remaining = budget - systemTokens;
  const measured = systemTokens + (remaining < 0 ? 0 : countTokensUntilOverBudget(prompt, remaining));
  if (measured > budget)
    throw new Error(
      `the change is too large to review: at least ${measured} tokens, and the reviewer reads at most ${Math.max(0, budget)}. Split it into smaller commits, or leave generated files out of the commit`,
    );
}

export function createAutoPilot(turn: AutoPilotTurn): AutoPilot {
  async function ask(system: string, prompt: string) {
    const asked = await turn.ask(system, prompt, turn.signal);
    if (!asked) throw new Error("no model is available to review with");
    return asked;
  }

  async function decide(tier: Tier, change: string, rules: ApprovalRules): Promise<Tier> {
    if (tier.label !== "review") return tier;
    if ("problem" in rules)
      return {
        label: "needs-human",
        reasons: [`QM could not read this repo's auto-approval rules from memory: ${rules.problem}`],
      };
    const prompt = [
      change,
      ...(rules.policy.length
        ? [
            `The organization's auto-approval policy for this repo. Where it differs from your instructions, follow it, whether it allows more or less:\n${rules.policy.join("\n")}`,
          ]
        : []),
      ...(rules.holds.length
        ? [`Further holds from other notebooks. They only add holds and never allow more:\n${rules.holds.join("\n")}`]
        : []),
    ].join("\n\n");
    const { label, reason } = endingJson((await ask(TIER_REVIEWER_PROMPT, prompt)).answer, "label");
    return {
      ...tier,
      decision: label === "low-risk" ? "low-risk" : "needs-human",
      ...(typeof reason === "string" ? { reason } : {}),
    };
  }

  async function judge(
    id: string,
    subject: ReviewRecord["subject"],
    source: ReviewSource,
    raw?: string,
    approval: ApprovalRules = { policy: [], holds: [] },
  ) {
    const asked = await ask(REVIEWER_PROMPT, reviewPrompt(source));
    const review = parseReview(asked.answer);
    const change = `<document name="${source.change.name}">\n${source.change.body}\n</document>`;
    const tier =
      raw !== undefined && review.verdict === "accept" ? await decide(tierOf(raw), change, approval) : undefined;
    const record: ReviewRecord = {
      id,
      subject,
      ...review,
      ...(tier ? { tier } : {}),
      model: asked.model,
      by: turn.actorId,
      at: Date.now(),
    };
    await turn.store.put(id, record);
    return record;
  }

  async function guardrailFacts(repo: string): Promise<string[]> {
    const own = repoFacts((await turn.ownNotebook()).split("\n"), repo);
    for (let limit = MEMORY_PAGE; ; limit *= 2) {
      const found = repoFacts(await turn.searchMemory(`Auto-pilot guardrail ${repo}`, limit), repo);
      if (found.length < limit) return [...new Set([...own, ...found])];
    }
  }

  async function approvalRules(repo: string): Promise<ApprovalRules> {
    const prefixes = [repo, "*"].map((name) => `auto-pilot approval [${name.toLowerCase()}]`);
    const facts = (await turn.approvalFacts())
      .map((fact) => ({ ...fact, text: fact.text.trim() }))
      .filter((fact) => prefixes.some((prefix) => fact.text.toLowerCase().startsWith(prefix)));
    const policy = [...new Set(facts.filter((fact) => fact.org).map((fact) => fact.text))];
    const holds = [...new Set(facts.filter((fact) => !fact.org).map((fact) => fact.text))];
    return { policy, holds: holds.filter((fact) => !policy.includes(fact)) };
  }

  return {
    async review(request) {
      if ("publishDir" in request) {
        const files = await turn.collect(request.publishDir, request.sandboxId);
        const source: ReviewSource = {
          change: {
            name: `app published from ${request.publishDir}`,
            body: `Every file below ships as it is: ${files.map((f) => f.path).join(", ")}`,
          },
          material: files.map((f) => ({ name: `app: ${f.path}`, body: Buffer.from(f.data).toString("utf8") })),
          carried: [],
          facts: [],
        };
        return { record: await judge(contentId(files), { kind: "content" }, source) };
      }
      const checkout = await readCheckout(await turn.run(request.sandboxId), request.dir, request.base);
      const [memory, approval] = await Promise.all([
        guardrailFacts(checkout.repo).then(
          (facts) => ({ facts }),
          (error: unknown) => ({ facts: [], problem: errMessage(error) }),
        ),
        approvalRules(checkout.repo).catch((error: unknown) => ({ problem: errMessage(error) })),
      ]);
      const record = await judge(
        checkout.sha,
        { kind: "commit", repo: checkout.repo, base: checkout.base, from: checkout.from },
        { ...checkout.source, facts: memory.facts },
        checkout.raw,
        approval,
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
            ...waivers.map((w) => ({ finding: w.finding, reason: w.reason.trim(), by: turn.actorId, at: now })),
          ],
        };
      });
      if (!updated) throw new Error(`no review is recorded for ${id}`);
      return updated;
    },

    async contentReviewed(files) {
      const id = contentId(files);
      return { id, reviewed: cleared(await turn.store.get(id)) };
    },
  };
}
