import { GITLAB, gitRemoteAt } from "../credentials/git-remotes.ts";
import { json, segments } from "./broker-request.ts";

export const isGitLab = (url: URL) =>
  url.hostname === GITLAB.host || (gitRemoteAt(url.hostname) === GITLAB && segments(url.pathname)[0] === "api");

const HELD_QUICK_ACTIONS = ["/merge", "/approve", "/submit_review", "/tag", "/rebase"];

const QUICK_ACTION_RESOURCES = ["merge_requests", "issues", "epics", "work_items"];

const quickActionFields = (resource: string, comment: boolean): string[] => [
  "merge_requests_template",
  ...(comment || QUICK_ACTION_RESOURCES.includes(resource) ? ["body", "note", "description"] : []),
];

function heldQuickAction(value: unknown, fields: string[], runs = false): boolean {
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
    Object.entries(value).some(([key, field]) => heldQuickAction(field, fields, runs || fields.includes(key)))
  );
}

const GITLAB_PARENT_SEGMENTS = new Map([
  ["api", 2],
  ["projects", 2],
  ["groups", 2],
  ["users", 2],
  ["service_accounts", 2],
  ["user", 1],
  ["manage", 1],
]);

function gitlabResource(url: URL): string[] {
  const left = url.pathname
    .split("/")
    .filter((segment) => segments(segment).length)
    .reverse();
  for (let skip: number | undefined = 0; skip !== undefined; skip = GITLAB_PARENT_SEGMENTS.get(left.at(-1) ?? "")) {
    if (skip) left.splice(-skip);
    for (const segment of segments(left.pop() ?? "").reverse()) left.push(segment);
  }
  return left.reverse();
}

const withoutFormat = (segment: string) => segment.split(".")[0]!;

function gitlabRoute(url: URL) {
  const route = gitlabResource(url);
  const path = segments(route.join("/")).map(withoutFormat);
  return { route, path, resource: path[0] ?? "" };
}

const FILE_RESOURCES = ["packages", "secure_files", "terraform", "uploads", "wikis"];

export const takesJson = (url: URL) => isGitLab(url) && !FILE_RESOURCES.includes(gitlabRoute(url).resource);

function repositoryWrite(method: string, route: string[], body: string | undefined): "code" | "comment" | "other" {
  const [, kind = "", , action = ""] = route.map((segment) => withoutFormat(segments(segment).join("/")));
  if (method === "DELETE" && ["branches", "merged_branches", "tags"].includes(kind)) return "other";
  if (kind !== "commits") return "code";
  if (action === "comments" || action === "discussions") return "comment";
  const dryRun = ["cherry_pick", "revert"].includes(action) && json(body ?? "")?.dry_run === true;
  return dryRun ? "other" : "code";
}

const PUSH_ONLY =
  "branches, tags and commits reach GitLab only by git push, past the review gate, never through the API";

const APPROVAL_REFUSED = "an approval is a person's to give";

function heldWrite(
  method: string,
  url: URL,
  body: string | undefined,
  { route, path, resource }: ReturnType<typeof gitlabRoute>,
) {
  if (method !== "DELETE" && (resource.endsWith("_tokens") || resource.endsWith("keys")))
    return "an access token or key made here would let this computer merge without QM";
  if (resource === "mcp") return "GitLab's MCP server has its own merge tool; make GitLab writes with the REST API";
  const write = resource === "repository" ? repositoryWrite(method, route, body) : undefined;
  const action = resource === "merge_requests" ? path.at(-1) : undefined;
  if (write === "code" || action === "rebase" || resource === "suggestions") return PUSH_ONLY;
  if (action === "approve") return APPROVAL_REFUSED;
  if (resource === "merge_trains")
    return "send the merge request's own merge call, and QM adds it to the merge train where the project uses one";
  if (!takesJson(url)) return undefined;
  const parsed = body ? json(body) : {};
  if (url.search || !parsed) return "put a GitLab write's parameters in one JSON object body, not in the URL or a form";
  if (resource === "releases" && "ref" in parsed) return PUSH_ONLY;
  if (action === "merge" && Object.keys(parsed).some((key) => key !== "sha"))
    return "QM sends a GitLab merge with only the reviewed sha; drop the other options and set squash on the merge request";
  if (heldQuickAction(parsed, quickActionFields(resource, write === "comment")))
    return `a note may not carry the quick actions ${HELD_QUICK_ACTIONS.join(", ")}`;
  if ("reviewer_state" in parsed) return APPROVAL_REFUSED;
}

export function gitlabHold(
  method: string,
  url: URL,
  body: string | undefined,
): { refused?: string; merge: boolean; create: boolean } {
  const at = gitlabRoute(url);
  return {
    refused: heldWrite(method, url, body, at),
    merge: at.resource === "merge_requests" && at.path.at(-1) === "merge",
    create: method === "POST" && at.resource === "merge_requests" && at.path.length === 1,
  };
}
