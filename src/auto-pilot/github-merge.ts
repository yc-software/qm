import type { BrokerResult } from "../api/credential-broker.ts";
import { errMessage } from "../util/errors.ts";

export type GitHubRequest = (path: string, body?: string) => Promise<BrokerResult>;

const pullQuery = `query ReviewedPull($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { id state headRefOid baseRefOid isMergeQueueEnabled isInMergeQueue }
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

export async function readPull(request: GitHubRequest, owner: string, repo: string, number: number) {
  const result = await request("/graphql", JSON.stringify({ query: pullQuery, variables: { owner, repo, number } }));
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
