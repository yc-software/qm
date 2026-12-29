import type { ReviewRecord } from "../../src/auto-pilot/review.ts";

export const clearedReview = (cleared: string, from: string, repo = "o/r") => ({
  get: async (id: string): Promise<ReviewRecord | null> =>
    id === cleared
      ? {
          id,
          subject: { kind: "commit", repo, base: "main", from },
          verdict: "accept",
          findings: [],
          approvalRevision: "current",
          tier: { label: "review", decision: "low-risk", reasons: [] },
          answer: "",
          model: "test",
          by: "U1",
          at: 0,
        }
      : null,
});

export function check(conclusion = "SUCCESS", runNumber = 1, id = "build", runAttempt = 1, event = "pull_request") {
  const workflowRun = { workflow: { id }, event, runNumber, runAttempt };
  return { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion, checkSuite: { workflowRun } };
}

export function rollup(oid: string, ...nodes: object[]) {
  return { commit: { oid }, contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } };
}

export const githubPull = (headRefOid: string, baseRefOid: string, isMergeQueueEnabled = false) => ({
  data: {
    repository: {
      pullRequest: {
        id: "pr-from-github",
        state: "OPEN",
        headRefOid,
        baseRefOid,
        isMergeQueueEnabled,
        isInMergeQueue: false,
        mergeStateStatus: "CLEAN",
        statusCheckRollup: rollup(headRefOid, check()),
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    },
  },
});

export const gitlabMergeRequest = (diffHeadSha: string, fields: object = {}) => ({
  data: {
    project: {
      fullPath: "g/sub/r",
      mergeRequest: {
        id: "mr-from-gitlab",
        state: "opened",
        draft: false,
        diffHeadSha,
        targetBranch: "main",
        autoMergeEnabled: false,
        mergeTrainCar: null,
        detailedMergeStatus: "MERGEABLE",
        approvalsLeft: 0,
        headPipeline: { status: "SUCCESS", sha: diffHeadSha },
        discussions: {
          nodes: [{ resolvable: true, resolved: true }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
        ...fields,
      },
    },
  },
});
