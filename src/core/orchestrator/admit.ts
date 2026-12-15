import type { DetectInput, DetectResult, SessionRoute } from "../../agent/agent.ts";
import type { ApprovalDecisionTurn } from "./approvals.ts";
import { isSessionTurn } from "../turn-origin.ts";
import { findTrailingPartialTurn } from "../turn-resume.ts";
import type { TranscriptSource } from "../../sessions/transcript-source.ts";
import type { AuditEvent } from "../../audit/audit-log.ts";
import { orgId } from "../../config.ts";
import { createSpendLimits, spendLimitRefusal } from "../../ratelimit/spend-limits.ts";
import { personKey } from "../../directory/person.ts";
import { createCanWriteScope, rosterAdmits, rosterAudience } from "../../resolution/scope-membership.ts";
import { withAmbientWakes } from "../../resolution/ambient-wake.ts";
import { isSubagentThreadRef } from "../../sessions/session-syscalls.ts";
import { isSharedChat, sharedChatRequest } from "../../sessions/shared-chat.ts";
import { scopeId as toScopeId, type ScopeId, type Session, type TurnResult } from "../../types.ts";
import { errMessage, swallowAs } from "../../util/errors.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";
import type { Tenant } from "../../tenants/context.ts";

export class ProjectRosterChanged extends Error {}

type SpendLimitStatus = Awaited<ReturnType<ReturnType<typeof createSpendLimits>["status"]>>;
type Actor = OrchestratorInput["actor"];
type Conversation = OrchestratorInput["conversation"];

export async function admitSubagentSession(
  deps: OrchestratorDeps,
  conversation: Conversation,
  actor: Actor,
): Promise<{ delegatedSession: Session | null; refusal?: TurnResult }> {
  const delegatedSession = isSubagentThreadRef(conversation.threadRef)
    ? await deps.sessions.getByThread(conversation.threadRef)
    : null;
  if (isSubagentThreadRef(conversation.threadRef)) {
    const canWrite = createCanWriteScope({
      managedGroups: deps.managedGroups,
      directory: deps.directory,
      identity: deps.identity,
    });
    if (
      !delegatedSession?.spawnMeta ||
      delegatedSession.scopeId !== deps.resolution.scopeFor(conversation, actor) ||
      !(await deps.sessions.getForParticipant(delegatedSession.id, actor.id)) ||
      !(await withAmbientWakes(canWrite, deps.externalSlackPolicies)(
        { ...delegatedSession.spawnMeta, actor },
        delegatedSession.scopeId,
      ))
    )
      return {
        delegatedSession,
        refusal: { status: "refused", reason: "subagent session access is no longer current" },
      };
  }
  return { delegatedSession };
}

export function createManagedRoster(
  deps: OrchestratorDeps,
  input: OrchestratorInput,
  actor: Actor,
  conversation: Conversation,
) {
  const managedGroupRef =
    conversation.kind === "group" && conversation.channelRef && deps.managedGroups?.recognizes(conversation.channelRef)
      ? conversation.channelRef
      : undefined;
  const managedRosterIsCurrent = async (): Promise<boolean> => {
    if (!managedGroupRef) return true;
    const expected = new Set((input.sessionParticipantIds ?? []).map(personKey));
    const roster = await deps
      .managedGroups!.roster(managedGroupRef)
      .catch(swallowAs("managed group roster", undefined));
    const current = roster?.members;
    const currentKeys = current && new Set(current.map(personKey));
    return (
      roster?.version === input.scopeVersion &&
      !!current &&
      !!currentKeys &&
      rosterAdmits(current, actor.id, toScopeId("group", managedGroupRef)) &&
      currentKeys.size === expected.size &&
      [...currentKeys].every((key) => expected.has(key))
    );
  };
  const withManagedRosterVersion = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!managedGroupRef) return fn();
    const result = await deps.managedGroups!.withVersion(managedGroupRef, input.scopeVersion, fn);
    if (result === undefined) throw new ProjectRosterChanged();
    return result;
  };
  return { managedRosterIsCurrent, withManagedRosterVersion };
}

export const rosterChanged = (sessionId?: string): TurnResult => ({
  status: "refused",
  refusalKind: "project_version_changed",
  ...(sessionId ? { sessionId } : {}),
  reason: "membership changed while this was sending; send it again",
});

export function admitSharedChat(conversation: Conversation, session: Session | null): TurnResult | undefined {
  return session && isSharedChat(session) && conversation.kind !== "group" ? rosterChanged(session.id) : undefined;
}

export async function sharedChatInput(
  tenant: Tenant,
  deps: OrchestratorDeps,
  input: OrchestratorInput,
  session: Session | null | undefined,
): Promise<OrchestratorInput> {
  if (input.conversation.kind !== "dm" || !session || !isSharedChat(session)) return input;
  const ref = session.threadRef;
  const roster = await deps.managedGroups?.roster(ref);
  if (!roster) return input;
  const rehomed = sharedChatRequest(ref, ref, roster, await rosterAudience(deps, roster.members, input.actor));
  if (input.runId && input.runLeaseToken) await deps.runs?.rehome(tenant, input.runId, input.runLeaseToken, rehomed);
  return { ...input, ...rehomed };
}

export async function admitAudienceAndBudget(
  tenant: Tenant,
  deps: OrchestratorDeps,
  conversation: Conversation,
  actor: Actor,
  surface: ReturnType<OrchestratorDeps["surfaces"]["get"]>,
  external: boolean,
): Promise<TurnResult | undefined> {
  if (conversation.kind !== "dm" && !deps.identity.audienceIsAllInternal(conversation.audience)) {
    const externalAllowed =
      external ||
      (surface?.capabilities.externalParticipants &&
        (await deps.config.getExternalSlackParticipantsDurable(toScopeId("org", orgId()))));
    if (!externalAllowed) {
      return {
        status: "refused",
        refusalKind: "internal_only",
        reason: "internal-only: shared audience includes a non-internal participant",
      };
    }
  }

  if (deps.budget) {
    const b = await deps.budget.check(tenant, actor.id);
    if (!b.allowed) {
      return {
        status: "refused",
        reason: `budget exceeded ($${b.spentUsd.toFixed(2)} of $${b.limitUsd}); try again later`,
      };
    }
  }
  return undefined;
}

export async function detectAmbient(
  tenant: Tenant,
  { deps, input, audit, session, scopeId, conversation, resolution }: ApprovalDecisionTurn,
  route: SessionRoute & Pick<DetectInput, "assistant" | "reactionGuidance" | "recordModelCall" | "recordLlmRequest">,
  history: () => Promise<DetectInput["history"]>,
  retry?: TranscriptSource,
): Promise<TurnResult | undefined> {
  if (input.origin.kind !== "ambient" || isSessionTurn(input) || !deps.agent.shouldRespond) return;
  const sessionId = session.id;
  if (retry && findTrailingPartialTurn((await retry.forRender(sessionId)).items, input.runId)) return;
  const { threadRef } = conversation;
  const decision = await deps.agent
    .shouldRespond({
      ...route,
      session,
      scopeLabel: scopeId,
      systemPrompt: resolution.systemPrompt,
      message: input.text,
      recentContext: input.detectContext ?? "",
      ...(input.detectOpener ? { threadOpener: input.detectOpener } : {}),
      history: await history(),
    })
    .catch((e: unknown): DetectResult => {
      const message = errMessage(e);
      deps.errors.record(
        tenant,
        { category: "turn", code: "detection_failed", message, scopeLabel: scopeId, sessionId },
        e,
      );
      return { respond: false, reason: `detection failed: ${message}` };
    });
  if (decision.respond) return;
  const reactions = decision.reactions?.length ? decision.reactions : undefined;
  audit({
    action: reactions ? "turn.react" : "turn.silent",
    resource: threadRef,
    ...(decision.reason ? { detail: decision.reason } : {}),
  });
  console.error(
    `[orchestrator] turn.${reactions ? "react" : "silent"} (detection ${reactions ? `acknowledged emoji=${reactions.join(",")}` : "declined"}) thread=${threadRef}` +
      (decision.reason ? ` reason=${JSON.stringify(decision.reason)}` : ""),
  );
  return reactions ? { status: "react", sessionId, reactions } : { status: "silent", sessionId };
}

export async function checkSpendLimit(
  tenant: Tenant,
  spendLimits: ReturnType<typeof createSpendLimits> | undefined,
  deps: OrchestratorDeps,
  scopeId: ScopeId,
  audit: (event: Omit<AuditEvent, "at" | "principalId" | "scopeLabel">) => void,
): Promise<{ spendLimit: SpendLimitStatus | null; refusal?: TurnResult }> {
  const spendLimit = spendLimits
    ? await spendLimits.status(scopeId).catch((e: unknown) => {
        deps.errors.record(
          tenant,
          { category: "turn", code: "spend_limit_check", message: errMessage(e), scopeLabel: scopeId },
          e,
        );
        return null;
      })
    : null;
  if (spendLimit?.over) {
    audit({ action: "spend_limit.refused", resource: scopeId, detail: spendLimit.over });
    return {
      spendLimit,
      refusal: { status: "refused", reason: spendLimitRefusal(spendLimit), refusalKind: "model_budget" },
    };
  }
  return { spendLimit };
}
