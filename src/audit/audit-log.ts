import type { ScopeId } from "../types.ts";
import { ambientTenant, boundTenant, type Tenant } from "../tenants/context.ts";
import { reportFailure } from "../util/errors.ts";

export interface AuditEvent {
  at: number;
  principalId: string;
  action: string;
  resource: string;
  scopeLabel: ScopeId;
  status?: string;
  detail?: string;
  impersonatedBy?: string;
}

export interface AuditLog {
  record(t: Tenant, e: AuditEvent): void;
  recordMany?(t: Tenant, events: readonly AuditEvent[]): void;
  recordOnce?(t: Tenant, key: string, e: AuditEvent): Promise<void>;
  events(t: Tenant): Promise<readonly AuditEvent[]>;
  tail(
    t: Tenant,
    opts: {
      limit: number;
      scopeLabel?: ScopeId;
      action?: string | readonly string[];
      since?: number;
      resourceContains?: string;
      principalId?: string;
    },
  ): Promise<readonly AuditEvent[]>;
}

export const SECURITY_FLAGGED = "security_posture.flagged";
export const SECURITY_TOOL_RESULT_QUARANTINE = "security_posture.tool_result_quarantine";

export function recordAuditManyInBinding(
  auditLog: Pick<AuditLog, "record" | "recordMany"> | undefined,
  events: readonly AuditEvent[],
): void {
  if (!auditLog || !events.length) return;
  if (boundTenant() === undefined) reportFailure("audit: persist event", new Error("No tenant is bound to this work"));
  else {
    const tenant = ambientTenant();
    if (auditLog.recordMany) auditLog.recordMany(tenant, events);
    else for (const e of events) auditLog.record(tenant, e);
  }
}

export function recordAuditInBinding(
  auditLog: Pick<AuditLog, "record" | "recordMany"> | undefined,
  e: AuditEvent,
): void {
  recordAuditManyInBinding(auditLog, [e]);
}
