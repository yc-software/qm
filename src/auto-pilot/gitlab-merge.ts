import type { BrokerResult } from "../api/credential-broker.ts";
import { read, type ForgeRequest, type ReadPull } from "./github-merge.ts";
import type { MergeTarget } from "./merge-gate.ts";
import { sleep } from "../util/async.ts";

const gitlabGraphqlPageMaximum = 100;
const mergeRequestQuery = `query ReviewedMergeRequest($project: ID!, $iid: String!, $gate: Boolean!, $after: String) {
  project(fullPath: $project) {
    fullPath
    mergeRequest(iid: $iid) {
      id state draft diffHeadSha targetBranch autoMergeEnabled mergeTrainCar { id }
      ... @include(if: $gate) {
        detailedMergeStatus approvalsLeft
        headPipeline { status sha }
        discussions(first: ${gitlabGraphqlPageMaximum}, after: $after) {
          nodes { resolvable resolved }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`;

interface MergeRequest {
  id: string;
  state: string;
  draft: boolean;
  diffHeadSha: string;
  targetBranch: string;
  autoMergeEnabled: boolean;
  mergeTrainCar: { id: string } | null;
  detailedMergeStatus?: string;
  approvalsLeft?: number | null;
  headPipeline?: { status: string; sha: string } | null;
  discussions?: {
    nodes: { resolvable: boolean; resolved: boolean }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

type Project = Pick<MergeTarget, "owner" | "repo">;

const projectPath = ({ owner, repo }: Project) => `${owner}/${repo}`;
const projectApi = (project: Project) => `/api/v4/projects/${encodeURIComponent(projectPath(project))}`;

async function mergeRequestPage(
  request: ForgeRequest,
  target: Omit<MergeTarget, "sha">,
  gate: boolean,
  after?: string,
) {
  const project = projectPath(target);
  const variables = { project, iid: String(target.number), gate, after };
  const answer = read<{
    errors?: unknown;
    data?: { project?: { fullPath: string; mergeRequest?: MergeRequest } };
  }>(await request("/api/graphql", JSON.stringify({ query: mergeRequestQuery, variables })));
  if ("why" in answer) return answer;
  const found = answer.json?.data?.project;
  const mr = found?.mergeRequest;
  if (
    answer.json?.errors !== undefined ||
    found?.fullPath.toLowerCase() !== project.toLowerCase() ||
    !mr?.id ||
    !mr.diffHeadSha ||
    !mr.targetBranch ||
    typeof mr.autoMergeEnabled !== "boolean" ||
    mr.mergeTrainCar === undefined
  )
    return {
      why: `GitLab did not confirm the merge request and its queue state: ${JSON.stringify(answer.json?.errors ?? { fullPath: found?.fullPath, ...mr, discussions: undefined })}`,
    };
  return { json: mr };
}

function mergeHold(mr: MergeRequest, head: string, train: boolean): string | undefined {
  if (mr.state !== "opened" || mr.diffHeadSha !== head)
    return `expected the merge request open at ${head}, got ${mr.state} at ${mr.diffHeadSha}`;
  if (mr.draft !== false) return "the merge request is a draft";
  if (mr.mergeTrainCar || mr.autoMergeEnabled)
    return "it is already on a merge train or set to auto-merge; check its status instead";
  if (mr.headPipeline?.status !== "SUCCESS")
    return `the pipeline for ${head} is ${mr.headPipeline?.status ?? "missing"}`;
  if (mr.approvalsLeft !== 0) return `required approvals are missing: ${mr.approvalsLeft ?? "unknown"} left`;
  const threads = mr.discussions;
  if (!Array.isArray(threads?.nodes) || typeof threads.pageInfo?.hasNextPage !== "boolean")
    return "GitLab did not confirm the discussions";
  if (threads.nodes.some((thread) => !thread || (thread.resolvable !== false && thread.resolved !== true)))
    return "unresolved discussions";
  const trainRebases = train && mr.detailedMergeStatus === "NEED_REBASE";
  if (mr.detailedMergeStatus !== "MERGEABLE" && !trainRebases)
    return `merge status is ${mr.detailedMergeStatus ?? "unknown"}`;
}

async function pipelineHold(request: ForgeRequest, target: Project, ran: string | undefined, head: string) {
  if (ran === head) return;
  const merged = read<{ parent_ids?: string[] }>(await request(`${projectApi(target)}/repository/commits/${ran}`));
  if ("why" in merged) return merged.why;
  if (!merged.json?.parent_ids?.includes(head)) return `the pipeline ran on ${ran}, not on ${head} or a merge of it`;
}

const STATES: Record<string, string> = { opened: "OPEN", merged: "MERGED", closed: "CLOSED" };

async function usesTrain(request: ForgeRequest, target: Project) {
  const project = read<{ merge_method?: string; merge_trains_enabled?: boolean }>(await request(projectApi(target)));
  if ("why" in project) return project;
  if (!project.json?.merge_method) return { why: "GitLab did not confirm how the project merges" };
  return { json: project.json.merge_trains_enabled === true };
}

const SETTLING = ["unchecked", "checking", "preparing", "approvals_syncing"];

async function settleMergeStatus(request: ForgeRequest, target: Omit<MergeTarget, "sha">) {
  for (let reads = 1; ; reads++) {
    const mr = read<{ detailed_merge_status?: string }>(
      await request(`${projectApi(target)}/merge_requests/${target.number}`),
    );
    if ("why" in mr || reads === 5 || !SETTLING.includes(mr.json?.detailed_merge_status ?? "")) return mr;
    await sleep(1000);
  }
}

export async function readMergeRequest(
  request: ForgeRequest,
  target: Omit<MergeTarget, "sha">,
  head?: string,
): Promise<{ json: ReadPull } | { why: string }> {
  const train = head === undefined ? { json: false } : await usesTrain(request, target);
  if ("why" in train) return train;
  const settled = head === undefined ? undefined : await settleMergeStatus(request, target);
  if (settled && "why" in settled) return settled;
  const cursors = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await mergeRequestPage(request, target, head !== undefined, after);
    if ("why" in page) return page;
    const mr = page.json;
    const why = head === undefined ? undefined : mergeHold(mr, head, train.json);
    if (why) return { why };
    const stale = head && !after ? await pipelineHold(request, target, mr.headPipeline?.sha, head) : undefined;
    if (stale) return { why: stale };
    const next = mr.discussions?.pageInfo;
    if (next?.hasNextPage) {
      if (!next.endCursor || cursors.has(next.endCursor)) return { why: "incomplete discussions" };
      cursors.add((after = next.endCursor));
      continue;
    }
    return {
      json: {
        id: mr.id,
        state: STATES[mr.state] ?? mr.state,
        headRefOid: mr.diffHeadSha,
        baseRefOid: `refs/heads/${mr.targetBranch}`,
        isInMergeQueue: mr.mergeTrainCar !== null || mr.autoMergeEnabled,
        isMergeQueueEnabled: train.json,
        isDraft: mr.draft,
      },
    };
  }
}

interface Diff {
  old_path: string;
  new_path: string;
  new_file: boolean;
  deleted_file: boolean;
  renamed_file: boolean;
  diff?: string;
}

function changedFile({ old_path, new_path, new_file, deleted_file, renamed_file, diff }: Diff) {
  let status = "modified";
  if (new_file) status = "added";
  else if (deleted_file) status = "removed";
  else if (renamed_file) status = "renamed";
  return { filename: new_path, ...(renamed_file ? { previous_filename: old_path } : {}), status, patch: diff };
}

export async function mergeBaseGitLab(request: ForgeRequest, project: Project, base: string, head: string) {
  const refs = [base, head].map((ref) => `refs[]=${encodeURIComponent(ref)}`).join("&");
  const found = read<{ id?: string }>(await request(`${projectApi(project)}/repository/merge_base?${refs}`));
  return "why" in found ? found : { json: { merge_base_commit: { sha: found.json?.id } } };
}

export async function compareGitLab(request: ForgeRequest, project: Project, base: string, head: string) {
  const [mergeBase, comparison] = await Promise.all([
    mergeBaseGitLab(request, project, base, head),
    request(`${projectApi(project)}/repository/compare?from=${base}&to=${head}&straight=true`),
  ]);
  if ("why" in mergeBase) return mergeBase;
  const compared = read<{ diffs?: Diff[]; compare_timeout?: boolean }>(comparison);
  if ("why" in compared) return compared;
  const { diffs, compare_timeout } = compared.json;
  if (compare_timeout !== false)
    return {
      why: `GitLab's comparison of ${head} timed out or passed its size limits (compare_timeout: ${compare_timeout})`,
    };
  return { json: { ...mergeBase.json, files: diffs?.map(changedFile) } };
}

export async function submitMergeRequest(
  request: ForgeRequest,
  target: MergeTarget,
  train: boolean,
): Promise<BrokerResult> {
  const api = projectApi(target);
  const body = JSON.stringify({ sha: target.sha });
  if (!train) return request(`${api}/merge_requests/${target.number}/merge`, body, "PUT");
  const result = await request(`${api}/merge_trains/merge_requests/${target.number}`, body);
  const relayed = result.json as { status?: number };
  if (relayed.status !== 201 && relayed.status !== 202) return result;
  return {
    ...result,
    json: { ...relayed, status: 202, body: JSON.stringify({ merged: false, state: "queued" }) },
  };
}
