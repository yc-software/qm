import type { BrokerResult } from "../api/credential-broker.ts";
import { read, type ForgeRequest, type ReadPull } from "./github-merge.ts";
import type { MergeTarget } from "./merge-gate.ts";
import { GITLAB } from "../credentials/git-remotes.ts";
import { isCommit } from "../util/git.ts";
import { pullNumber, segments } from "./broker-request.ts";

const gitlabGraphqlPageMaximum = 100;
const mergeRequestQuery = `query ReviewedMergeRequest($project: ID!, $iid: String!, $gate: Boolean!, $after: String) {
  project(fullPath: $project) {
    fullPath
    mergeRequest(iid: $iid) {
      id state draft diffHeadSha sourceBranch sourceProject { fullPath } targetBranch autoMergeEnabled mergeTrainCar { id }
      ... @include(if: $gate) {
        detailedMergeStatus approvalsLeft
        headPipeline { status sha mergeRequestEventType }
        discussions(first: ${gitlabGraphqlPageMaximum}, after: $after) {
          nodes { resolvable resolved }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`;

interface Pipeline {
  status: string;
  sha: string;
  mergeRequestEventType: string | null;
}

interface MergeRequest {
  id: string;
  state: string;
  draft: boolean;
  diffHeadSha: string;
  sourceBranch: string;
  sourceProject?: { fullPath: string } | null;
  targetBranch: string;
  autoMergeEnabled: boolean;
  mergeTrainCar: { id: string } | null;
  detailedMergeStatus?: string;
  approvalsLeft?: number | null;
  headPipeline?: Pipeline | null;
  discussions?: {
    nodes: { resolvable: boolean; resolved: boolean }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

type Project = Pick<MergeTarget, "owner" | "repo">;

const projectPath = ({ owner, repo }: Project) => `${owner}/${repo}`;
const projectApi = (project: Project) => `/api/v4/projects/${encodeURIComponent(projectPath(project))}`;

export function gitlabProject(url: URL) {
  const [api, version, projects, project = "", resource, ...rest] = url.pathname.slice(1).split("/");
  const groups = segments(project);
  const repo = groups.pop();
  if (
    url.origin !== `https://${GITLAB.host}` ||
    url.search ||
    url.hash ||
    `${api}/${version}/${projects}/${resource}` !== "api/v4/projects/merge_requests" ||
    !repo ||
    !groups.length ||
    project.toLowerCase() !== encodeURIComponent([...groups, repo].join("/")).toLowerCase()
  )
    return null;
  return { project: { host: GITLAB.host, owner: groups.join("/"), repo }, rest };
}

export function mergeRequestFromUrl(url: URL): Omit<MergeTarget, "sha"> | null {
  const found = gitlabProject(url);
  const number = pullNumber(found?.rest[0]);
  return found && number && found.rest.length === 2 && found.rest[1] === "merge" ? { ...found.project, number } : null;
}

interface RestMergeRequest {
  iid: number;
  sha: string;
  state: string;
  draft: boolean;
  target_branch: string;
  source_project_id: number;
  target_project_id: number;
  references: { full: string };
}

export function openedProject(source: Project, answer: unknown): Project {
  const mr = answer as Partial<RestMergeRequest> | undefined;
  const path = mr?.references?.full?.split("!")[0]?.split("/") ?? [];
  const repo = path.pop();
  if (!repo || !path.length || mr?.source_project_id === mr?.target_project_id) return source;
  return { owner: path.join("/"), repo };
}

export function restMergeRequest(project: Project, answer: unknown) {
  const mr = answer as Partial<RestMergeRequest> | undefined;
  if (
    !mr ||
    !Number.isSafeInteger(mr.iid) ||
    !isCommit(mr.sha) ||
    typeof mr.state !== "string" ||
    typeof mr.draft !== "boolean" ||
    !mr.target_branch ||
    !mr.source_project_id ||
    !mr.target_project_id ||
    mr.references?.full?.toLowerCase() !== `${projectPath(project)}!${mr.iid}`.toLowerCase()
  )
    return;
  return {
    number: mr.iid!,
    sha: mr.sha,
    open: mr.state === "opened",
    draft: mr.draft,
    base: `refs/heads/${mr.target_branch}`,
    sameProject: mr.source_project_id === mr.target_project_id,
  };
}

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

const MERGED_PIPELINES = ["MERGED_RESULT", "MERGE_TRAIN"];

async function pipelineHold(request: ForgeRequest, target: Project, mr: MergeRequest, head: string) {
  const pipeline = mr.headPipeline!;
  const ran = pipeline.sha;
  if (ran === head) return;
  const why = `the pipeline ran on ${ran}, not on ${head} or GitLab's merge of it into the target branch`;
  if (!MERGED_PIPELINES.includes(pipeline.mergeRequestEventType ?? "")) return why;
  const merged = read<{ parent_ids?: string[] }>(await request(`${projectApi(target)}/repository/commits/${ran}`));
  if ("why" in merged) return `could not read the pipeline's commit ${ran}: ${merged.why}`;
  const parents = merged.json?.parent_ids;
  if (parents?.length !== 2 || parents[1] !== head) return why;
  const base = await mergeBaseGitLab(request, target, `refs/heads/${mr.targetBranch}`, parents[0]!);
  if ("why" in base) return `could not check that ${parents[0]} is on ${mr.targetBranch}: ${base.why}`;
  if (base.json.merge_base_commit.sha !== parents[0])
    return `the pipeline ran on a merge into ${parents[0]}, which is not on ${mr.targetBranch}`;
}

const STATES: Record<string, string> = { opened: "OPEN", merged: "MERGED", closed: "CLOSED" };

async function usesTrain(request: ForgeRequest, target: Project): Promise<{ json: boolean } | { why: string }> {
  const project = read<{ merge_method?: string; merge_trains_enabled?: boolean }>(await request(projectApi(target)));
  if ("why" in project) return { why: `could not read the project's merge settings: ${project.why}` };
  if (!project.json?.merge_method) return { why: "GitLab did not confirm how the project merges" };
  return { json: project.json.merge_trains_enabled === true };
}

const SETTLING = ["unchecked", "checking", "preparing", "approvals_syncing"];

async function settlingHold(request: ForgeRequest, target: Omit<MergeTarget, "sha">) {
  const mr = read<{ detailed_merge_status?: string }>(
    await request(`${projectApi(target)}/merge_requests/${target.number}`),
  );
  if ("why" in mr) return `could not read its merge status: ${mr.why}`;
  const status = mr.json?.detailed_merge_status ?? "";
  if (SETTLING.includes(status))
    return `GitLab is still working out whether it can merge (${status}); wait a few seconds and send the merge again`;
}

export async function readMergeRequest(
  request: ForgeRequest,
  target: Omit<MergeTarget, "sha">,
  head?: string,
): Promise<{ json: ReadPull } | { why: string }> {
  const train = head === undefined ? { json: false } : await usesTrain(request, target);
  if ("why" in train) return train;
  const settling = head === undefined ? undefined : await settlingHold(request, target);
  if (settling) return { why: settling };
  const cursors = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await mergeRequestPage(request, target, head !== undefined, after);
    if ("why" in page) return page;
    const mr = page.json;
    const why = head === undefined ? undefined : mergeHold(mr, head, train.json);
    if (why) return { why };
    const stale = head && !after ? await pipelineHold(request, target, mr, head) : undefined;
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
        headRefName: mr.sourceBranch,
        headRepositoryOwner: { login: mr.sourceProject?.fullPath ?? projectPath(target) },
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
