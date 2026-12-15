import type { ProcessCredentialFiles } from "../credentials/execute-files.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import { claimRows, type ClaimedRow } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";

export type ProcessKind = "build" | "dev-server" | "background" | "terminal";

const DECLARED_KINDS: ReadonlySet<ProcessKind> = new Set<ProcessKind>([
  "build",
  "dev-server",
  "background",
  "terminal",
]);

export function isDeclaredKind(kind: string): kind is ProcessKind {
  return DECLARED_KINDS.has(kind as ProcessKind);
}

export type ProcessStatus = "running" | "exited" | "reaped";

export interface ProcessRecord {
  processId: string;
  scopeId: string;
  sandboxId?: string;
  kind: ProcessKind;
  command: string;
  purpose?: string;
  startedAt: number;
  expiresAt: number;
  status: ProcessStatus;
  sessionRef?: string;
  runId?: string;
  botActor?: string;
  credentialsPending?: boolean;
}

interface NewProcessRecord {
  processId: string;
  scopeId: string;
  sandboxId: string;
  kind: ProcessKind;
  command: string;
  purpose?: string;
  ttlMs: number;
  sessionRef?: string;
  runId?: string;
  credentialFiles?: ProcessCredentialFiles;
}

export type JobStarter = { tenant: Tenant; actorId: string; botActor: boolean };

export interface ProcessRegistry {
  register(rec: NewProcessRecord): Promise<ProcessRecord>;
  get(processId: string): Promise<ProcessRecord | null>;
  listByScope(scopeId: string): Promise<ProcessRecord[]>;
  backgroundJobsFor(
    tenant: Tenant,
    job: { scopeId: string; sessionRef: string | undefined },
    limit: number,
  ): Promise<ProcessRecord[]>;
  runningJobStartedBy(
    starter: JobStarter,
    job: { scopeId: string; sandboxId: string; command: string },
  ): Promise<string | null>;
  liveByScope(scopeId: string, now?: number): Promise<ProcessRecord[]>;
  listLive(now?: number): Promise<ProcessRecord[]>;
  getMany(tenant: Tenant, processIds: readonly string[]): Promise<ProcessRecord[]>;
  markStatus(processId: string, status: ProcessStatus): Promise<boolean>;
  credentialFiles(processId: string): Promise<ProcessCredentialFiles | null>;
  setCredentialFiles(processId: string, files: ProcessCredentialFiles | null): Promise<void>;
  claimExpired(now?: number): Promise<ClaimedRow[]>;
  claimLiveBotJobs(now?: number): Promise<ClaimedRow[]>;
  delete(processId: string): Promise<void>;
  close?(): void;
}

function newRecord(rec: NewProcessRecord, now: number): ProcessRecord {
  if (!isDeclaredKind(rec.kind)) throw new Error(`process kind not declared: ${rec.kind}`);
  return {
    processId: rec.processId,
    scopeId: rec.scopeId,
    sandboxId: rec.sandboxId,
    kind: rec.kind,
    command: rec.command,
    ...(rec.purpose ? { purpose: rec.purpose } : {}),
    startedAt: now,
    expiresAt: now + rec.ttlMs,
    status: "running",
    ...(rec.sessionRef ? { sessionRef: rec.sessionRef } : {}),
    ...(rec.runId ? { runId: rec.runId } : {}),
  };
}

function pgRowToRecord(r: Record<string, unknown>): ProcessRecord {
  return {
    processId: r.process_id as string,
    scopeId: r.scope_id as string,
    ...(r.sandbox_id ? { sandboxId: r.sandbox_id as string } : {}),
    kind: r.kind as ProcessKind,
    command: r.command as string,
    ...(r.purpose ? { purpose: r.purpose as string } : {}),
    startedAt: Number(r.started_at),
    expiresAt: Number(r.expires_at),
    status: r.status as ProcessStatus,
    ...(r.session_ref ? { sessionRef: r.session_ref as string } : {}),
    ...(r.run_id ? { runId: r.run_id as string } : {}),
    ...(r.bot_actor ? { botActor: r.bot_actor as string } : {}),
    ...(r.credential_files != null ? { credentialsPending: true } : {}),
  };
}

export function createPostgresProcessRegistry(connectionString: string): ProcessRegistry {
  const pg = createPgPool(connectionString);

  const { q } = pg;
  return {
    async register(rec) {
      const row = newRecord(rec, Date.now());
      await q(
        `INSERT INTO process_sessions(process_id, scope_id, kind, command, started_at, expires_at, status, session_ref, run_id, sandbox_id, purpose, credential_files)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          row.processId,
          row.scopeId,
          row.kind,
          row.command,
          row.startedAt,
          row.expiresAt,
          row.status,
          row.sessionRef ?? null,
          row.runId ?? null,
          row.sandboxId,
          row.purpose ?? null,
          rec.credentialFiles ? JSON.stringify(rec.credentialFiles) : null,
        ],
      );
      return row;
    },
    async credentialFiles(processId) {
      const rows = await q("SELECT credential_files FROM process_sessions WHERE process_id = $1", [processId]);
      return (rows[0]?.credential_files as ProcessCredentialFiles | null | undefined) ?? null;
    },
    async setCredentialFiles(processId, files) {
      await q("UPDATE process_sessions SET credential_files = $2 WHERE process_id = $1", [
        processId,
        files ? JSON.stringify(files) : null,
      ]);
    },
    async get(processId) {
      const rows = await q("SELECT * FROM process_sessions WHERE process_id = $1", [processId]);
      return rows.length ? pgRowToRecord(rows[0]!) : null;
    },
    async listByScope(scopeId) {
      return (await q("SELECT * FROM process_sessions WHERE scope_id = $1", [scopeId])).map(pgRowToRecord);
    },
    async backgroundJobsFor(tenant, { scopeId, sessionRef }, limit) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT * FROM process_sessions WHERE tenant_id = $1 AND scope_id = $2 AND kind = 'background'
           AND (status = 'running' OR session_ref IS NOT DISTINCT FROM $3)
         ORDER BY status = 'running' DESC, started_at DESC LIMIT $4`,
        [tenant.id, scopeId, sessionRef ?? null, limit],
      );
      return rows.map(pgRowToRecord);
    },
    async runningJobStartedBy({ tenant, actorId, botActor }, { scopeId, sandboxId, command }) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT p.process_id FROM process_sessions p JOIN runs r ON r.tenant_id = p.tenant_id AND r.id = p.run_id
          WHERE p.tenant_id = $1 AND p.scope_id = $2 AND p.sandbox_id = $3 AND p.command = $4 AND p.kind = 'background'
            AND p.status = 'running' AND pg_input_is_valid(r.request, 'jsonb') AND r.request::jsonb -> 'actor' ->> 'id' = $5
            AND (r.bot_limited OR coalesce(r.request::jsonb ->> 'botActor' = 'true', false)) = $6 LIMIT 1`,
        [tenant.id, scopeId, sandboxId, command, actorId, botActor],
      );
      return (rows[0]?.process_id as string | undefined) ?? null;
    },
    async liveByScope(scopeId, now = Date.now()) {
      const rows = await q(
        "SELECT * FROM process_sessions WHERE scope_id = $1 AND status = 'running' AND expires_at > $2",
        [scopeId, now],
      );
      return rows.map(pgRowToRecord);
    },
    async getMany(tenant, processIds) {
      const rows = await pg
        .forTenant(tenant)
        .q("SELECT * FROM process_sessions WHERE tenant_id = $1 AND process_id = ANY($2)", [tenant.id, processIds]);
      return rows.map(pgRowToRecord);
    },
    async listLive(now = Date.now()) {
      const rows = await q("SELECT * FROM process_sessions WHERE status = 'running' AND expires_at > $1", [now]);
      return rows.map(pgRowToRecord);
    },
    async markStatus(processId, status) {
      const updated = await q("UPDATE process_sessions SET status = $1 WHERE process_id = $2 RETURNING process_id", [
        status,
        processId,
      ]);
      return updated.length > 0;
    },
    async claimExpired(now = Date.now()) {
      return claimRows({ q }, "claim_expired_process_sessions", [now]);
    },
    async claimLiveBotJobs(now = Date.now()) {
      return claimRows({ q }, "claim_live_bot_process_sessions", [now]);
    },
    async delete(processId) {
      await q("DELETE FROM process_sessions WHERE process_id = $1", [processId]);
    },
  };
}
