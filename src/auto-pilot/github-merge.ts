import type { BrokerResult } from "../api/credential-broker.ts";
import { errMessage } from "../util/errors.ts";

export type GitHubRequest = (path: string, body?: string) => Promise<BrokerResult>;

const pullQuery = `query ReviewedPull($owner: String!, $repo: String!, $number: Int!, $gate: Boolean!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id state headRefOid baseRefOid isMergeQueueEnabled isInMergeQueue
      ... @include(if: $gate) {
        mergeStateStatus
        commits(last: 1) { nodes { commit {
          oid
          statusCheckRollup {
            state
            contexts(first: 1) { checkRunCountsByState { state count } statusContextCountsByState { state count } }
          }
        } } }
        reviewThreads(first: 100, after: $after) { nodes { isResolved } pageInfo { hasNextPage endCursor } }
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

type Counts = { state: string; count: number }[];
type Rollup = { state: string; contexts: { checkRunCountsByState: Counts; statusContextCountsByState: Counts } };

function hasSuccess(counts: Counts | undefined) {
  return (
    Array.isArray(counts) && counts.some((c) => c?.state === "SUCCESS" && Number.isSafeInteger(c.count) && c.count > 0)
  );
}

async function pullPage(
  request: GitHubRequest,
  owner: string,
  repo: string,
  number: number,
  gate: boolean,
  after?: string,
) {
  const variables = { owner, repo, number, gate, after };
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
          mergeStateStatus: string;
          commits: { nodes: { commit: { oid: string; statusCheckRollup: Rollup | null } }[] };
          reviewThreads: {
            nodes: { isResolved: boolean }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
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
  for (;;) {
    const page = await pullPage(request, owner, repo, number, head !== undefined, after);
    if (head === undefined || "why" in page) return page;
    const pr = page.json;
    if (pr.state !== "OPEN" || pr.headRefOid !== head)
      return { why: `expected pull request ${number} open at ${head}, got ${pr.state} at ${pr.headRefOid}` };
    const commit = pr.commits?.nodes?.[0]?.commit;
    if (commit?.oid !== head) return { why: `expected checks on ${head}, got ${commit?.oid ?? "unavailable"}` };
    const rollup = commit.statusCheckRollup;
    if (rollup?.state !== "SUCCESS") return { why: `checks on ${head} are ${rollup?.state ?? "unavailable"}` };
    if (!hasSuccess(rollup.contexts?.checkRunCountsByState) && !hasSuccess(rollup.contexts?.statusContextCountsByState))
      return { why: `no passing checks on ${head}` };
    const threads = pr.reviewThreads;
    if (!Array.isArray(threads?.nodes) || typeof threads.pageInfo?.hasNextPage !== "boolean")
      return { why: "GitHub did not confirm the review threads" };
    if (threads.nodes.some((thread) => thread?.isResolved !== true)) return { why: "unresolved review threads" };
    if (pr.mergeStateStatus !== "CLEAN") return { why: `merge state is ${pr.mergeStateStatus ?? "unknown"}` };
    if (!threads.pageInfo.hasNextPage) return page;
    const cursor = threads.pageInfo.endCursor;
    if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) return { why: "incomplete review threads" };
    cursors.add(cursor);
    after = cursor;
  }
}

export async function compareBase(request: GitHubRequest, repo: string, base: string, head: string) {
  return read<{ merge_base_commit?: { sha?: string } }>(
    await request(`/repos/${repo}/compare/${base}...${head}?per_page=1`),
  );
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
