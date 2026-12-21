import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CI_JOBS = [
  "Select tests",
  "Core typecheck",
  "Core",
  "CLI",
  "Lint",
  "Production dependency audit",
  "Core Postgres tests",
  "Web UI plugin",
  "Auth plugin",
  "Portal plugin",
];
export const PR_JOBS = [...CI_JOBS, "Co-author trailers", "Certify tested tree"];
const success = (item: any) => item?.status === "completed" && item.conclusion === "success";
const sha = (value: unknown) => assert.match(String(value), /^[a-f0-9]{40}$/);
const workflow = ".github/workflows/cicd.yml";
const codeql = "dynamic/github-code-scanning/codeql";

type Api = (path: string) => Promise<any>;

export class ReuseRefused extends Error {}

function refuse(reason: string): never {
  throw new ReuseRefused(reason);
}

export function readReceipt(log: string) {
  const receipts = [...log.matchAll(/^\S+ QM_CI_TREE=(\{[^\r\n]+\})\r?$/gm)];
  assert.equal(receipts.length, 1);
  const proof = JSON.parse(receipts[0]![1]!);
  sha(proof.sha);
  sha(proof.tree);
  assert.ok(Number.isSafeInteger(proof.runId) && Number.isSafeInteger(proof.attempt));
  return proof;
}

async function passed(api: Api, run: any, names: string[]) {
  const jobs = await api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (jobs.total_count > 100) refuse(`run ${run.id} has more than 100 jobs`);
  for (const name of names) {
    const matches = jobs.jobs.filter((job: any) => job.name === name);
    if (
      matches.length !== 1 ||
      !success(matches[0]) ||
      matches[0].run_id !== run.id ||
      matches[0].run_attempt !== run.run_attempt ||
      matches[0].head_sha !== run.head_sha
    )
      refuse(`job "${name}" did not pass exactly once in run ${run.id} attempt ${run.run_attempt}`);
  }
  return jobs.jobs;
}

export async function mergeQueueCi(api: Api, repository: string, release: string) {
  sha(release);
  const page = await api(`actions/workflows/cicd.yml/runs?event=merge_group&head_sha=${release}&per_page=100`);
  if (page.total_count > 100) refuse("more than 100 merge group runs for the release");
  const run = page.workflow_runs.sort(
    (a: any, b: any) => b.run_number - a.run_number || b.run_attempt - a.run_attempt,
  )[0];
  if (
    !run ||
    (run.status === "completed" && run.conclusion !== "success") ||
    run.event !== "merge_group" ||
    run.path !== workflow ||
    run.head_sha !== release ||
    !run.head_branch?.startsWith("gh-readonly-queue/main/") ||
    run.head_repository?.full_name !== repository ||
    run.repository?.full_name !== repository ||
    !Number.isSafeInteger(run.id) ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt < 1
  )
    refuse("no unfailed merge group run of cicd.yml for the release on a main queue branch of this repository");
  await passed(api, run, CI_JOBS);
  return { sha: release, ci: { runId: run.id, attempt: run.run_attempt } };
}

export function queuedPull(ref: string) {
  const match = ref.match(/^refs\/heads\/gh-readonly-queue\/main\/pr-(\d+)-[a-f0-9]{40}$/);
  return match ? Number(match[1]) : undefined;
}

export async function reusableCi(
  api: Api,
  log: (id: number) => Promise<string>,
  repository: string,
  release: string,
  number: number | undefined,
  now = Date.now(),
) {
  sha(release);
  if (number === undefined) refuse("not a merge queue ref for main");
  const commit = await api(`commits/${release}`);
  if (commit.parents.length !== 1) refuse("the release is not a single-parent commit");
  const base = commit.parents[0].sha;
  const pull = await api(`pulls/${number}`);
  if (
    pull.state !== "open" ||
    pull.base.ref !== "main" ||
    pull.head.repo?.full_name !== repository ||
    pull.base.repo?.full_name !== repository
  )
    refuse(`PR ${number} is not an open same-repository PR into main`);
  sha(pull.head.sha);
  for (const path of [workflow, "scripts/reuse-ci.ts"]) {
    const [before, after] = await Promise.all([base, release].map((ref) => api(`contents/${path}?ref=${ref}`)));
    if (before.type !== "file" || before.sha !== after.sha) refuse(`${path} changed between base and release`);
  }
  const page = await api(`actions/workflows/cicd.yml/runs?event=pull_request&head_sha=${pull.head.sha}&per_page=100`);
  if (page.total_count > 100) refuse("more than 100 PR runs for the PR head");
  const run = page.workflow_runs
    .filter((run: any) => run.head_branch === pull.head.ref)
    .sort((a: any, b: any) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0];
  if (
    !run ||
    !success(run) ||
    run.event !== "pull_request" ||
    run.path !== workflow ||
    run.head_sha !== pull.head.sha ||
    run.head_repository?.full_name !== repository ||
    run.repository?.full_name !== repository ||
    !Number.isSafeInteger(run.id) ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt < 1
  )
    refuse("the latest PR run of cicd.yml for the PR head is missing, unsuccessful or from another repository");
  const age = now - Date.parse(run.created_at);
  if (!Number.isFinite(age) || age < 0 || age > 24 * 60 * 60_000) refuse(`PR run ${run.id} is older than 24 hours`);
  const jobs = await passed(api, run, PR_JOBS);
  const receiptJob = jobs.find((job: any) => job.name === "Certify tested tree");
  for (const name of ["Validate receipt eligibility", "Checkout tested commit", "Record the immutable tested tree"]) {
    const steps = receiptJob.steps.filter((step: any) => step.name === name);
    if (steps.length !== 1 || !success(steps[0])) refuse(`receipt step "${name}" did not pass exactly once`);
  }
  assert.ok(Number.isSafeInteger(receiptJob.id));
  const receipt = readReceipt(await log(receiptJob.id));
  if (receipt.runId !== run.id || receipt.attempt !== run.run_attempt || receipt.pr !== pull.number)
    refuse("the tested-tree receipt names another run, attempt or PR");
  const tested = await api(`commits/${receipt.sha}`);
  if (
    tested.sha !== receipt.sha ||
    tested.commit.tree.sha !== receipt.tree ||
    tested.commit.tree.sha !== commit.commit.tree.sha ||
    tested.parents.length !== 2 ||
    tested.parents[0].sha !== base ||
    tested.parents[1].sha !== pull.head.sha
  )
    refuse("the tested commit's tree or parents differ from the release");
  const scans = await api(`actions/runs?event=dynamic&head_sha=${pull.head.sha}&per_page=100`);
  if (scans.total_count > 100) refuse("more than 100 dynamic runs for the PR head");
  const scan = scans.workflow_runs
    .filter((scan: any) => scan.path === codeql && scan.head_branch === `refs/pull/${pull.number}/head`)
    .sort((a: any, b: any) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0];
  if (
    !scan ||
    !success(scan) ||
    scan.head_sha !== pull.head.sha ||
    scan.repository?.full_name !== repository ||
    !Number.isSafeInteger(scan.id) ||
    !Number.isSafeInteger(scan.run_attempt)
  )
    refuse("no successful CodeQL scan of the PR head");
  const fresh = await api(`actions/runs/${run.id}`);
  if (!success(fresh) || fresh.run_attempt !== run.run_attempt || fresh.head_sha !== run.head_sha)
    refuse(`PR run ${run.id} changed since it was read`);
  return {
    sha: release,
    tree: tested.commit.tree.sha,
    pr: pull.number,
    testedSha: tested.sha,
    ci: { runId: run.id, attempt: run.run_attempt },
    codeql: { runId: scan.id, attempt: scan.run_attempt },
  };
}

async function main() {
  const {
    GITHUB_TOKEN,
    GITHUB_REPOSITORY,
    GITHUB_SHA,
    GITHUB_OUTPUT,
    GITHUB_STEP_SUMMARY,
    GITHUB_REF,
    GITHUB_EVENT_NAME,
  } = process.env;
  assert.ok(GITHUB_REPOSITORY && GITHUB_SHA && GITHUB_TOKEN && GITHUB_OUTPUT && GITHUB_REF);
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const url = (path: string) => `https://api.github.com/repos/${GITHUB_REPOSITORY}/${path}`;
  const api = async (path: string) => {
    const response = await fetch(url(path), {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(`CI provenance unavailable (${response.status} ${path}): ${await response.text()}`);
    return response.json();
  };
  let proof;
  let refusal = "";
  try {
    if (GITHUB_EVENT_NAME === "push") proof = await mergeQueueCi(api, GITHUB_REPOSITORY, GITHUB_SHA);
    else
      proof = await reusableCi(
        api,
        async (id) => {
          const redirect = await fetch(url(`actions/jobs/${id}/logs`), {
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(15_000),
          });
          assert.equal(redirect.status, 302);
          const location = new URL(redirect.headers.get("location")!);
          assert.equal(location.protocol, "https:");
          const response = await fetch(location, { redirect: "error", signal: AbortSignal.timeout(15_000) });
          assert.ok(response.ok && response.body);
          let text = "";
          for await (const chunk of response.body) {
            text += Buffer.from(chunk).toString("utf8");
            assert.ok(text.length < 128 * 1024);
          }
          return text;
        },
        GITHUB_REPOSITORY,
        GITHUB_SHA,
        queuedPull(GITHUB_REF),
      );
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
    console.log(`No reusable CI proof: ${refusal}`);
  }
  if (proof) console.log(`QM_CI_REUSE=${JSON.stringify(proof)}`);
  appendFileSync(GITHUB_OUTPUT, `reusable=${Boolean(proof)}\n`);
  if (GITHUB_STEP_SUMMARY)
    appendFileSync(
      GITHUB_STEP_SUMMARY,
      proof
        ? `Reusing CI from https://github.com/${GITHUB_REPOSITORY}/actions/runs/${proof.ci.runId}/attempts/${proof.ci.attempt}.\n`
        : `No exact tested tree proof (${refusal}); running CI.\n`,
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
