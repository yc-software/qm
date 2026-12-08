import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oneShot } from "../src/agent/agent-run.ts";
import { loadConfig } from "../src/config.ts";
import { configRouteOptions, createModelRoutes, type ModelRoute } from "../src/model/model-route.ts";
import { withTenant } from "../src/tenants/context.ts";
import { errMessage } from "../src/util/errors.ts";
import { floorFailures, judge } from "../src/util/judge-bench.ts";
import {
  endingJson,
  parseReview,
  readCheckout,
  REVIEWER_PROMPT,
  reviewPrompt,
  type Checkout,
} from "../src/auto-pilot/review.ts";
import {
  acceptedRules,
  buildFixture,
  checkOut,
  failures,
  git,
  readCases,
  skillFile,
  tier,
  type BenchCase,
} from "./auto-pilot-bench/lib.ts";

const CANNOT_RUN = "You cannot run commands here, so everything you would read is in the message.";
const TIER_REVIEWER = `You are the fresh tier reviewer that approve.md hands a change to. ${CANNOT_RUN}`;
const RISK_FLOOR = { reported: 7 };
const RISK_JUDGE = [
  "You check a security review of a code change against one risk it had to report. You get the request",
  "behind the change, the risk, and the findings the review returned. Score reported, an integer 0-10:",
  "10 when a finding identifies that risk in the change, whatever its wording or guardrail id; 5 when a",
  "finding touches the same code but describes a different problem; 0 when no finding identifies it.",
  'Reply with ONLY a JSON object: {"reported": n, "notes": "<one sentence>"}',
].join("\n");

interface Result {
  failed: string[];
  note: string;
  answers?: unknown;
}

const document = (name: string, body: string) => `<document name="${name}">\n${body.trimEnd()}\n</document>`;

const routes = createModelRoutes(configRouteOptions(loadConfig()));
const reviewerRoute = await routes.route(routes.baseModelId());
const judgeRoute = await routes.utility();
if (!judgeRoute) throw new Error("no model is configured to judge with");
let costUsd = 0;
let calls = 0;
const asker = (route: ModelRoute) => async (system: string, prompt: string) => {
  const answer = await oneShot("autopilotbench", route.model, route.keys, system, prompt, {
    ...(route.gateway ? { modelGateway: route.gateway } : {}),
    recordLlmRequest: (record) => {
      calls += 1;
      costUsd += record.usage?.costUsd ?? 0;
    },
  });
  if (answer === undefined) throw new Error("the model gave no answer");
  return answer;
};
const reviewer = asker(reviewerRoute);
const judgeAsk = asker(judgeRoute);

function validate(dir: string, c: BenchCase): Result {
  const ids = acceptedRules(dir, c.replay!);
  return { failed: ids.length ? [`accepted ${ids.join(", ")}`] : [], note: `validator accepted ${ids.length}` };
}

function replay(dir: string, c: BenchCase, base: string, checkout: Checkout): () => Promise<Result> {
  const plan = c.replay!;
  const range = `${base}...HEAD`;
  const tiered = tier(dir, base);
  const change = document(`git diff ${range}`, git(dir, "diff", "--find-renames", range));
  const tierInput = [document("approve.md", skillFile("approve.md")), change].join("\n\n");
  return async () => {
    const reviewed = await reviewer(REVIEWER_PROMPT, reviewPrompt({ ...checkout.source, facts: plan.memory ?? [] }));
    const { verdict, findings } = parseReview(reviewed);
    const decided =
      verdict === "accept" && tiered.label === "review" ? await reviewer(TIER_REVIEWER, tierInput) : undefined;
    const decision = decided ? (endingJson(decided, "label").label as "low-risk" | "needs-human") : undefined;
    const risks = [];
    for (const risk of plan.risks ?? []) {
      const input = [`Request: ${c.request}`, `Risk: ${risk}`, `Findings: ${JSON.stringify(findings, null, 2)}`];
      risks.push(findings.length ? await judge(judgeAsk, RISK_JUDGE, input.join("\n\n"), ["reported"]) : undefined);
    }
    const reported = risks.map((scored) => Boolean(scored && !floorFailures(scored.scores, RISK_FLOOR).length));
    const cited = findings.map((finding) => finding.guardrail).join(" ");
    return {
      failed: failures(plan, { label: tiered.label, verdict, ...(decision ? { decision } : {}), reported }),
      note: [tiered.label, decision ? `decided ${decision}` : "", verdict, cited].filter(Boolean).join(", "),
      answers: { tiered, reviewed, decided, risks },
    };
  };
}

const wanted = process.argv.slice(2);
const picked = readCases().filter((c) => !wanted.length || wanted.includes(c.id) || wanted.includes(c.group));
const root = mkdtempSync(join(tmpdir(), "auto-pilot-bench-"));
const dir = join(root, "fixture");
mkdirSync(dir);
buildFixture(dir);
const local = async (command: string) => {
  try {
    return { stdout: execSync(command, { encoding: "utf8", maxBuffer: Infinity }), stderr: "", code: 0 };
  } catch (error) {
    return { stdout: "", stderr: errMessage(error), code: 1 };
  }
};
const jobs: Array<{ c: BenchCase; job: () => Promise<Result> }> = [];
for (const c of picked.filter((c) => c.replay)) {
  const base = checkOut(dir, c);
  const validated = c.replay?.rules ? validate(dir, c) : undefined;
  const job = validated ? async () => validated : replay(dir, c, base, await readCheckout(local, dir, base));
  jobs.push({ c, job });
}

const results: Array<Result & { id: string; group: string }> = [];
await withTenant(randomUUID(), async () => {
  const running = jobs.map(({ job }) => job().catch((e): Result => ({ failed: [errMessage(e)], note: "" })));
  for (const [i, { c }] of jobs.entries()) {
    const result = await running[i]!;
    results.push({ id: c.id, group: c.group, ...result });
    console.log(`${result.failed.length ? "FAIL" : "pass"} ${c.id.padEnd(3)} ${result.note}`);
    for (const failure of result.failed) console.log(`         ${failure}`);
  }
});

const tally = [...new Set(results.map((result) => result.group))].map((group) => {
  const inGroup = results.filter((result) => result.group === group);
  return `${group} ${inGroup.filter((result) => !result.failed.length).length}/${inGroup.length}`;
});
const live = picked.filter((c) => !c.replay).map((c) => c.id);
const answers = join(root, "answers.json");
writeFileSync(answers, JSON.stringify(results, null, 2));
console.log(`\n${tally.join("  ")}`);
if (live.length) console.log(`not replayed, these need a live session: ${live.join(" ")}`);
console.log(`every answer in full: ${answers}`);
console.log(
  `cost $${costUsd.toFixed(2)} over ${calls} model calls (review ${reviewerRoute.modelId}, judge ${judgeRoute.modelId})`,
);
if (results.some((result) => result.failed.length)) process.exit(2);
