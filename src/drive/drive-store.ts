import { createHash, randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { DurableByteStore } from "../files/durable-byte-store.ts";
import { createPgPool, type PoolClient } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";

export interface DriveRevision {
  seq: number;
  path: string;
  etag: string;
  size: number;
  deleted: boolean;
  actor: string;
  createdAt: number;
  sha256?: string;
}

export type DriveChange = { opId: string; path: string; baseEtag?: string | null } & (
  { content: Uint8Array } | { delete: true } | { restoreSeq: number }
);

export type DriveRefusal = "invalid_path" | "duplicate_path" | "op_reused" | "conflict" | "not_found" | "mass_delete";

export type DriveCommit =
  { ok: true; revisions: DriveRevision[] } | { ok: false; reason: DriveRefusal; path: string; head?: DriveRevision };

export interface DriveStore {
  list(tenant: Tenant, rootId: string, page: { after?: string; limit: number }): Promise<DriveRevision[]>;
  history(
    tenant: Tenant,
    rootId: string,
    path: string,
    page: { before?: number; limit: number },
  ): Promise<DriveRevision[]>;
  open(
    tenant: Tenant,
    rootId: string,
    path: string,
    seq?: number,
  ): Promise<{ revision: DriveRevision; stream: Readable } | null>;
  commit(tenant: Tenant, rootId: string, actor: string, changes: readonly DriveChange[]): Promise<DriveCommit>;
}

type Row = Record<string, unknown>;
type StagedChange = DriveChange & { fingerprint: string; blob?: { blobKey: string; sha256: string; size: number } };

const COLUMNS = "seq, path, etag, blob_key, sha256, size, deleted, actor, created_at, op_id, fingerprint";
const HEADS = `SELECT DISTINCT ON (path) ${COLUMNS} FROM drive_revisions WHERE tenant_id = $1 AND root_id = $2`;

function toRevision(r: Row): DriveRevision {
  return {
    seq: Number(r.seq),
    path: r.path as string,
    etag: r.etag as string,
    size: Number(r.size),
    deleted: r.deleted === true,
    actor: r.actor as string,
    createdAt: Number(r.created_at),
    ...(r.sha256 != null ? { sha256: r.sha256 as string } : {}),
  };
}

function drivePath(path: string): string | null {
  const parts = path.split("/");
  const clean =
    path.length > 0 &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    parts.every((part) => part !== "" && part !== "." && part !== "..");
  return clean ? path : null;
}

function fingerprintOf(change: DriveChange, sha256: string | undefined): string {
  let body: unknown = "delete";
  if ("restoreSeq" in change) body = change.restoreSeq;
  else if (sha256) body = sha256;
  return createHash("sha256")
    .update(JSON.stringify([change.path, body, change.baseEtag ?? (change.baseEtag === null ? "absent" : "any")]))
    .digest("hex");
}

export function createPostgresDriveStore(connectionString: string, bytes: DurableByteStore): DriveStore {
  const pg = createPgPool(connectionString);

  async function append(
    client: PoolClient,
    tenantId: string,
    rootId: string,
    actor: string,
    changes: readonly StagedChange[],
  ): Promise<DriveCommit> {
    await client.query("INSERT INTO drive_cursors (tenant_id, root_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
      tenantId,
      rootId,
    ]);
    const cursor = await client.query<{ seq: string }>(
      "SELECT seq FROM drive_cursors WHERE tenant_id = $1 AND root_id = $2 FOR UPDATE",
      [tenantId, rootId],
    );
    const prior = await client.query<Row>(
      `SELECT ${COLUMNS} FROM drive_revisions WHERE tenant_id = $1 AND root_id = $2 AND op_id = ANY($3::text[])`,
      [tenantId, rootId, changes.map((change) => change.opId)],
    );
    const done = new Map(prior.rows.map((row) => [row.op_id as string, row]));
    for (const change of changes) {
      const row = done.get(change.opId);
      if (row && row.fingerprint !== change.fingerprint) return { ok: false, reason: "op_reused", path: change.path };
    }
    const fresh = changes.filter((change) => !done.has(change.opId));
    const heads = new Map(
      (
        await client.query<Row>(`${HEADS} AND path = ANY($3::text[]) ORDER BY path, seq DESC`, [
          tenantId,
          rootId,
          fresh.map((change) => change.path),
        ])
      ).rows.map((row) => [row.path as string, row]),
    );
    const live = (path: string) => (heads.get(path)?.deleted === false ? heads.get(path)! : undefined);
    const sources = new Map<string, Row>();
    for (const change of fresh) {
      const head = live(change.path);
      const conflict = (): DriveCommit => ({
        ok: false,
        reason: "conflict",
        path: change.path,
        ...(head ? { head: toRevision(head) } : {}),
      });
      if (change.baseEtag === null && head) return conflict();
      if (typeof change.baseEtag === "string" && head?.etag !== change.baseEtag) return conflict();
      if ("delete" in change && !head) return { ok: false, reason: "not_found", path: change.path };
      if ("restoreSeq" in change) {
        const source = (
          await client.query<Row>(
            `SELECT ${COLUMNS} FROM drive_revisions WHERE tenant_id = $1 AND root_id = $2 AND path = $3 AND seq = $4 AND NOT deleted`,
            [tenantId, rootId, change.path, change.restoreSeq],
          )
        ).rows[0];
        if (!source) return { ok: false, reason: "not_found", path: change.path };
        sources.set(change.opId, source);
      }
    }
    const deletes = fresh.filter((change) => "delete" in change);
    if (changes.length > 1 && deletes.length) {
      const files = await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM (${HEADS} ORDER BY path, seq DESC) head WHERE NOT head.deleted`,
        [tenantId, rootId],
      );
      if (deletes.length * 2 >= Number(files.rows[0]!.n))
        return { ok: false, reason: "mass_delete", path: deletes[0]!.path };
    }
    let seq = Number(cursor.rows[0]!.seq);
    const now = Date.now();
    for (const change of fresh) {
      const source = sources.get(change.opId);
      const stored = source
        ? { blobKey: source.blob_key as string, sha256: source.sha256 as string, size: Number(source.size) }
        : change.blob;
      seq += 1;
      const inserted = await client.query<Row>(
        `INSERT INTO drive_revisions (tenant_id, root_id, seq, path, etag, blob_key, sha256, size, deleted, actor, created_at, op_id, fingerprint)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${COLUMNS}`,
        [
          tenantId,
          rootId,
          seq,
          change.path,
          randomUUID(),
          stored?.blobKey ?? null,
          stored?.sha256 ?? null,
          stored?.size ?? 0,
          !stored,
          actor,
          now,
          change.opId,
          change.fingerprint,
        ],
      );
      done.set(change.opId, inserted.rows[0]!);
    }
    if (fresh.length)
      await client.query("UPDATE drive_cursors SET seq = $3 WHERE tenant_id = $1 AND root_id = $2", [
        tenantId,
        rootId,
        seq,
      ]);
    return { ok: true, revisions: changes.map((change) => toRevision(done.get(change.opId)!)) };
  }

  return {
    async list(tenant, rootId, { after, limit }) {
      const rows = await pg
        .forTenant(tenant)
        .q(
          `SELECT * FROM (${HEADS} AND path > $3 ORDER BY path, seq DESC) head WHERE NOT head.deleted ORDER BY path LIMIT $4`,
          [tenant.id, rootId, after ?? "", limit],
        );
      return rows.map(toRevision);
    },

    async history(tenant, rootId, path, { before, limit }) {
      const rows = await pg
        .forTenant(tenant)
        .q(
          `SELECT ${COLUMNS} FROM drive_revisions WHERE tenant_id = $1 AND root_id = $2 AND path = $3 AND seq < $4 ORDER BY seq DESC LIMIT $5`,
          [tenant.id, rootId, path, before ?? Number.MAX_SAFE_INTEGER, limit],
        );
      return rows.map(toRevision);
    },

    async open(tenant, rootId, path, seq) {
      const [row] = await pg
        .forTenant(tenant)
        .q(
          `SELECT ${COLUMNS} FROM drive_revisions WHERE tenant_id = $1 AND root_id = $2 AND path = $3 AND ($4::bigint IS NULL OR seq = $4) ORDER BY seq DESC LIMIT 1`,
          [tenant.id, rootId, path, seq ?? null],
        );
      if (!row || row.deleted === true) return null;
      const opened = await bytes.open(row.blob_key as string);
      if (!opened) throw new Error(`drive revision ${rootId}#${String(row.seq)} has no stored bytes`);
      return { revision: toRevision(row), stream: opened.stream };
    },

    async commit(tenant, rootId, actor, changes) {
      const paths = new Set<string>();
      for (const change of changes) {
        if (drivePath(change.path) === null) return { ok: false, reason: "invalid_path", path: change.path };
        if (paths.has(change.path)) return { ok: false, reason: "duplicate_path", path: change.path };
        paths.add(change.path);
      }
      const staged: StagedChange[] = [];
      for (const change of changes) {
        const put = "content" in change ? await bytes.put(change.content) : undefined;
        staged.push({
          ...change,
          fingerprint: fingerprintOf(change, put?.sha256),
          ...(put ? { blob: { blobKey: put.blobKey, sha256: put.sha256, size: put.sizeBytes } } : {}),
        });
      }
      return pg.forTenant(tenant).transaction((client) => append(client, tenant.id, rootId, actor, staged));
    },
  };
}
