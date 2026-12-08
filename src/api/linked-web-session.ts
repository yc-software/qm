import type { AppDeps } from "./app-types.ts";
import { GENERIC_CHAT, parseGenericChatAccount, parseGenericChatRef } from "../surfaces/generic-chat/protocol.ts";
import { ambientTenant } from "../tenants/context.ts";
import { scopeId, type Session } from "../types.ts";

export async function canContinueLinkedOnWeb(
  deps: Pick<AppDeps, "linkedWebContinuation" | "sessions" | "identity">,
  principalId: string,
  session: Pick<Session, "threadRef" | "scopeId" | "type" | "surface">,
  decisions?: Map<string, Promise<boolean>>,
): Promise<boolean> {
  if (!deps.linkedWebContinuation || session.surface !== GENERIC_CHAT || session.type !== "dm") return false;
  const target = parseGenericChatRef(session.threadRef);
  if (!target || target.kind !== "dm" || target.thread) return false;
  const actor = deps.identity.classify(principalId);
  if (!deps.identity.isInternal(actor) || session.scopeId !== scopeId("personal", actor.id)) return false;
  const account = parseGenericChatAccount(target.account);
  if (!account) return false;
  const key = `linked-web:${account.id}`;
  const existing = decisions?.get(key);
  if (existing) return existing;
  const tenant = ambientTenant().id;
  const decision = deps.sessions.tenantLookup
    .externalOrgTenant(deps.linkedWebContinuation.issuer, account.id)
    .then((owner) => owner === tenant);
  decisions?.set(key, decision);
  return decision;
}
