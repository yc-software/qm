import { cronTriggerAuthority } from "../cron/authority.ts";
import type { Keychain, KeychainAsk, KeychainGrant } from "../credentials/keychain.ts";
import type { AuditLog } from "../audit/audit-log.ts";
import type { Destination, ScopeId, Session } from "../types.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Cron } from "./types.ts";
import { runTrigger, destinationVisible, type TriggerDeps, type TriggerOutcome } from "./run-trigger.ts";
import { principalDestination, withWebTranscriptText } from "../reach/reach.ts";
import { errMessage, swallow } from "../util/errors.ts";
import { isTransientFailure } from "../core/turn-error.ts";
import { cronIdOf } from "../sessions/session-store.ts";
import { samePerson } from "../directory/person.ts";
import { withTenant } from "../tenants/context.ts";
import { buildEventWakeEnvelope, DECISION_NOTIFICATION as NOTIFICATION } from "../wake/wake-envelope.ts";
import { stoppableRoot } from "../sessions/session-syscalls.ts";
export type SessionTree = Pick<SessionStore, "getByThread" | "sameScopeAncestors">;

export async function decisionRecipient(
  sessions: SessionTree,
  threadRef: string | undefined,
): Promise<{ threadRef?: string; subagent?: Session } | null> {
  if (!threadRef) return {};
  const session = await sessions.getByThread(threadRef);
  if (!session?.parentSessionId) return { threadRef };
  const top = await stoppableRoot(sessions, session);
  return top ? { threadRef: top.threadRef, subagent: session } : null;
}

const UNREACHABLE: TriggerOutcome = {
  ran: false,
  authzFailed: false,
  note: "the requesting subagent has no ancestor in its scope to tell",
};

function unheard(what: string, threadRef: string | undefined, outcome: TriggerOutcome): TriggerOutcome {
  if (outcome.note) swallow(`${what} (thread ${threadRef ?? "none"}): decision wake did not land`, outcome.note);
  return outcome;
}

const yourSubagent = (subagent: Session): string => `Your subagent${subagent.title ? ` "${subagent.title}"` : ""}`;

function delegated(subagent: Session | undefined, purpose: string, granted: boolean): string {
  if (!subagent) return "";
  return (
    ` ${yourSubagent(subagent)} asked for it (purpose: "${purpose}"). That subagent was not woken and nothing has run.` +
    (granted ? " The access covers you and any subagent you open here." : "")
  );
}

function resolutionInput(ask: KeychainAsk, grant?: KeychainGrant, subagent?: Session): string {
  const approved = ask.status === "approved";
  const scope = grant?.mode === "once" ? "for one credential use" : "until revoked";
  const what = ask.status === "declined" ? "declined" : "did not answer";
  return buildEventWakeEnvelope({
    reason: "credential-access",
    surface: "keychain-ask",
    attrs: { status: ask.status },
    at: new Date(ask.resolvedAt ?? Date.now()),
    why:
      (approved
        ? `The credential owner approved access ${scope}; it is now in this conversation's grants.`
        : `The credential owner ${what} the access request.`) + delegated(subagent, ask.purpose, approved),
    instructions: `${NOTIFICATION} ${
      approved
        ? "Otherwise carry on with the work that still needs this credential, and tell the requester in one short line."
        : "Otherwise tell the requester in one short line and offer to continue another way."
    }`,
  });
}

export interface AskResolutionDeps extends TriggerDeps {
  getCron?: (id: string) => Promise<Cron | null>;
  getAsk?: (id: string) => Promise<KeychainAsk | null>;
  getGrant?: (id: string) => Promise<KeychainGrant | null>;
  sessionTree: SessionTree;
}

function fallbackText(ask: KeychainAsk): string {
  if (ask.status === "approved")
    return "Access approved. Nothing has run with it yet; it's there when the work needs it.";
  return ask.status === "declined" ? "Access was declined." : "The access request expired.";
}

export async function fireAskResolution(
  deps: AskResolutionDeps,
  ask: KeychainAsk,
  grant?: KeychainGrant,
): Promise<TriggerOutcome> {
  if (!grant && ask.status === "approved" && ask.grantId) {
    grant = (await deps.getGrant?.(ask.grantId)) ?? undefined;
  }
  const recipient = await decisionRecipient(deps.sessionTree, ask.requesterThreadRef);
  const cronId = cronIdOf(recipient?.threadRef);
  const cron = cronId ? await deps.getCron?.(cronId) : undefined;
  if (
    cronId &&
    (!cron ||
      cron.archived ||
      (!cron.enabled && (cron.schedule.everyMs !== undefined || cron.schedule.cron !== undefined)) ||
      cron.ownerScopeId !== ask.requesterScopeId ||
      !samePerson(cron.owner, ask.requesterId))
  ) {
    return unheard(`keychain: ask ${ask.id}`, ask.requesterThreadRef, {
      ran: false,
      authzFailed: true,
      note: "the originating cron is unavailable or no longer authorizes this request",
    });
  }
  const destination = cron ? cron.destination : ask.requesterDestination;
  const outcome = !recipient
    ? UNREACHABLE
    : await runTrigger(deps, {
        ...cronTriggerAuthority(
          cron ?? {
            owner: ask.requesterId,
            ownerScopeId: ask.requesterScopeId,
            ...(ask.botActor ? { botActor: true } : {}),
          },
        ),
        ...(ask.webhookOrigin || cron?.webhookOrigin ? { webhookOrigin: true } : {}),
        input: resolutionInput(ask, grant, recipient.subagent),
        fireKey: `ask:${ask.id}:${ask.status}`,
        surface: "keychain-ask",
        ...(cron?.runtime ? { runtime: cron.runtime } : {}),
        ...(destination ? { destination } : {}),
        ...(recipient.threadRef ? { threadRef: recipient.threadRef } : {}),
        ...(ask.continuesRunId ? { continuesRunId: ask.continuesRunId } : {}),
      });
  if (outcome.inFlight) throw new Error("the credential decision wake is already running for this request");
  if (outcome.ran && (outcome.status === "ok" || outcome.status === "pending_approval")) return outcome;
  unheard(`keychain: ask ${ask.id}`, ask.requesterThreadRef, outcome);
  if (cronId && (!outcome.ran || outcome.status === "refused")) return outcome;
  if (!outcome.ran && !outcome.authzFailed) {
    const cur = await deps.getAsk?.(ask.id);
    if (cur?.notifiedAt !== undefined) return outcome;
  }
  const fallbackDestination = cronId ? principalDestination(ask.ownerId, ask.ownerId) : ask.requesterDestination;
  if (fallbackDestination && (await destinationVisible(deps, ask.requesterId, fallbackDestination))) {
    await deps.deliveries.enqueue({
      destination: withWebTranscriptText(fallbackDestination),
      text: fallbackText(ask),
      idempotencyKey: `ask:${ask.id}:${ask.status}:fallback`,
    });
  }
  return outcome;
}

export interface DropResolution {
  id: string;
  ownerId: string;
  service: string;
  purpose: string;
  audienceScopeId: ScopeId;
  destination?: Destination;
  threadRef?: string;
  continuesRunId?: string;
  grantId?: string;
  credentialHandle?: string;
  granted: boolean;
  pendingSiblings?: string[];
  botActor?: boolean;
  webhookOrigin?: true;
}

function dropResolutionInput(drop: DropResolution, subagent?: Session): string {
  const waiting = !!drop.pendingSiblings?.length;
  const where = drop.granted
    ? `now in the keychain and granted to this conversation — request \`${drop.credentialHandle}\` in execute.credentials when something needs it`
    : `now in your keychain and available here`;
  const next = waiting
    ? `Heads-up: other drop links from this conversation (${drop.pendingSiblings!.map((s) => `\`${s}\``).join(", ")}) haven't been filled yet — ` +
      `if the task still needs them, acknowledge and keep waiting; don't run it on partial credentials.`
    : `${NOTIFICATION} Otherwise carry on with the work that needed it.`;
  const asker = subagent ? ` ${yourSubagent(subagent)} made the link; it was not woken and nothing has run.` : "";
  return (
    `Your \`${drop.service}\` credential was just supplied securely via a secret-drop link (for: "${drop.purpose}"). ` +
    `It is ${where}.${asker} ${next}`
  );
}

function dropFallbackText(drop: DropResolution): string {
  return `Your \`${drop.service}\` credential was saved to the keychain${drop.granted ? " and granted to this conversation" : ""}. Nothing has run with it yet.`;
}

export async function fireDropResolution(
  deps: TriggerDeps & { sessionTree: SessionTree },
  drop: DropResolution,
): Promise<TriggerOutcome> {
  const recipient = await decisionRecipient(deps.sessionTree, drop.threadRef);
  const outcome = !recipient
    ? UNREACHABLE
    : await runTrigger(deps, {
        owner: drop.ownerId,
        ownerScopeId: drop.audienceScopeId,
        input: dropResolutionInput(drop, recipient.subagent),
        fireKey: `drop:${drop.id}`,
        surface: "secret-drop",
        ...(drop.botActor ? { botActor: true } : {}),
        ...(drop.webhookOrigin ? { webhookOrigin: true } : {}),
        ...(drop.destination ? { destination: drop.destination } : {}),
        ...(recipient.threadRef ? { threadRef: recipient.threadRef } : {}),
        ...(drop.continuesRunId ? { continuesRunId: drop.continuesRunId } : {}),
      }).catch((error: unknown): TriggerOutcome => {
        if (!isTransientFailure(error)) throw error;
        swallow("secret-drop: decision wake cut off", error);
        return { authzFailed: false, ran: false, note: errMessage(error) };
      });
  if (outcome.inFlight) return outcome;
  if (outcome.ran && (outcome.status === "ok" || outcome.status === "pending_approval")) return outcome;
  unheard(`secret-drop: drop ${drop.id}`, drop.threadRef, outcome);
  if (drop.destination && (await destinationVisible(deps, drop.ownerId, drop.destination))) {
    await deps.deliveries.enqueue({
      destination: withWebTranscriptText(drop.destination),
      text: dropFallbackText(drop),
      idempotencyKey: `drop:${drop.id}:fallback`,
    });
  }
  return outcome;
}

export function createAskExpirySweep(deps: {
  keychain: Keychain;
  fire: (ask: KeychainAsk) => Promise<unknown>;
  auditLog?: AuditLog;
}): (now: number) => Promise<void> {
  return async (now) => {
    for (const ask of await deps.keychain.unnotifiedResolvedAsks(now))
      await withTenant(ask.tenantId, async (tenant) => {
        if (ask.status === "expired") {
          deps.auditLog?.record(tenant, {
            at: now,
            principalId: ask.ownerId,
            action: "keychain.ask.expire",
            resource: ask.id,
            scopeLabel: ask.requesterScopeId,
          });
        }
        try {
          await deps.fire(ask);
          await deps.keychain.markAskNotified(ask.id, ask.status);
        } catch (e) {
          swallow(`keychain: ask sweep fire failed for ${ask.id} (will retry next tick)`, e);
        }
      });
  };
}
