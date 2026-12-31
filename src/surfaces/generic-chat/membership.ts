import { recordAuditManyInBinding, type AuditLog } from "../../audit/audit-log.ts";
import type { IdentityService } from "../../identity/identity-service.ts";
import type { ScopeId } from "../../types.ts";
import { GENERIC_CHAT } from "./protocol.ts";

export function chatMembership(surface: string, identity: IdentityService, auditLog: AuditLog, orgScope: ScopeId) {
  const isInternal = (observedAt: number) => (email: string) =>
    email.includes("@") && identity.isInternal(identity.classify(email, false, observedAt));
  async function memberCheck(observedAt: number) {
    await identity.refresh();
    return isInternal(observedAt);
  }
  async function liftDirectorySyncDeactivation(emails: string[], observedAt: number) {
    const synced = emails.filter((email) => identity.deactivationSource(email) === "directory-sync");
    if (!synced.length) return;
    await identity.refresh(true);
    if (!emails.every(isInternal(observedAt))) throw new Error("Chat membership changed during roster verification");
    const { reactivated } = await identity.recordDirectorySync([], synced, observedAt);
    recordAuditManyInBinding(
      auditLog,
      reactivated.map((principalId) => ({
        at: Date.now(),
        principalId,
        action: "principal.reactivate",
        resource: "host-vouch",
        scopeLabel: orgScope,
      })),
    );
  }
  return surface === GENERIC_CHAT ? { memberCheck, onVouchedMembers: liftDirectorySyncDeactivation } : { memberCheck };
}
