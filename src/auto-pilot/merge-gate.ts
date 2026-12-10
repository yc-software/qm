import { mergeable, type ReviewStore } from "./review.ts";

type Merge = { heads: string[]; repo: string; pull: string } | { refused: string };
export type GitHubRead = { json: unknown } | { why: string };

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
  if (m === "PUT" && endsWith(segs, "repos", "pulls")) {
    const [root, owner, project, resource, pull, action] = segs;
    if (
      url.hostname !== "api.github.com" ||
      segs.length !== 6 ||
      root !== "repos" ||
      !owner ||
      !project ||
      resource !== "pulls" ||
      !pull ||
      action !== "merge" ||
      ![...pull].every((c) => "0123456789".includes(c))
    ) {
      return { refused: "the GitHub pull request could not be identified" };
    }
    return {
      heads: bodyField(body, "sha").map(String),
      repo: `${encodeURIComponent(owner)}/${encodeURIComponent(project)}`,
      pull,
    };
  }
  return null;
}

const isCommit = (head: string) =>
  (head.length === 40 || head.length === 64) && [...head].every((c) => "0123456789abcdef".includes(c));

export interface MergeTarget {
  owner: string;
  repo: string;
  number: number;
  sha: string;
  strategy?: string;
}

type MergeDenial = string | { reason: string; consent: MergeTarget };

function mergeConsentTarget(url: URL, pull: string, body: string | undefined, sha: string): MergeTarget | undefined {
  const [, , owner, repo] = url.pathname.split("/");
  const validName = (name: string | undefined): name is string =>
    !!name && [...name.toLowerCase()].every((c) => "abcdefghijklmnopqrstuvwxyz0123456789_.-".includes(c));
  const data = json(body);
  const strategy = data?.merge_method;
  const number = Number(pull);
  if (
    url.origin !== "https://api.github.com" ||
    url.search ||
    url.hash ||
    !validName(owner) ||
    !validName(repo) ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    String(number) !== pull ||
    url.pathname !== `/repos/${owner}/${repo}/pulls/${number}/merge` ||
    !data ||
    data.sha !== sha ||
    (strategy !== undefined && (typeof strategy !== "string" || !["merge", "squash", "rebase"].includes(strategy))) ||
    Object.keys(data).some((key) => key !== "sha" && key !== "merge_method")
  )
    return undefined;
  return { owner, repo, sha, number, ...(typeof strategy === "string" ? { strategy } : {}) };
}

export async function autoPilotMergeDenial(
  method: string,
  url: URL,
  body: string | undefined,
  reviews: Pick<ReviewStore, "get"> | undefined,
  githubRead?: (path: string) => Promise<GitHubRead>,
  requireConsent?: true,
): Promise<MergeDenial | null> {
  const merge = mergeRequest(method, url, body);
  if (!merge) return null;
  if ("refused" in merge) return `auto-pilot holds this merge: ${merge.refused}.`;
  const heads = [...new Set(merge.heads.map((h) => h.toLowerCase()))];
  if (heads.length !== 1 || !isCommit(heads[0]!))
    return "auto-pilot holds this merge: name the full commit QM reviewed as sha, once.";
  if (!reviews) return "auto-pilot holds this merge: QM keeps no review records here.";
  const record = await reviews.get(heads[0]!);
  if (!record || record.verdict !== "accept")
    return `auto-pilot holds this merge: commit ${heads[0]} has no clean accept with a low-risk tier from QM. Leave the pull request open for a human.`;
  const head = heads[0]!;
  const subject = record.subject;
  if (subject.kind !== "commit")
    return "auto-pilot holds this merge: QM's review covers a published app, not a commit.";
  if (subject.repo.toLowerCase() !== merge.repo.toLowerCase())
    return `auto-pilot holds this merge: QM reviewed this commit for ${subject.repo}, not ${merge.repo}.`;
  if (!subject.from)
    return "auto-pilot holds this merge: QM reviewed this commit without a base. Review it against the pull request's target branch.";
  if (!githubRead) return "auto-pilot holds this merge: QM cannot read the pull request from GitHub here.";
  const prefix = `/repos/${merge.repo}`;
  const read = await githubRead(`${prefix}/pulls/${merge.pull}`);
  if ("why" in read) return `auto-pilot holds this merge: QM could not read pull request ${merge.pull}: ${read.why}.`;
  const pr = read.json as { base?: { sha?: string } };
  const base = pr.base?.sha;
  if (!base || !isCommit(base))
    return `auto-pilot holds this merge: GitHub did not name pull request ${merge.pull}'s base commit.`;
  if (base !== subject.from) {
    const compared = await githubRead(`${prefix}/compare/${base}...${head}?per_page=1`);
    if ("why" in compared)
      return `auto-pilot holds this merge: QM could not compare the pull request's base: ${compared.why}.`;
    const mergeBase = (compared.json as { merge_base_commit?: { sha?: string } }).merge_base_commit?.sha;
    if (mergeBase !== subject.from)
      return `auto-pilot holds this merge: the pull request now diverges from ${mergeBase ?? "an unknown commit"}, but QM reviewed the diff from ${subject.from}. Review it again.`;
  }
  if (!requireConsent && mergeable(record)) return null;
  const reason = `auto-pilot holds this merge: commit ${head} needs a person to approve this merge.`;
  const consent = mergeConsentTarget(url, merge.pull, body, head);
  return consent ? { reason, consent } : reason;
}
