import type { BrokerRequest, BrokerResult } from "../api/credential-broker.ts";
import type { ServerDeps } from "../api/deps.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { ProviderTurnError } from "../core/turn-error.ts";
import { GITHUB, GITLAB } from "../credentials/git-remotes.ts";
import { WatchConflict } from "../cron/cron-store.ts";
import type { Run } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { errorCategory } from "../util/errors.ts";
import { isCommit } from "../util/git.ts";
import { brokerRun, continuedChatRun, liveBrokerRun, openingChatRun } from "./broker-chat-run.ts";
import { gitlabProject, openedProject, restMergeRequest } from "./gitlab-merge.ts";
import type { MergeTarget } from "./merge-gate.ts";
import { recordOpening } from "./merge-opened.ts";

type TrackingDeps = Pick<ServerDeps, "runs" | "sessions" | "mergeQuestions">;

export class WatchError extends Error {}

export function diagnostic(error: unknown): string {
  if (error instanceof WatchError) return error.message;
  if (error instanceof WatchConflict) return error.reason;
  if (error instanceof ProviderTurnError) return error.code;
  return errorCategory(error);
}

export function failed(stage: string) {
  return (error: unknown): never => {
    throw new WatchError(`${stage}: ${diagnostic(error)}`, { cause: error });
  };
}

type Project = Omit<MergeTarget, "sha" | "number">;

function createdIn(url: URL | null): Project | undefined {
  if (!url) return;
  const gitlab = gitlabProject(url);
  if (gitlab) return gitlab.rest.length ? undefined : gitlab.project;
  const [, , owner, repo] = url.pathname.split("/");
  if (url.origin === "https://api.github.com" && owner && repo && url.pathname === `/repos/${owner}/${repo}/pulls`)
    return { host: GITHUB.host, owner, repo };
}

function restPull(project: Project, pr: any) {
  const slug = `${project.owner}/${project.repo}`.toLowerCase();
  const base = pr?.base?.repo?.full_name;
  const head = pr?.head?.repo?.full_name;
  if (
    !Number.isSafeInteger(pr?.number) ||
    pr.number < 1 ||
    !isCommit(pr.head?.sha) ||
    typeof pr.draft !== "boolean" ||
    !["open", "closed"].includes(pr.state) ||
    typeof base !== "string" ||
    !base ||
    typeof head !== "string" ||
    !head
  )
    return;
  return {
    number: pr.number as number,
    sha: pr.head.sha as string,
    open: pr.state === "open",
    draft: pr.draft as boolean,
    base: pr.base.sha as unknown,
    sameProject: [base, head].every((name) => name.toLowerCase() === slug),
  };
}

function pullCreation(claims: CapabilityClaims, request: BrokerRequest) {
  if (
    !claims.autoPilot ||
    !claims.personAuthority ||
    claims.ephemeral ||
    claims.botActor ||
    claims.externalSlack ||
    typeof request.method !== "string" ||
    request.method.toUpperCase() !== "POST" ||
    typeof request.url !== "string"
  )
    return;
  const project = createdIn(URL.parse(request.url));
  return project && { project, replyId: claims.chatReplyRunId };
}

function pullHead({ body }: BrokerRequest): string | undefined {
  try {
    const { head: named, source_branch: branch } = JSON.parse(String(body)) ?? {};
    const head: unknown = named ?? branch;
    return typeof head === "string" && head ? head : undefined;
  } catch {
    return undefined;
  }
}

const askingRun = (deps: TrackingDeps, live: Run, replyId: string | undefined) =>
  replyId ? openingChatRun(deps, live, replyId) : continuedChatRun(deps.runs, live);

export async function openPull(tenant: Tenant, deps: TrackingDeps, claims: CapabilityClaims, request: BrokerRequest) {
  const creation = pullCreation(claims, request);
  const head = pullHead(request);
  const from = creation && head && deps.mergeQuestions && (await brokerRun(deps.runs, claims));
  const run = from && (await askingRun(deps, from, creation.replyId));
  return run ? { run, ...(await recordOpening(tenant, deps.mergeQuestions!, run, creation.project, head)) } : undefined;
}

export type CreatedPull = NonNullable<Awaited<ReturnType<typeof createdPull>>>;

export async function createdPull(
  deps: TrackingDeps,
  claims: CapabilityClaims,
  request: BrokerRequest,
  result: BrokerResult,
  opening: Awaited<ReturnType<typeof openPull>>,
) {
  const creation = pullCreation(claims, request);
  const { status, body, truncated } = result.json as { status?: number; body?: string; truncated?: boolean };
  if (!creation || status !== 201) return;
  const { replyId } = creation;
  if (truncated || typeof body !== "string") throw new WatchError("Incomplete PR response");
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    throw new WatchError(`Invalid JSON in PR response (${status}, ${body.length} characters)`);
  }
  const gitlab = creation.project.host === GITLAB.host;
  const project = gitlab ? { ...creation.project, ...openedProject(creation.project, answer) } : creation.project;
  const pr = gitlab ? restMergeRequest(project, answer) : restPull(project, answer);
  if (!pr) throw new WatchError("Incomplete PR identity");
  const target = { ...project, number: pr.number, sha: pr.sha };
  if (opening) {
    const opened = { ...target, from: isCommit(pr.base) ? pr.base : pr.sha };
    await opening.link(opened).catch(failed("opened PR record"));
  }
  const live = await liveBrokerRun(deps.runs, claims).catch(failed("broker lease"));
  if (!live) throw new WatchError("No live broker run");
  const run = opening?.run ?? (await askingRun(deps, live, replyId).catch(failed("chat origin")));
  return replyId ? { target, pr, live, run } : undefined;
}
