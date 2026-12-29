import type { AppDeps } from "./app-types.ts";
import { GENERIC_CHAT, parseGenericChatAccount, parseGenericChatRef } from "../surfaces/generic-chat/protocol.ts";
import type { Tenant } from "../tenants/context.ts";
import { scopeId, type Session } from "../types.ts";

export const LINKED_CHAT_QUEUE_ONLY = {
  reason: "linked_chat_queue_only",
  why: "Messages in this linked conversation can only be queued.",
};

export function linkedDirectChatRef(threadRef: string) {
  const target = parseGenericChatRef(GENERIC_CHAT, threadRef);
  return target?.kind === "dm" && !target.thread ? target : null;
}

export async function canContinueLinkedOnWeb(
  tenant: Tenant,
  deps: Pick<AppDeps, "linkedWebContinuation" | "sessions" | "identity">,
  principalId: string,
  session: Pick<Session, "threadRef" | "scopeId" | "type" | "surface">,
  decisions?: Map<string, Promise<boolean>>,
): Promise<boolean> {
  if (!deps.linkedWebContinuation || session.surface !== GENERIC_CHAT || session.type !== "dm") return false;
  const target = linkedDirectChatRef(session.threadRef);
  if (!target) return false;
  const actor = deps.identity.classify(principalId);
  if (!deps.identity.isInternal(actor) || session.scopeId !== scopeId("personal", actor.id)) return false;
  const account = parseGenericChatAccount(target.account);
  if (!account) return false;
  const key = `linked-web:${account.id}`;
  const existing = decisions?.get(key);
  if (existing) return existing;
  const decision = deps.sessions.tenantLookup
    .externalOrgTenant(deps.linkedWebContinuation.issuer, account.id)
    .then((serving) => serving === tenant.id);
  decisions?.set(key, decision);
  return decision;
}
