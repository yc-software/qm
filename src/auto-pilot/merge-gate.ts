import { swallow } from "../util/errors.ts";
import { compareBase, readPull, type GitHubRequest } from "./github-merge.ts";
import { mergeable, type ReviewStore } from "./review.ts";
import { isCommit } from "../util/git.ts";

type Pull = Omit<MergeTarget, "sha">;
type Merge = { heads: string[]; pull: Pull; ready: boolean } | { refused: string };

function segments(pathname: string): string[] {
  let path = pathname;
  for (let i = 0; i < 4; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      break;
    }
    if (decoded === path) break;
    path = decoded;
  }
  return path.toLowerCase().split("/").filter(Boolean);
}

const endsWith = (segs: string[], under: string, kind: string) =>
  segs.length >= 4 && segs.at(-1) === "merge" && segs.at(-3) === kind && segs.slice(0, -3).includes(under);

function json(body: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(body ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function bodyField(body: string | undefined, key: string): unknown[] {
  const parsed = json(body);
  return parsed && key in parsed ? [parsed[key]] : [];
}

function graphqlWrite(body: string | undefined): boolean {
  try {
    return JSON.stringify(JSON.parse(body ?? "")).includes("mutation");
  } catch {
    return Boolean(body?.includes("mutation"));
  }
}

const onHost = (url: URL, host: string) => url.hostname === host || url.hostname.endsWith(`.${host}`);

function mergeRequest(method: string, url: URL, body: string | undefined): Merge | null {
  const segs = segments(url.pathname);
  const m = method.toUpperCase();
  const github = onHost(url, "github.com");
  if (!github && !onHost(url, "gitlab.com")) return null;
  if (m === "POST" && segs.at(-1) === "graphql" && graphqlWrite(body))
    return {
      refused:
        "auto-pilot turns may only read GitHub and GitLab through GraphQL; make writes with the REST API, and a merge with the reviewed head as sha",
    };
  if (!github)
    return m === "PUT" && endsWith(segs, "projects", "merge_requests")
      ? { refused: "auto-pilot merges only GitHub pull requests without a human" }
      : null;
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
  const [root, owner, project, resource, pull, action] = segs;
  if (
    url.origin !== "https://api.github.com" ||
    url.search ||
    url.hash ||
    segs.length !== 6 ||
    root !== "repos" ||
    !owner ||
    !project ||
    resource !== "pulls" ||
    !pull ||
    action !== operation ||
    !Number.isSafeInteger(Number(pull)) ||
    Number(pull) < 1 ||
    String(Number(pull)) !== pull
  )
    return null;
  return { owner, repo: project, number: Number(pull) };
}

export async function verifiedPullContext(
  target: MergeTarget,
  base: unknown,
  github: GitHubRequest,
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

export function pullStatusRead(url: URL, result: unknown) {
  if (url.origin !== "https://api.github.com" || url.search || url.hash) return;
  if (!url.pathname.startsWith("/repos/")) return;
  const mergeUrl = new URL(url);
  mergeUrl.pathname += "/merge";
  const pull = pullFromUrl(mergeUrl);
  if (!pull || url.pathname.toLowerCase() !== `/repos/${pull.owner}/${pull.repo}/pulls/${pull.number}`) return;
  const { status, body, truncated } = result as { status?: number; body?: string; truncated?: boolean };
  if (status !== 200 || truncated || typeof body !== "string") return;
  const pr = json(body);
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
  owner: string;
  repo: string;
  number: number;
  sha: string;
}

export async function mergeStatus(url: URL, sha: unknown, github: GitHubRequest) {
  const pull = pullFromUrl(url);
  if (!pull || !isCommit(sha))
    return {
      status: 400,
      json: { error: "bad_request", message: "Supply the GitHub PR merge URL and full reviewed head." },
    };
  const read = await readPull(github, pull.owner, pull.repo, pull.number);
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

export async function reviewedHead({ owner, repo, sha }: MergeTarget, reviews: Pick<ReviewStore, "get"> | undefined) {
  if (!reviews) return "auto-pilot holds this merge: QM keeps no review records here.";
  const record = await reviews.get(sha);
  if (!record || record.verdict !== "accept")
    return `auto-pilot holds this merge: commit ${sha} has no clean accept with a low-risk tier from QM. Leave the pull request open for a human.`;
  const subject = record.subject;
  if (subject.kind !== "commit")
    return "auto-pilot holds this merge: QM's review covers a published app, not a commit.";
  const slug = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (subject.repo.toLowerCase() !== slug.toLowerCase())
    return `auto-pilot holds this merge: QM reviewed this commit for ${subject.repo}, not ${slug}.`;
  if (!subject.from)
    return "auto-pilot holds this merge: QM reviewed this commit without a base. Review it against the pull request's target branch.";
  return { record, subject, slug };
}

async function reviewedBase(github: GitHubRequest, base: unknown, { sha, number, from }: ReviewedTarget, slug: string) {
  if (!isCommit(base)) return `auto-pilot holds this merge: GitHub did not name pull request ${number}'s base commit.`;
  if (base === from) return;
  const compared = await compareBase(github, slug, base, sha);
  if ("why" in compared)
    return `auto-pilot holds this merge: QM could not compare the pull request's base: ${compared.why}.`;
  const mergeBase = compared.json?.merge_base_commit?.sha;
  if (mergeBase !== from)
    return `auto-pilot holds this merge: the pull request now diverges from ${mergeBase ?? "an unknown commit"}, but QM reviewed the diff from ${from}. Review it again.`;
  return compared;
}

const githubCompareFileLimit = 300;

type Comparison = Awaited<ReturnType<typeof compareBase>>;

function reviewedChanges(compared: Comparison, base: string, sha: string) {
  if ("why" in compared) return compared;
  const files = compared.json?.files;
  if (Array.isArray(files) && files.length >= githubCompareFileLimit)
    return {
      why: `GitHub's ${githubCompareFileLimit}-file comparison limit may hide changes at ${sha}: https://docs.github.com/rest/commits/commits#compare-two-commits`,
    };
  if (compared.json?.merge_base_commit?.sha !== base)
    return { why: `GitHub did not confirm the reviewed base at ${sha}` };
  if (!Array.isArray(files) || !files.length) return { why: `GitHub returned no files at ${sha}` };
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
    return { why: `GitHub omitted a file name, status or patch at ${sha}` };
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

export function changesIn(github: GitHubRequest, slug: string, target?: ReviewedTarget, known?: Comparison): ChangesAt {
  return async ({ sha, from }) => {
    if (!isCommit(sha) || !isCommit(from)) return { why: "invalid revision for comparison" };
    const diff =
      known && sha === target?.sha && from === target.from ? known : await compareBase(github, slug, from, sha);
    return reviewedChanges(diff, from, sha);
  };
}

export type PullOrigin = {
  head: string;
  createdAt: number;
  branchPulls?: { number: number; createdAt: number }[] | undefined;
};

type MergeCheck =
  | string
  | {
      target: ReviewedTarget;
      origin?: PullOrigin;
      needsConsent: boolean;
      queuePullId?: string;
      readyPullId?: string;
      changesAt?: ChangesAt;
    };

export async function autoPilotMergeCheck(
  method: string,
  url: URL,
  body: string | undefined,
  reviews: Pick<ReviewStore, "get"> | undefined,
  github: GitHubRequest,
  requireConsent?: true,
  approvalRevision?: (repo: string) => Promise<string>,
): Promise<MergeCheck | null> {
  const merge = mergeRequest(method, url, body);
  if (merge && "refused" in merge) return `auto-pilot holds this merge: ${merge.refused}.`;
  if (!merge) return null;
  const heads = [...new Set(merge.heads.map((h) => h.toLowerCase()))];
  if (heads.length !== 1 || !isCommit(heads[0]!))
    return "auto-pilot holds this merge: name the full commit QM reviewed as sha, once.";
  const head = heads[0]!;
  const review = await reviewedHead({ ...merge.pull, sha: head }, reviews);
  if (typeof review === "string") return review;
  const { record, subject, slug } = review;
  const { owner, repo, number } = merge.pull;
  const read = await readPull(github, owner, repo, number, merge.ready ? undefined : head);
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
  const needsConsent = requireConsent === true || !mergeable(record);
  if (!needsConsent) {
    try {
      if (!record.approvalRevision || record.approvalRevision !== (await approvalRevision?.(subject.repo)))
        return "Auto-pilot approval policy changed or is missing. Review the current head again before merging.";
    } catch (error) {
      swallow("auto-pilot approval policy refresh", error);
      return "Auto-pilot could not verify current approval policy. Check policy access and review again before merging.";
    }
  }
  const branch = pr.headRef?.associatedPullRequests;
  const branchPulls =
    branch?.pageInfo.hasPreviousPage === false
      ? branch.nodes
          .filter(({ repository }) => repository.nameWithOwner.toLowerCase() === `${owner}/${repo}`.toLowerCase())
          .map(({ number, createdAt }) => ({ number, createdAt: Date.parse(createdAt) }))
      : undefined;
  return {
    target,
    ...(pr.headRepositoryOwner
      ? {
          origin: {
            head: `${pr.headRepositoryOwner.login}:${pr.headRefName}`,
            createdAt: Date.parse(pr.createdAt),
            branchPulls,
          },
        }
      : {}),
    needsConsent,
    changesAt: changesIn(github, slug, target, compared),
    ...(pr.isMergeQueueEnabled ? { queuePullId: pr.id } : {}),
  };
}
