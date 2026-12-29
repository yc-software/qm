import { swallow } from "../util/errors.ts";
import { compareGitLab, mergeBaseGitLab, readMergeRequest } from "./gitlab-merge.ts";
import { compareBase, readPull, type ForgeRequest } from "./github-merge.ts";
import { mergeable, type ReviewStore } from "./review.ts";
import { isCommit } from "../util/git.ts";
import { pullRef } from "./pull-watch.ts";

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

function graphqlWrite(url: URL, body: string | undefined): boolean {
  if (isGitLab(url) && url.search) return true;
  try {
    return JSON.stringify(JSON.parse(body ?? "")).includes("mutation");
  } catch {
    return isGitLab(url) || Boolean(body?.includes("mutation"));
  }
}

const onHost = (url: URL, host: string) => url.hostname === host || url.hostname.endsWith(`.${host}`);

export const isGitLab = (url: URL) => onHost(url, "gitlab.com");

const HELD_QUICK_ACTIONS = ["/merge", "/approve", "/submit_review", "/tag"];

const QUICK_ACTION_FIELDS = ["body", "note", "description", "merge_requests_template"];

function heldQuickAction(value: unknown, runs = false): boolean {
  if (typeof value === "string")
    return (
      runs &&
      value
        .replaceAll("\r", "")
        .split("\n")
        .some((line) => HELD_QUICK_ACTIONS.includes(line.trim().toLowerCase().split(/\s/)[0]!))
    );
  return (
    typeof value === "object" &&
    value !== null &&
    Object.entries(value).some(([key, field]) => heldQuickAction(field, runs || QUICK_ACTION_FIELDS.includes(key)))
  );
}

const GITLAB_PARENT_SEGMENTS = new Map([
  ["projects", 2],
  ["groups", 2],
  ["users", 2],
  ["service_accounts", 2],
  ["user", 1],
  ["manage", 1],
]);

function gitlabResource(path: string[]): string[] {
  const [parent = "", ...rest] = path;
  const skip = GITLAB_PARENT_SEGMENTS.get(segments(parent)[0] ?? "");
  if (skip) return gitlabResource(rest.slice(skip - 1));
  return segments(path.join("/")).map((segment) => segment.split(".")[0]!);
}

function gitlabHold(url: URL, path: string[], body: string | undefined): string | undefined {
  const resource = path[0] ?? "";
  if (resource.endsWith("_tokens") || resource.endsWith("keys"))
    return "an access token or key made here would let this computer merge without QM";
  if (resource === "mcp") return "GitLab's MCP server has its own merge tool; make GitLab writes with the REST API";
  const comment = path[1] === "commits" && ["comments", "discussions", "notes"].includes(path.at(-1)!);
  if (resource === "repository" && !comment)
    return "code leaves this computer only by git push, past the review gate, never by writing commits through the API";
  const parsed = body ? json(body) : {};
  if (url.search || !parsed) return "put a GitLab write's parameters in one JSON object body, not in the URL or a form";
  if (heldQuickAction(parsed)) return `a note may not carry the quick actions ${HELD_QUICK_ACTIONS.join(", ")}`;
  if ((resource === "merge_requests" && path.at(-1) === "approve") || "reviewer_state" in parsed)
    return "an approval is a person's to give";
  if (resource === "merge_trains")
    return "send the merge request's own merge call, and QM adds it to the merge train where the project uses one";
}

function mergeRequest(method: string, url: URL, body: string | undefined): Merge | null {
  const segs = segments(url.pathname);
  const m = method.toUpperCase();
  const github = onHost(url, "github.com");
  if (!github && !isGitLab(url)) return null;
  const endpoint = github ? segs.at(-1) : segs.at(-1)?.split(".")[0];
  if (m === "POST" && endpoint === "graphql" && graphqlWrite(url, body))
    return {
      refused:
        "auto-pilot turns may only read GitHub and GitLab through GraphQL; make writes with the REST API, and a merge with the reviewed head as sha",
    };
  if (!github) {
    if (m === "GET" || endpoint === "graphql") return null;
    const path = gitlabResource(url.pathname.split("/").filter(Boolean).slice(2));
    const refused = gitlabHold(url, path, body);
    if (refused) return { refused };
    if (path[0] !== "merge_requests" || path.at(-1) !== "merge") return null;
    const pull = m === "PUT" ? mergeRequestFromUrl(url) : null;
    return pull
      ? { heads: bodyField(body, "sha").map(String), pull, ready: false }
      : { refused: "PUT to /api/v4/projects/<URL-encoded project path>/merge_requests/<number>/merge" };
  }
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

const pullNumber = (text: string | undefined) =>
  Number.isSafeInteger(Number(text)) && Number(text) >= 1 && String(Number(text)) === text ? Number(text) : undefined;

export function gitlabProject(url: URL) {
  const [api, version, projects, project = "", resource, ...rest] = url.pathname.slice(1).split("/");
  const groups = segments(project);
  const repo = groups.pop();
  if (
    url.origin !== "https://gitlab.com" ||
    url.search ||
    url.hash ||
    `${api}/${version}/${projects}/${resource}` !== "api/v4/projects/merge_requests" ||
    !repo ||
    !groups.length ||
    project.toLowerCase() !== encodeURIComponent([...groups, repo].join("/")).toLowerCase()
  )
    return null;
  return { host: "gitlab.com" as const, owner: groups.join("/"), repo, rest };
}

function mergeRequestFromUrl(url: URL): Pull | null {
  const found = gitlabProject(url);
  if (!found) return null;
  const { rest, ...project } = found;
  const number = pullNumber(rest[0]);
  return number && rest.length === 2 && rest[1] === "merge" ? { ...project, number } : null;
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
  return { owner, repo: project, number };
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

function mergeRequestRead(url: URL, result: unknown) {
  const mergeUrl = new URL(url);
  mergeUrl.pathname += "/merge";
  const pull = mergeRequestFromUrl(mergeUrl);
  const mr = readBody(result);
  const references = mr?.references as { full?: unknown } | undefined;
  if (
    !pull ||
    mr?.state !== "opened" ||
    mr.draft !== false ||
    typeof references?.full !== "string" ||
    references.full.toLowerCase() !== pullRef(pull) ||
    !isCommit(mr.sha) ||
    typeof mr.target_branch !== "string"
  )
    return;
  return { mergeUrl, target: { ...pull, sha: mr.sha }, base: `refs/heads/${mr.target_branch}` };
}

export function pullStatusRead(url: URL, result: unknown) {
  if (isGitLab(url)) return mergeRequestRead(url, result);
  if (url.origin !== "https://api.github.com" || url.search || url.hash) return;
  if (!url.pathname.startsWith("/repos/")) return;
  const mergeUrl = new URL(url);
  mergeUrl.pathname += "/merge";
  const pull = pullFromUrl(mergeUrl);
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
  host?: "gitlab.com";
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
  pull.host ? readMergeRequest(request, pull, head) : readPull(request, pull.owner, pull.repo, pull.number, head);

export async function reviewedHead(
  { host, owner, repo, sha }: MergeTarget,
  reviews: Pick<ReviewStore, "get"> | undefined,
) {
  if (!reviews) return "auto-pilot holds this merge: QM keeps no review records here.";
  const record = await reviews.get(sha);
  if (!record || record.verdict !== "accept")
    return `auto-pilot holds this merge: commit ${sha} has no clean accept with a low-risk tier from QM. Leave the pull request open for a human.`;
  const subject = record.subject;
  if (subject.kind !== "commit")
    return "auto-pilot holds this merge: QM's review covers a published app, not a commit.";
  const slug = host ? `${host}/${owner}/${repo}` : `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (subject.repo.toLowerCase() !== slug.toLowerCase())
    return `auto-pilot holds this merge: QM reviewed this commit for ${subject.repo}, not ${slug}.`;
  if (!subject.from)
    return "auto-pilot holds this merge: QM reviewed this commit without a base. Review it against the pull request's target branch.";
  return { record, subject, slug };
}

async function reviewedBase(github: ForgeRequest, base: unknown, target: ReviewedTarget, slug: string) {
  const { host, sha, number, from } = target;
  if (typeof base !== "string" || !(host || isCommit(base)))
    return `auto-pilot holds this merge: the host did not name pull request ${number}'s base commit.`;
  if (base === from) return;
  const compared = await (host ? mergeBaseGitLab(github, target, base, sha) : compareBase(github, slug, base, sha));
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

type MergeCheck =
  | string
  | {
      target: ReviewedTarget;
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
  github: ForgeRequest,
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
  return {
    target,
    needsConsent,
    async changesAt({ sha, from }) {
      if (!isCommit(sha) || !isCommit(from)) return { why: "invalid revision for comparison" };
      if (target.host) return reviewedChanges(await compareGitLab(github, target, from, sha), from, sha);
      const diff =
        sha === head && from === target.from && compared ? compared : await compareBase(github, slug, from, sha);
      return reviewedChanges(diff, from, sha, githubCompareFileLimit);
    },
    ...(pr.isMergeQueueEnabled ? { queuePullId: pr.id } : {}),
  };
}
