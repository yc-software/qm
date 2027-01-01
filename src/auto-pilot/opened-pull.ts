import type { BrokerRequest, BrokerResult } from "../api/credential-broker.ts";
import type { ServerDeps } from "../api/deps.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { GITLAB } from "../credentials/git-remotes.ts";
import type { Tenant } from "../tenants/context.ts";
import { swallow } from "../util/errors.ts";
import { brokerRun, requestingRun } from "./broker-chat-run.ts";
import { openedProject } from "./gitlab-merge.ts";
import { createdIn, createdPull, readAnswer, type Project } from "./watch-created-pull.ts";

type OpenedPullDeps = Pick<ServerDeps, "runs" | "sessions" | "mergeQuestions">;

export type OpenedRecord = "linked" | "ambiguous" | "unrecorded";

function creationIn(claims: CapabilityClaims, request: BrokerRequest) {
  const { autoPilot, personAuthority, ephemeral, botActor, externalSlack } = claims;
  if (!autoPilot || !personAuthority || ephemeral || botActor || externalSlack) return;
  if (String(request.method).toUpperCase() !== "POST") return;
  const url = URL.parse(String(request.url));
  const project = url && createdIn(url);
  const branch = project && headBranch(request.body);
  return branch ? { project, branch } : undefined;
}

function headBranch(body: unknown): string | undefined {
  try {
    const { head, source_branch } = JSON.parse(String(body)) ?? {};
    const branch: unknown = head ?? source_branch;
    return typeof branch === "string" && branch ? branch : undefined;
  } catch {
    return undefined;
  }
}

function openingKey({ host, owner, repo }: Project, head: string) {
  const colon = head.indexOf(":");
  const gitlab = host === GITLAB.host;
  const account = colon < 0 ? `${owner}${gitlab ? `/${repo}` : ""}` : head.slice(0, colon);
  const from = gitlab ? `${host}/${account}` : `${host}/${owner}/${repo}:${account}`;
  return `chat-pr-opening:${from.toLowerCase()}:${head.slice(colon + 1)}`;
}

export async function openPull(tenant: Tenant, deps: OpenedPullDeps, claims: CapabilityClaims, request: BrokerRequest) {
  const { mergeQuestions: questions } = deps;
  const creation = creationIn(claims, request);
  const from = creation && questions && (await brokerRun(deps.runs, claims));
  if (!from) return;
  const asked = await requestingRun(tenant, deps, from, claims.chatReplyRunId);
  if (!asked) return;
  const { project, branch } = creation;
  const run = asked === "ambiguous" ? from : asked;
  const key = openingKey(project, branch);
  const attempt = await questions.open(tenant, key);
  return {
    async answered(status: number, result: BrokerResult): Promise<OpenedRecord | undefined> {
      try {
        if (status === 201) {
          const answer = readAnswer(result);
          const opened = project.host === GITLAB.host ? { ...project, ...openedProject(project, answer) } : project;
          return await questions.close(tenant, key, attempt, {
            ...createdPull(opened, answer).target,
            threadRef: run.sessionId,
            replyRunId: run.id,
            actorId: run.request.actor.id,
            ...(asked === "ambiguous" ? { ambiguous: true } : {}),
          });
        }
        if (status >= 400 && status < 500) await questions.close(tenant, key, attempt);
      } catch (error) {
        swallow(`auto-pilot: opened PR record run=${from.id}`, error);
        return "unrecorded";
      }
    },
  };
}
