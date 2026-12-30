import { recordAuditManyInBinding, type AuditLog } from "../../audit/audit-log.ts";
import type { IdentityService } from "../../identity/identity-service.ts";
import type { ScopeId } from "../../types.ts";
import { GENERIC_CHAT } from "./protocol.ts";

export function chatMembership(surface: string, identity: IdentityService, auditLog: AuditLog, orgScope: ScopeId) {
  const isInternal = (email: string) =>
    email.includes("@") && identity.isInternal(identity.classify(email, false, true));
  async function memberCheck() {
    await identity.refresh();
    return isInternal;
  }
  async function liftDirectorySyncDeactivation(emails: string[]) {
    const synced = emails.filter((email) => identity.deactivationSource(email) === "directory-sync");
    if (!synced.length) return;
    await identity.refresh(true);
    if (!emails.every(isInternal)) throw new Error("Chat membership changed during roster verification");
    const { reactivated } = await identity.recordDirectorySync([], synced);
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
