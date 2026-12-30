import type { BrokerRequest, BrokerResult } from "../api/credential-broker.ts";
import type { ServerDeps } from "../api/deps.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { ProviderTurnError } from "../core/turn-error.ts";
import { WatchConflict } from "../cron/cron-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { errorCategory } from "../util/errors.ts";
import { isCommit } from "../util/git.ts";
import { liveBrokerRun, openingChatRun } from "./broker-chat-run.ts";
import { recordOpening, type RecordedOpening } from "./merge-opened.ts";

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

function pullCreation(claims: CapabilityClaims, request: BrokerRequest) {
  if (
    !claims.autoPilot ||
    !claims.personAuthority ||
    !claims.chatReplyRunId ||
    claims.ephemeral ||
    claims.botActor ||
    claims.externalSlack ||
    typeof request.method !== "string" ||
    request.method.toUpperCase() !== "POST" ||
    typeof request.url !== "string"
  )
    return;
  const url = URL.parse(request.url);
  const [, , owner, repo] = url?.pathname.split("/") ?? [];
  if (url?.origin !== "https://api.github.com" || !owner || !repo || url.pathname !== `/repos/${owner}/${repo}/pulls`)
    return;
  return { owner, repo, replyId: claims.chatReplyRunId };
}

function pullHead({ body }: BrokerRequest): string | undefined {
  try {
    const head: unknown = JSON.parse(String(body))?.head;
    return typeof head === "string" && head ? head : undefined;
  } catch {
    return undefined;
  }
}

export async function openPull(tenant: Tenant, deps: TrackingDeps, claims: CapabilityClaims, request: BrokerRequest) {
  const creation = pullCreation(claims, request);
  const head = pullHead(request);
  const live = creation && head && deps.mergeQuestions && (await liveBrokerRun(deps.runs, claims));
  const run = live && (await openingChatRun(deps, live, creation.replyId));
  return run ? recordOpening(tenant, deps.mergeQuestions!, run, creation, head) : undefined;
}

export type CreatedPull = NonNullable<Awaited<ReturnType<typeof createdPull>>>;

export async function createdPull(
  deps: TrackingDeps,
  claims: CapabilityClaims,
  request: BrokerRequest,
  result: BrokerResult,
  opening: RecordedOpening | undefined,
) {
  const creation = pullCreation(claims, request);
  const { status, body, truncated } = result.json as { status?: number; body?: string; truncated?: boolean };
  if (!creation || status !== 201) return;
  const { owner, repo, replyId } = creation;
  const live = await liveBrokerRun(deps.runs, claims).catch(failed("broker lease"));
  if (!live) throw new WatchError("No live broker run");
  if (truncated || typeof body !== "string") throw new WatchError("Incomplete GitHub PR response");
  let pr;
  try {
    pr = JSON.parse(body);
  } catch {
    throw new WatchError(`Invalid JSON in GitHub PR response (${status}, ${body.length} characters)`);
  }
  const number: number = pr?.number;
  const sha: unknown = pr?.head?.sha;
  const slug = `${owner}/${repo}`.toLowerCase();
  if (!Number.isSafeInteger(number) || number < 1 || !isCommit(sha)) throw new WatchError("Incomplete PR identity");
  const target = { owner, repo, number, sha };
  const run = await openingChatRun(deps, live, replyId).catch(failed("chat origin"));
  if (opening) {
    const opened = { ...target, from: isCommit(pr.base?.sha) ? pr.base.sha : sha };
    await opening.link(opened).catch(failed("opened PR record"));
  }
  return { target, slug, pr, live, run };
}
