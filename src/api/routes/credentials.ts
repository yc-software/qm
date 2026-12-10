import { brokerCredentialCall, realBrokerFetch, type BrokerAudit, type BrokerRequest } from "../credential-broker.ts";
import { isSystemActor, personalScope, scopeId as makeScopeId } from "../../types.ts";
import { samePerson } from "../../directory/person.ts";
import { brokerConnectorCall } from "../connector-broker.ts";
import { sendJson } from "../http.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import { orgId as configOrgId } from "../../config.ts";
import { appCredentialGrants } from "../../deploy/app-credentials.ts";
import type { BaseCtx } from "./route.ts";
import { brokerCredentialReader, personalCredentialId } from "../../credentials/personal-git.ts";
import { describeMerge, judgeMergeConsent } from "../../auto-pilot/merge-consent.ts";
import type { SessionStore } from "../../sessions/session-store.ts";

async function chatBefore(
  sessions: Pick<SessionStore, "getByThread" | "getItems">,
  threadRef: string,
  runId: string,
): Promise<string | undefined> {
  const session = await sessions.getByThread(threadRef);
  if (!session) return undefined;
  const turn = await sessions.getItems(session.id, { turnId: runId, messagesOnly: true });
  const reply = turn.find((item) => item.kind === "UserMessage");
  if (!reply) return undefined;
  const before = await sessions.getItems(session.id, { beforeSeq: reply.seq, messagesOnly: true, limit: 6 });
  return before.map((item) => `${item.kind === "AgentMessage" ? "QM" : "Person"}: ${item.text ?? ""}`).join("\n\n");
}

function personalApprovalActor(ctx: ApiCtx): boolean {
  const claims = ctx.capability;
  return (
    !!claims &&
    claims.personAuthority === true &&
    !claims.botActor &&
    !claims.deployment &&
    !claims.ephemeral &&
    !claims.externalSlack &&
    !isSystemActor(claims.actorId)
  );
}

export function appBorrows(ctx: BaseCtx): (deployment: string, slug: string) => Promise<boolean> {
  return async (deployment, slug) => {
    const { acl, teams } = ctx.deps;
    const app = acl ? await ctx.app.getApp(deployment) : null;
    if (!acl || !app || app.id !== deployment) return false;
    const granted = await appCredentialGrants(
      app,
      { tenant: tenantOf(ctx), orgScope: makeScopeId("org", configOrgId()), acl, teams },
      slug,
    );
    return granted.has(slug);
  };
}

async function brokerCredential(ctx: ApiCtx, approvedMerge?: true): Promise<void> {
  const { res, deps, body, capability, app } = ctx;
  const audit: BrokerAudit = (event) => deps.auditLog.record(tenantOf(ctx), { at: Date.now(), ...event });
  if (!approvedMerge && (body as { connector?: unknown }).connector !== undefined) {
    if (!deps.keychain) return sendJson(res, 404, { error: "not_found" });
    const result = await brokerConnectorCall({
      claims: capability!,
      body: body as Record<string, unknown>,
      loadApp: (id) => app.getApp(id),
      tokens: deps.keychain,
      fetchImpl: deps.brokerFetch ?? realBrokerFetch,
      audit,
    });
    return sendJson(res, result.status, result.json);
  }
  const orgScope = makeScopeId("org", configOrgId());
  const slug = (body as { credential?: unknown }).credential;
  const reader = brokerCredentialReader(typeof slug === "string" ? slug : "", deps, capability!.actorId, "api");
  if (!reader) return sendJson(res, 404, { error: "not_found" });
  const result = await brokerCredentialCall({
    tenant: tenantOf(ctx),
    claims: capability!,
    body: body as BrokerRequest,
    orgScopeId: orgScope,
    reader,
    appBorrows: appBorrows(ctx),
    fetchImpl: deps.brokerFetch ?? realBrokerFetch,
    usage: deps.credentialUsage,
    audit,
    ...(deps.autoPilotReviews ? { reviews: deps.autoPilotReviews } : {}),
    ...(approvedMerge ? { approvedMerge } : {}),
  });
  const target = result.mergeConsent;
  if (
    target &&
    !approvedMerge &&
    typeof slug === "string" &&
    personalCredentialId(slug) &&
    capability &&
    personalApprovalActor(ctx)
  ) {
    const pullRequest = describeMerge(target);
    const run = capability.runId ? await deps.runs?.get(capability.runId) : undefined;
    const request = run?.request;
    const ask = (reason?: string) =>
      sendJson(res, 403, {
        error: "merge_consent_required",
        pullRequest,
        ...(reason ? { reason } : {}),
        message: `Ask the person in plain words whether to merge ${target.owner}/${target.repo}#${target.number}, naming it, and end your turn. Their next message in this chat decides; on that turn, send this same request again.`,
      });
    if (
      !run ||
      !request ||
      run.sessionId !== capability.threadRef ||
      run.id !== capability.runId ||
      run.status !== "running" ||
      !run.leaseToken ||
      run.leaseToken !== capability.runLeaseToken ||
      (run.leaseExpiresAt ?? 0) <= Date.now() ||
      !samePerson(request.actor.id, capability.actorId) ||
      (request.surface !== "web" && request.surface !== "slack") ||
      request.origin?.kind !== "human" ||
      request.envelopeWrapped ||
      request.botActor ||
      request.approval ||
      request.sessionSenderId ||
      request.delegatingRunId ||
      request.proactiveOpener ||
      !deps.autoPilotAsk
    )
      return ask();
    const judged = await judgeMergeConsent(
      deps.autoPilotAsk,
      target,
      await chatBefore(deps.sessions, capability.threadRef, run.id),
      request.text,
    );
    if (!judged.consent) return ask(judged.reason);
    const personal = personalScope(capability.actorId);
    if (
      capability.scopeId !== personal &&
      (await deps.config.resolveSharingPostureDurable(personal, capability.scopeId)) !== "open"
    )
      return sendJson(res, 403, {
        error: "private_connections",
        message: "Use your GitHub connection in your own conversation, or open sharing to this conversation.",
      });
    await deps.idempotency.once(`chat-merge:${run.id}`, () => brokerCredential(ctx, true));
    if (!res.headersSent)
      return sendJson(res, 409, {
        error: "consent_used",
        message: "This reply already approved a merge. Ask again for another one.",
      });
    return;
  }
  if (approvedMerge && result.status === 200) {
    const upstream = result.json as { status: number };
    if (upstream.status < 200 || upstream.status >= 300)
      return sendJson(res, upstream.status >= 400 ? upstream.status : 502, result.json);
  }
  return sendJson(res, result.status, result.json);
}

export const credentialRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "POST", path: "/v1/credentials/broker", auth: { aud: "credential-broker" }, handle: brokerCredential },
];
