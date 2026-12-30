import type { BrokerResult } from "../api/credential-broker.ts";
import { errMessage } from "../util/errors.ts";

export type GitHubRequest = (path: string, body?: string) => Promise<BrokerResult>;

const githubGraphqlConnectionMaximum = 100;
const pullQuery = `query ReviewedPull($owner: String!, $repo: String!, $number: Int!, $gate: Boolean!, $after: String, $checksAfter: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id state headRefOid baseRefOid isMergeQueueEnabled isInMergeQueue isDraft autoMergeRequest { enabledAt } createdAt headRefName headRepositoryOwner { login }
      headRef { associatedPullRequests(last: ${githubGraphqlConnectionMaximum}) { nodes { number createdAt repository { nameWithOwner } } pageInfo { hasPreviousPage } } }
      ... @include(if: $gate) {
        mergeStateStatus
        statusCheckRollup {
          commit { oid }
          contexts(first: ${githubGraphqlConnectionMaximum}, after: $checksAfter) {
            nodes {
              __typename
              ... on StatusContext { state context }
              ... on CheckRun { name status conclusion checkSuite { workflowRun { workflow { id } event runNumber runAttempt } } }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
        reviewThreads(first: ${githubGraphqlConnectionMaximum}, after: $after) { nodes { isResolved } pageInfo { hasNextPage endCursor } }
      }
    }
  }
}`;
const enqueueMutation = `mutation EnqueueReviewedPullRequest($input: EnqueuePullRequestInput!) {
  enqueuePullRequest(input: $input) { mergeQueueEntry { id } }
}`;

function read<T>(result: BrokerResult): { json: T } | { why: string } {
  const { status, body, error, message } = result.json as {
    status?: number;
    body?: string;
    error?: string;
    message?: string;
  };
  if (error) return { why: `${error}: ${message}` };
  if (status !== 200 || typeof body !== "string") return { why: `GitHub answered HTTP ${status}: ${body ?? ""}` };
  try {
    return { json: JSON.parse(body) as T };
  } catch (err) {
    return { why: `GitHub's answer was not JSON: ${errMessage(err)}: ${body}` };
  }
}

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
type WorkflowRun = { workflow: { id: string }; event: string; runNumber: number; runAttempt: number };
type Check =
  | { __typename: "StatusContext"; state: string; context: string }
  | {
      __typename: "CheckRun";
      name: string;
      status: string;
      conclusion: string | null;
      checkSuite: { workflowRun: WorkflowRun | null };
    };

function checkFailure(checks: Check[]): string | undefined {
  const passedPullRuns = new Map<string, WorkflowRun>();
  const key = (run: WorkflowRun, name: string) => JSON.stringify([run.workflow.id, name]);
  const newer = (a: WorkflowRun, b: WorkflowRun) =>
    a.runNumber === b.runNumber ? a.runAttempt > b.runAttempt : a.runNumber > b.runNumber;
  for (const check of checks) {
    if (check?.__typename !== "CheckRun") continue;
    const run = check.checkSuite?.workflowRun;
    if (run?.event !== "pull_request" || check.status !== "COMPLETED" || check.conclusion !== "SUCCESS") continue;
    if (
      !run.workflow?.id ||
      !check.name ||
      !Number.isSafeInteger(run.runNumber) ||
      !Number.isSafeInteger(run.runAttempt)
    )
      return "GitHub did not identify a workflow run";
    const id = key(run, check.name);
    const previous = passedPullRuns.get(id);
    if (!previous || newer(run, previous)) passedPullRuns.set(id, run);
  }
  let passed = false;
  for (const check of checks) {
    if (check?.__typename === "StatusContext") {
      if (check.state !== "SUCCESS") return `status ${check.context} is ${check.state}`;
    } else if (check?.__typename === "CheckRun") {
      if (check.status !== "COMPLETED") return `check ${check.name} is ${check.status}`;
      if (check.conclusion === "SKIPPED" || check.conclusion === "NEUTRAL") continue;
      if (check.conclusion !== "SUCCESS") {
        const run = check.checkSuite?.workflowRun;
        if (
          run?.event === "pull_request" &&
          run.workflow?.id &&
          Number.isSafeInteger(run.runNumber) &&
          Number.isSafeInteger(run.runAttempt)
        ) {
          const replacement = passedPullRuns.get(key(run, check.name));
          if (replacement && newer(replacement, run)) continue;
        }
        return `check ${check.name} concluded ${check.conclusion}`;
      }
    } else return "GitHub did not identify a check";
    passed = true;
  }
  return passed ? undefined : "no passing checks";
}

async function pullPage(
  request: GitHubRequest,
  owner: string,
  repo: string,
  number: number,
  gate: boolean,
  after?: string,
  checksAfter?: string,
) {
  const variables = { owner, repo, number, gate, after, checksAfter };
  const result = await request("/graphql", JSON.stringify({ query: pullQuery, variables }));
  const answer = read<{
    errors?: unknown;
    data?: {
      repository?: {
        pullRequest?: {
          id: string;
          state: string;
          headRefOid: string;
          baseRefOid: string;
          isMergeQueueEnabled: boolean;
          isInMergeQueue: boolean;
          isDraft: boolean;
          autoMergeRequest: { enabledAt: string } | null;
          createdAt: string;
          headRefName: string;
          headRepositoryOwner: { login: string } | null;
          headRef: {
            associatedPullRequests: {
              nodes: { number: number; createdAt: string; repository: { nameWithOwner: string } }[];
              pageInfo: { hasPreviousPage: boolean };
            };
          } | null;
          mergeStateStatus: string;
          statusCheckRollup: { commit: { oid: string }; contexts: Page<Check> } | null;
          reviewThreads: Page<{ isResolved: boolean }>;
        };
      };
    };
  }>(result);
  if ("why" in answer) return answer;
  const pr = answer.json?.data?.repository?.pullRequest;
  if (
    answer.json?.errors !== undefined ||
    typeof pr?.isMergeQueueEnabled !== "boolean" ||
    typeof pr.isInMergeQueue !== "boolean" ||
    typeof pr.headRefOid !== "string" ||
    !pr.headRefOid ||
    typeof pr.id !== "string" ||
    !pr.id
  )
    return { why: `GitHub did not confirm the pull request and queue setting: ${JSON.stringify(answer.json)}` };
  return { json: pr };
}

export async function readPull(request: GitHubRequest, owner: string, repo: string, number: number, head?: string) {
  const cursors = new Set<string>();
  let after: string | undefined;
  let checksAfter: string | undefined;
  const checks: Check[] = [];
  for (;;) {
    const page = await pullPage(request, owner, repo, number, head !== undefined, after, checksAfter);
    if (head === undefined || "why" in page) return page;
    const pr = page.json;
    if (pr.state !== "OPEN" || pr.headRefOid !== head)
      return { why: `expected pull request ${number} open at ${head}, got ${pr.state} at ${pr.headRefOid}` };
    const rollup = pr.statusCheckRollup;
    if (rollup?.commit?.oid !== head)
      return { why: `expected checks on ${head}, got ${rollup?.commit?.oid ?? "unavailable"}` };
    const contexts = rollup.contexts;
    if (!Array.isArray(contexts?.nodes) || typeof contexts.pageInfo?.hasNextPage !== "boolean")
      return { why: "GitHub did not confirm the checks" };
    const threads = pr.reviewThreads;
    if (!Array.isArray(threads?.nodes) || typeof threads.pageInfo?.hasNextPage !== "boolean")
      return { why: "GitHub did not confirm the review threads" };
    if (threads.nodes.some((thread) => thread?.isResolved !== true)) return { why: "unresolved review threads" };
    if (pr.mergeStateStatus !== "CLEAN") return { why: `merge state is ${pr.mergeStateStatus ?? "unknown"}` };
    if (!threads.pageInfo.hasNextPage) checks.push(...contexts.nodes);
    if (!threads.pageInfo.hasNextPage && !contexts.pageInfo.hasNextPage) {
      const why = checkFailure(checks);
      return why ? { why } : page;
    }
    const next = threads.pageInfo.hasNextPage ? threads : contexts;
    const cursor = next.pageInfo.endCursor;
    const key = `${next === threads ? "threads" : "checks"}:${cursor}`;
    if (typeof cursor !== "string" || !cursor || cursors.has(key))
      return { why: "incomplete review threads or checks" };
    cursors.add(key);
    if (threads.pageInfo.hasNextPage) after = cursor;
    else checksAfter = cursor;
  }
}

export async function compareBase(request: GitHubRequest, repo: string, base: string, head: string) {
  return read<{
    merge_base_commit?: { sha?: string };
    files?: { filename: string; previous_filename?: string; status: string; patch?: string }[];
  }>(await request(`/repos/${repo}/compare/${base}...${head}?per_page=1`));
}

export async function markReady(request: GitHubRequest, pullRequestId: string, head: string): Promise<BrokerResult> {
  const query = `mutation ReadyReviewedPull($input: MarkPullRequestReadyForReviewInput!) {
    markPullRequestReadyForReview(input: $input) { pullRequest { id isDraft headRefOid } }
  }`;
  const result = await request("/graphql", JSON.stringify({ query, variables: { input: { pullRequestId } } }));
  if ((result.json as { status?: number }).status !== 200) return result;
  const answer = read<{
    errors?: unknown;
    data?: { markPullRequestReadyForReview?: { pullRequest?: { id: string; isDraft: boolean; headRefOid: string } } };
  }>(result);
  if ("why" in answer) return { status: 502, json: { error: "ready_unconfirmed", message: answer.why } };
  const pr = answer.json?.data?.markPullRequestReadyForReview?.pullRequest;
  if (answer.json?.errors !== undefined || pr?.id !== pullRequestId || pr.isDraft !== false || pr.headRefOid !== head)
    return {
      status: 502,
      json: { error: "ready_unconfirmed", message: `Recheck the PR: ${JSON.stringify(answer.json)}` },
    };
  return result;
}

export async function enqueuePull(
  request: GitHubRequest,
  pullRequestId: string,
  expectedHeadOid: string,
): Promise<BrokerResult> {
  const result = await request(
    "/graphql",
    JSON.stringify({ query: enqueueMutation, variables: { input: { pullRequestId, expectedHeadOid } } }),
  );
  const relayed = result.json as { status?: number };
  if (relayed.status !== 200) return result;
  const answer = read<{ errors?: unknown; data?: { enqueuePullRequest?: { mergeQueueEntry?: { id?: unknown } } } }>(
    result,
  );
  const response = "json" in answer ? answer.json : undefined;
  const id = response?.data?.enqueuePullRequest?.mergeQueueEntry?.id;
  if (typeof id === "string" && id && response?.errors === undefined)
    return {
      ...result,
      json: { ...relayed, status: 202, body: JSON.stringify({ merged: false, state: "queued", entryId: id }) },
    };
  const status = !id && Array.isArray(response?.errors) && response.errors.length ? 422 : 502;
  return { ...result, json: { ...relayed, status } };
}
