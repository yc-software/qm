import { mergeable, type ReviewStore } from "./review.ts";

type Merge = { heads: string[] } | { refused: string };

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
  if (m === "PUT" && endsWith(segs, "repos", "pulls")) return { heads: bodyField(body, "sha").map(String) };
  return null;
}

const isCommit = (head: string) =>
  (head.length === 40 || head.length === 64) && [...head].every((c) => "0123456789abcdef".includes(c));

export async function autoPilotMergeDenial(
  method: string,
  url: URL,
  body: string | undefined,
  reviews: Pick<ReviewStore, "get"> | undefined,
): Promise<string | null> {
  const merge = mergeRequest(method, url, body);
  if (!merge) return null;
  if ("refused" in merge) return `auto-pilot holds this merge: ${merge.refused}.`;
  const heads = [...new Set(merge.heads.map((h) => h.toLowerCase()))];
  if (heads.length !== 1 || !isCommit(heads[0]!))
    return "auto-pilot holds this merge: name the full commit QM reviewed as sha, once.";
  if (!reviews) return "auto-pilot holds this merge: QM keeps no review records here.";
  if (!mergeable(await reviews.get(heads[0]!)))
    return `auto-pilot holds this merge: commit ${heads[0]} has no clean accept with a low-risk tier from QM. Leave the pull request open for a human.`;
  return null;
}
