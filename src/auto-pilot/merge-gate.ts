import { GITHUB, GITLAB, gitRemoteAt, repositoryName, type GitHost } from "../credentials/git-remotes.ts";
import { swallow } from "../util/errors.ts";
import { json, pullNumber, segments } from "./broker-request.ts";
import { gitlabHold, isGitLab } from "./gitlab-hold.ts";
import {
  compareGitLab,
  gitlabProject,
  mergeBaseGitLab,
  mergeRequestFromUrl,
  readMergeRequest,
  restMergeRequest,
} from "./gitlab-merge.ts";
import { compareBase, githubProject, readPull, type ForgeRequest } from "./github-merge.ts";
import { cleared, mergeable, type ReviewStore } from "./review.ts";
import { isCommit } from "../util/git.ts";

type Pull = Omit<MergeTarget, "sha">;
type Merge = { heads: string[]; pull: Pull; ready: boolean } | { refused: string };

const endsWith = (segs: string[], under: string, kind: string) =>
  segs.length >= 4 && segs.at(-1) === "merge" && segs.at(-3) === kind && segs.slice(0, -3).includes(under);

function bodyField(body: string | undefined, key: string): unknown[] {
  const parsed = json(body);
  return parsed && key in parsed ? [parsed[key]] : [];
}

function graphqlWrite(url: URL, body: string | undefined): boolean {
  if (isGitLab(url) && url.search) return true;
  try {
    return JSON.stringify(JSON.parse(body ?? "")).includes("mutation");
  } catch {
    return isGitLab(url) || Boolean(body?.includes("mutation"));
  }
}

function mergeRequest(method: string, url: URL, body: string | undefined): Merge | null {
  const segs = segments(url.pathname);
  const m = method.toUpperCase();
  const remote = gitRemoteAt(url.hostname);
  if (!remote) return null;
  const github = remote === GITHUB;
  const graphql = github ? segs.at(-1) === "graphql" : segs.length === 2 && segs[1]!.split(".")[0] === "graphql";
  if (m === "POST" && graphql && graphqlWrite(url, body))
    return {
      refused:
        "auto-pilot turns may only read GitHub and GitLab through GraphQL; make writes with the REST API, and a merge with the reviewed head as sha",
    };
  if (!github) {
    if (m === "GET" || graphql || !isGitLab(url)) return null;
    const { refused, merge, create } = gitlabHold(m, url, body);
    if (refused) return { refused };
    if (create && !gitlabProject(url))
      return { refused: "POST to /api/v4/projects/<URL-encoded project path>/merge_requests" };
    if (!merge) return null;
    const pull = m === "PUT" ? mergeRequestFromUrl(url) : null;
    return pull
      ? { heads: bodyField(body, "sha").map(String), pull, ready: false }
      : { refused: "PUT to /api/v4/projects/<URL-encoded project path>/merge_requests/<number>/merge" };
  }
  if (m === "POST" && segs.at(-1) === "pulls" && !githubProject(url))
    return { refused: "POST to https://api.github.com/repos/<owner>/<repository>/pulls" };
  if (m === "POST" && segs.length >= 4 && segs.at(-1) === "merges" && segs.slice(0, -3).includes("repos"))
    return { refused: "a branch merge skips the pull request and its review" };
  const repo = segs.indexOf("repos");
  if (m !== "GET" && repo >= 0 && ["contents", "git"].includes(segs[repo + 3] ?? ""))
    return {
      refused:
        "code leaves this computer only by git push, past the review gate, never by writing commits through the API",
    };
  const ready = m === "POST" && segs.at(-3) === "pulls" && segs.at(-1) === "ready";
  if (ready || (m === "PUT" && endsWith(segs, "repos", "pulls"))) {
    const pull = pullFromUrl(url, segs, ready ? "ready" : "merge");
    return pull
      ? { heads: bodyField(body, "sha").map(String), pull, ready }
      : { refused: "the GitHub pull request could not be identified" };
  }
  return null;
}

function pullFromUrl(url: URL, segs = segments(url.pathname), operation = "merge"): Pull | null {
  if (isGitLab(url)) return mergeRequestFromUrl(url);
  const [root, owner, project, resource, pull, action] = segs;
  const number = pullNumber(pull);
  if (
    url.origin !== "https://api.github.com" ||
    url.search ||
    url.hash ||
    segs.length !== 6 ||
    root !== "repos" ||
    !owner ||
    !project ||
    resource !== "pulls" ||
    !number ||
    action !== operation
  )
    return null;
  return { host: GITHUB.host, owner, repo: project, number };
}

export async function verifiedPullContext(
  target: MergeTarget,
  base: unknown,
  github: ForgeRequest,
  reviews: Pick<ReviewStore, "get"> | undefined,
  read?: { mergeUrl: URL; actorId: string },
) {
  const review = await reviewedHead(target, reviews);
  if (typeof review === "string") return read ? undefined : review;
  if (read) {
    if (review.record.by !== read.actorId || mergeable(review.record)) return;
    const verified = await mergeStatus(read.mergeUrl, target.sha, github);
    if ("error" in verified.json) return `HTTP ${verified.status}: ${verified.json.error}`;
    if (!("openTarget" in verified) || !verified.openTarget || verified.base !== base) return;
  }
  const context = { ...target, from: review.subject.from! };
  const compared = await reviewedBase(github, base, context, review.slug);
  return typeof compared === "string" ? compared : context;
}

function readBody(result: unknown) {
  const { status, body, truncated } = result as { status?: number; body?: string; truncated?: boolean };
  return status === 200 && !truncated && typeof body === "string" ? json(body) : undefined;
}

export function pullStatusRead(url: URL, result: unknown) {
  const gitlab = isGitLab(url);
  if (!gitlab && (url.origin !== "https://api.github.com" || url.search || url.hash)) return;
  if (!gitlab && !url.pathname.startsWith("/repos/")) return;
  const mergeUrl = new URL(url);
  mergeUrl.pathname += "/merge";
  const pull = pullFromUrl(mergeUrl);
  if (gitlab) {
    const mr = pull && restMergeRequest(pull, readBody(result));
    return mr?.open && !mr.draft && mr.number === pull!.number
      ? { mergeUrl, target: { ...pull!, sha: mr.sha }, base: mr.base }
      : undefined;
  }
  if (!pull || url.pathname.toLowerCase() !== `/repos/${pull.owner}/${pull.repo}/pulls/${pull.number}`) return;
  const pr = readBody(result);
  const head = pr?.head as { sha?: unknown } | undefined;
  const base = pr?.base as { sha?: unknown; repo?: { full_name?: unknown } } | undefined;
  if (
    pr?.state !== "open" ||
    pr.draft !== false ||
    pr.number !== pull.number ||
    typeof pr.url !== "string" ||
    pr.url.toLowerCase() !== url.href.toLowerCase() ||
    typeof base?.repo?.full_name !== "string" ||
    base.repo.full_name.toLowerCase() !== `${pull.owner}/${pull.repo}` ||
    !isCommit(head?.sha) ||
    !isCommit(base.sha)
  )
    return;
  return { mergeUrl, target: { ...pull, sha: head.sha }, base: base.sha };
}

export interface MergeTarget {
  host: GitHost;
  owner: string;
  repo: string;
  number: number;
  sha: string;
}

export async function mergeStatus(url: URL, sha: unknown, github: ForgeRequest) {
  const pull = pullFromUrl(url);
  if (!pull || !isCommit(sha))
    return {
      status: 400,
      json: { error: "bad_request", message: "Supply the GitHub PR or GitLab MR merge URL and full reviewed head." },
    };
  const read = await readTarget(github, pull);
  if ("why" in read) return { status: 502, json: { error: "merge_status_unavailable", message: read.why } };
  const pr = read.json;
  let state: string;
  if (pr.headRefOid !== sha) state = "head_changed";
  else if (pr.state === "MERGED") state = "merged";
  else if (pr.state === "CLOSED") state = "closed";
  else if (pr.state === "OPEN") state = pr.isInMergeQueue ? "queued" : "not_queued";
  else
    return {
      status: 502,
      json: { error: "merge_status_unavailable", message: `Unexpected pull request state: ${pr.state}` },
    };
  const body = JSON.stringify({ merged: state === "merged", state, head: pr.headRefOid });
  return {
    status: 200,
    json: { status: 200, contentType: "application/json", body },
    ...(state === "not_queued" && pr.isInMergeQueue === false
      ? { openTarget: { ...pull, sha }, base: pr.baseRefOid }
      : {}),
  };
}

const readTarget = (request: ForgeRequest, pull: Pull, head?: string) =>
  pull.host === GITLAB.host
    ? readMergeRequest(request, pull, head)
    : readPull(request, pull.owner, pull.repo, pull.number, head);

export async function reviewedHead(
  { host, owner, repo, sha }: MergeTarget,
  reviews: Pick<ReviewStore, "get"> | undefined,
  fullAutonomy = false,
) {
  if (!reviews) return "auto-pilot holds this merge: QM keeps no review records here.";
  const record = await reviews.get(sha);
  if (fullAutonomy && (!record || !cleared(record)))
    return `auto-pilot holds this merge: commit ${sha} has no QM review with every finding fixed or waived. Review it with auto_pilot, settle what it finds, and merge again.`;
  if (!record || (!fullAutonomy && record.verdict !== "accept"))
    return `auto-pilot holds this merge: commit ${sha} has no clean accept with a low-risk tier from QM. Leave the pull request open for a human.`;
  const subject = record.subject;
  if (subject.kind !== "commit")
    return "auto-pilot holds this merge: QM's review covers a published app, not a commit.";
  const slug = repositoryName(host, [...owner.split("/"), repo].map(encodeURIComponent));
  if (subject.repo.toLowerCase() !== slug.toLowerCase())
    return `auto-pilot holds this merge: QM reviewed this commit for ${subject.repo}, not ${slug}.`;
  if (!subject.from)
    return "auto-pilot holds this merge: QM reviewed this commit without a base. Review it against the pull request's target branch.";
  return { record, subject, slug };
}

async function reviewedBase(github: ForgeRequest, base: unknown, target: ReviewedTarget, slug: string) {
  const { sha, number, from } = target;
  const gitlab = target.host === GITLAB.host;
  if (typeof base !== "string" || !(gitlab || isCommit(base)))
    return `auto-pilot holds this merge: the host did not name pull request ${number}'s base commit.`;
  if (base === from) return;
  const compared = await (gitlab ? mergeBaseGitLab(github, target, base, sha) : compareBase(github, slug, base, sha));
  if ("why" in compared)
    return `auto-pilot holds this merge: QM could not compare the pull request's base: ${compared.why}.`;
  const mergeBase = compared.json?.merge_base_commit?.sha;
  if (mergeBase !== from)
    return `auto-pilot holds this merge: the pull request now diverges from ${mergeBase ?? "an unknown commit"}, but QM reviewed the diff from ${from}. Review it again.`;
  return compared;
}

const githubCompareFileLimit = 300;

type Comparison = Awaited<ReturnType<typeof compareBase>>;

function reviewedChanges(compared: Comparison, base: string, sha: string, fileLimit = Infinity) {
  if ("why" in compared) return compared;
  const files = compared.json?.files;
  if (Array.isArray(files) && files.length >= fileLimit)
    return {
      why: `the ${fileLimit}-file comparison limit may hide changes at ${sha}: https://docs.github.com/rest/commits/commits#compare-two-commits`,
    };
  if (compared.json?.merge_base_commit?.sha !== base)
    return { why: `the host did not confirm the reviewed base at ${sha}` };
  if (!Array.isArray(files) || !files.length) return { why: `the host returned no files at ${sha}` };
  if (
    files.some(
      (f) =>
        typeof f?.filename !== "string" ||
        !f.filename ||
        typeof f.patch !== "string" ||
        !f.patch.trim() ||
        typeof f.status !== "string" ||
        !f.status,
    )
  )
    return { why: `the host omitted a file name, status or patch at ${sha}` };
  return {
    changes: files.map(({ filename, previous_filename, status, patch }) => ({
      filename,
      previous_filename,
      status,
      patch,
    })),
  };
}

export type ReviewedTarget = MergeTarget & { from: string };
export type ChangesAt = (target: ReviewedTarget) => Promise<ReturnType<typeof reviewedChanges>>;

export interface PullEvidence {
  changesAt: ChangesAt;
  headBranch?: string;
}

export function changesIn(forge: ForgeRequest, slug: string, target: ReviewedTarget, known?: Comparison): ChangesAt {
  return async ({ sha, from }) => {
    if (!isCommit(sha) || !isCommit(from)) return { why: "invalid revision for comparison" };
    if (target.host === GITLAB.host) return reviewedChanges(await compareGitLab(forge, target, from, sha), from, sha);
    const diff =
      known && sha === target.sha && from === target.from ? known : await compareBase(forge, slug, from, sha);
    return reviewedChanges(diff, from, sha, githubCompareFileLimit);
  };
}

type MergeCheck =
  | string
  | {
      target: ReviewedTarget;
      needsConsent: boolean;
      fullAutonomy?: boolean;
      queuePullId?: string;
      readyPullId?: string;
      pull?: PullEvidence;
    };

export async function autoPilotMergeCheck(
  method: string,
  url: URL,
  body: string | undefined,
  reviews: Pick<ReviewStore, "get"> | undefined,
  github: ForgeRequest,
  requireConsent?: true,
  approvalRevision?: (repo: string) => Promise<string>,
  isFullAutonomy?: () => Promise<boolean>,
): Promise<MergeCheck | null> {
  const merge = mergeRequest(method, url, body);
  if (merge && "refused" in merge) return `auto-pilot holds this merge: ${merge.refused}.`;
  if (!merge) return null;
  const heads = [...new Set(merge.heads.map((h) => h.toLowerCase()))];
  if (heads.length !== 1 || !isCommit(heads[0]!))
    return "auto-pilot holds this merge: name the full commit QM reviewed as sha, once.";
  const head = heads[0]!;
  const fullAutonomy = (await isFullAutonomy?.()) === true;
  const review = await reviewedHead({ ...merge.pull, sha: head }, reviews, fullAutonomy);
  if (typeof review === "string") return review;
  const { record, subject, slug } = review;
  const { number } = merge.pull;
  const read = await readTarget(github, merge.pull, merge.ready ? undefined : head);
  if ("why" in read) return `auto-pilot holds this merge: QM could not read pull request ${number}: ${read.why}.`;
  const pr = read.json;
  if (merge.ready && (pr.state !== "OPEN" || pr.isDraft !== true || pr.headRefOid !== head))
    return `expected open draft ${number} at ${head}, got ${pr.state} (draft: ${pr.isDraft}) at ${pr.headRefOid}`;
  if (merge.ready && pr.isInMergeQueue !== false) return `cannot mark pull request ${number} ready while queued`;
  if (merge.ready && pr.autoMergeRequest !== null)
    return pr.autoMergeRequest
      ? `cannot mark pull request ${number} ready with auto-merge enabled`
      : `GitHub did not confirm whether auto-merge is off for pull request ${number}`;
  const target = { ...merge.pull, sha: head, from: subject.from! };
  const compared = await reviewedBase(github, pr.baseRefOid, target, slug);
  if (typeof compared === "string") return compared;
  if (merge.ready) return { target, needsConsent: false, readyPullId: pr.id };
  const needsConsent = requireConsent === true || (!fullAutonomy && !mergeable(record));
  if (!needsConsent && !fullAutonomy) {
    try {
      if (!record.approvalRevision || record.approvalRevision !== (await approvalRevision?.(subject.repo)))
        return "Auto-pilot approval policy changed or is missing. Review the current head again before merging.";
    } catch (error) {
      swallow("auto-pilot approval policy refresh", error);
      return "Auto-pilot could not verify current approval policy. Check policy access and review again before merging.";
    }
  }
  return {
    target,
    needsConsent,
    fullAutonomy,
    pull: {
      changesAt: changesIn(github, slug, target, compared),
      ...(pr.headRepositoryOwner ? { headBranch: `${pr.headRepositoryOwner.login}:${pr.headRefName}` } : {}),
    },
    ...(pr.isMergeQueueEnabled ? { queuePullId: pr.id } : {}),
  };
}
