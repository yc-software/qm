import type { BrokerFetch, BrokerFetchResponse } from "../api/credential-broker.ts";
import type { MergeTarget } from "./merge-gate.ts";

export function isMergeConsentMessage(text: string): boolean {
  return /^merge [a-z0-9_.-]+\/[a-z0-9_.-]+#[1-9][0-9]* at (?:[0-9a-f]{40}|[0-9a-f]{64})(?: using (?:merge|squash|rebase))?$/i.test(
    text.trim(),
  );
}

const GITHUB_GRAPHQL = "https://api.github.com/graphql";
const PULL_STATE = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { id state headRefOid mergeStateStatus reviewDecision isMergeQueueEnabled isInMergeQueue }
  }
}`;
const ENQUEUE = `mutation($input: EnqueuePullRequestInput!) {
  enqueuePullRequest(input: $input) { mergeQueueEntry { id } }
}`;

function result(status: number, body: object): BrokerFetchResponse {
  return { status, contentType: "application/json", text: async () => JSON.stringify(body) };
}

export async function mergeWithConsent(
  fetch: BrokerFetch,
  target: MergeTarget,
  headers: Record<string, string>,
): Promise<BrokerFetchResponse> {
  const { owner, repo, number, sha, strategy } = target;
  const api = (query: string, variables: object) =>
    fetch(GITHUB_GRAPHQL, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
  const check = await api(PULL_STATE, { owner, repo, number });
  if (check.status !== 200) return check;
  const state = JSON.parse(await check.text());
  const pr = state?.data?.repository?.pullRequest;
  if (state?.errors?.length || !pr)
    return result(409, {
      message: "GitHub did not confirm the pull request's state; nothing was merged.",
      errors: state?.errors,
    });
  if (pr.headRefOid !== sha)
    return result(409, { message: "The pull request head changed. Review the new commit and ask again." });
  if (
    pr.state !== "OPEN" ||
    pr.mergeStateStatus !== "CLEAN" ||
    typeof pr.isMergeQueueEnabled !== "boolean" ||
    (pr.reviewDecision !== null && pr.reviewDecision !== "APPROVED")
  )
    return result(409, {
      message: "GitHub does not report an open, clean pull request. Nothing was merged.",
      mergeStateStatus: pr.mergeStateStatus,
      reviewDecision: pr.reviewDecision,
    });
  if (!pr.isMergeQueueEnabled)
    return fetch(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/merge`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ sha, ...(strategy ? { merge_method: strategy } : {}) }),
    });
  if (pr.isInMergeQueue === true) return result(200, { queued: true, merged: false });
  if (typeof pr.id !== "string") return result(409, { message: "GitHub did not return a pull request ID." });
  const enqueue = await api(ENQUEUE, { input: { pullRequestId: pr.id, expectedHeadOid: sha } });
  if (enqueue.status !== 200) return enqueue;
  const outcome = JSON.parse(await enqueue.text());
  return !outcome?.errors?.length && outcome?.data?.enqueuePullRequest?.mergeQueueEntry?.id
    ? result(200, { queued: true, merged: false })
    : result(409, { message: "GitHub did not confirm the queue entry.", errors: outcome?.errors });
}
