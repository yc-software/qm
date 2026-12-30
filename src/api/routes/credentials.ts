import {
  brokerCredentialCall,
  realBrokerFetch,
  type BrokerAudit,
  type BrokerRequest,
  upstreamStatus,
} from "../credential-broker.ts";
import { personalScope, scopeId as makeScopeId } from "../../types.ts";
import { brokerConnectorCall } from "../connector-broker.ts";
import { openPull, watchCreatedPull, watchFailure } from "../../auto-pilot/watch-created-pull.ts";
import { watchHold, watchSubmissionHold } from "../../auto-pilot/watch-submission.ts";
import { swallowAs } from "../../util/errors.ts";
import { fullAutonomyCall } from "../../auto-pilot/full-autonomy.ts";
import { sendJson } from "../http.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";
import { orgId as configOrgId } from "../../config.ts";
import { appCredentialGrants } from "../../deploy/app-credentials.ts";
import type { BaseCtx } from "./route.ts";
import { brokerCredentialReader, personalCredentialId } from "../../credentials/personal-git.ts";
import { readApprovalPolicy } from "../../auto-pilot/approval-policy.ts";
import { memoryForRequest } from "./memory-access.ts";
import { cronIdOf } from "../../sessions/session-store.ts";
import type { ChangesAt, ReviewedTarget } from "../../auto-pilot/merge-gate.ts";
import type { MergeQuestionStore } from "../../auto-pilot/merge-questions.ts";
import { holdUnlinkedOpening } from "../../auto-pilot/merge-opened.ts";
import { recordMergeContext } from "../../auto-pilot/merge-context.ts";
import { chatMergeConsent, refusalStatus, type ConsentCheck } from "../../auto-pilot/merge-consent.ts";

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

async function brokerCredential(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, capability, app } = ctx;
  const audit: BrokerAudit = (event) => deps.auditLog.record(tenantOf(ctx), { at: Date.now(), ...event });
  if ((body as { connector?: unknown }).connector !== undefined) {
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
  const policyFor = async (repo: string) =>
    readApprovalPolicy(
      tenantOf(ctx),
      repo,
      capability!,
      await memoryForRequest(ctx, "read"),
      deps.config,
      capability?.memory,
    );
  const questions = typeof slug === "string" && personalCredentialId(slug) ? deps.mergeQuestions : undefined;
  const consentFor = (
    questions: MergeQuestionStore,
    target: ReviewedTarget,
    options: Pick<Parameters<typeof chatMergeConsent>[1], "changesAt" | "questionOnly" | "watch" | "lowRisk">,
  ) => {
    const ask = deps.autoPilotAsk ? { ask: deps.autoPilotAsk } : {};
    const { runs, sessions, signals } = deps;
    return chatMergeConsent(
      tenantOf(ctx),
      { runs, sessions, signals, questions, ...ask, ...options },
      capability!,
      target,
    );
  };
  const upFrontApproval = async (
    target: ReviewedTarget,
    changesAt: ChangesAt | undefined,
    watch?: { threadRef?: string | undefined },
  ): ReturnType<ConsentCheck> => {
    if (!deps.mergeQuestions) return { absent: "no approval records are configured" };
    const options = { changesAt, lowRisk: true as const, ...(watch ? { watch } : {}) };
    const decision = await consentFor(deps.mergeQuestions, target, options);
    return "refusal" in decision ? decision : decision.consent(target);
  };
  const call = (approvedMerge?: ConsentCheck) =>
    brokerCredentialCall({
      tenant: tenantOf(ctx),
      claims: capability!,
      body: body as BrokerRequest,
      orgScopeId: orgScope,
      reader,
      appBorrows: appBorrows(ctx),
      scheduledSubmission: async (id, target, mode, changesAt) => {
        const watch = await deps.crons.get(id);
        const approve = () =>
          approvedMerge?.(target) ?? upFrontApproval(target, changesAt, { threadRef: watch?.sessionRef });
        const checked = mode === "ready" ? undefined : approve;
        const hold = await watchSubmissionHold(watch, deps.sessions, capability!, target, mode, checked);
        if (hold !== true) return hold;
        return (
          (await deps.crons.admitWatchWrite(watch!, mode)) ||
          "Watch changed, already attempted, or lacks queue follow-up. Check status; do not retry."
        );
      },
      upFrontApproval,
      ...(deps.mergeQuestions
        ? {
            holdUnlinkedOpening: (target, head) =>
              holdUnlinkedOpening(tenantOf(ctx), deps.mergeQuestions!, target, head),
          }
        : {}),
      fetchImpl: deps.brokerFetch ?? realBrokerFetch,
      usage: deps.credentialUsage,
      audit,
      approvalRevision: async (repo) => (await policyFor(repo)).revision,
      ...(questions && capability
        ? { recordPullRead: (verify) => recordMergeContext(tenantOf(ctx), questions, deps, capability, verify) }
        : {}),
      ...(deps.autoPilotReviews ? { reviews: deps.autoPilotReviews } : {}),
      ...(approvedMerge ? { approvedMerge } : {}),
      fullAutonomy: () => fullAutonomyCall(deps, capability),
    });
  const opening = capability ? await openPull(tenantOf(ctx), deps, capability, body as BrokerRequest) : undefined;
  const result = await call();
  const answered = upstreamStatus(result);
  if (answered >= 400 && answered < 500)
    await opening?.forget().catch(swallowAs("auto-pilot: PR opening cleanup", undefined));
  if (capability && answered === 201) {
    const enrollment = await watchCreatedPull(
      tenantOf(ctx),
      deps,
      capability,
      body as BrokerRequest,
      result,
      opening,
      policyFor,
      ctx.req && "signal" in ctx.req && ctx.req.signal instanceof AbortSignal ? ctx.req.signal : undefined,
    ).catch((error: unknown) => watchFailure(error, capability.runId));
    if (enrollment && typeof result.json === "object" && result.json) result.json = { ...result.json, ...enrollment };
  }
  if (!questions || !capability) return sendJson(res, result.status, result.json);
  if (result.mergeContext) await recordMergeContext(tenantOf(ctx), questions, deps, capability, result.mergeContext);
  const target = result.mergeQuestion ?? result.mergeConsent;
  if (!target) return sendJson(res, result.status, result.json);
  const cronId = cronIdOf(capability.threadRef);
  const watch = cronId ? await deps.crons.get(cronId) : null;
  const hold = cronId && (await watchHold(watch, deps.sessions, capability, target));
  const decision = await consentFor(questions, target, {
    changesAt: result.changesAt,
    questionOnly: !!result.mergeQuestion,
    ...(hold ? { watch: hold === true ? { threadRef: watch!.sessionRef! } : { hold } } : {}),
  });
  if ("refusal" in decision) return sendJson(res, refusalStatus(decision), decision.refusal);
  if (!result.mergeConsent) return sendJson(res, result.status, result.json);
  const personal = personalScope(capability.actorId);
  if (
    capability.scopeId !== personal &&
    (await deps.config.resolveSharingPostureDurable(personal, capability.scopeId)) !== "open"
  )
    return sendJson(res, 403, {
      error: "private_connections",
      message: "Use your GitHub connection in your own conversation, or open sharing to this conversation.",
    });
  const merged = await call(decision.consent);
  const upstream = upstreamStatus(merged);
  if (merged.status === 200 && (upstream < 200 || upstream >= 300))
    return sendJson(res, upstream >= 400 ? upstream : 502, merged.json);
  return sendJson(res, merged.status, merged.json);
}

export const credentialRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "POST", path: "/v1/credentials/broker", auth: { aud: "credential-broker" }, handle: brokerCredential },
];
