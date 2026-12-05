import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { DurableByteStore } from "../files/durable-byte-store.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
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

export type DriveRefusal = "invalid_path" | "conflict" | "not_found" | "read_only";

export type DriveCommit =
  { ok: true; revision: DriveRevision } | { ok: false; reason: DriveRefusal; head?: DriveRevision };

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
  commit(tenant: Tenant, rootId: string, actor: string, change: DriveChange): Promise<DriveCommit>;
}

type Row = Record<string, unknown>;

const COLUMNS = "seq, path, etag, blob_key, sha256, size, deleted, actor, created_at";
const REVISIONS = `SELECT ${COLUMNS} FROM drive_revisions WHERE tenant_id = $1 AND root_id = $2`;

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

const MAX_DRIVE_PATH_CHARS = 512;

export const driveLockKey = (rootId: string): string => `drive:${rootId}`;

export function isDrivePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= MAX_DRIVE_PATH_CHARS &&
    !path.includes("\\") &&
    ![...path].some((char) => char < " " || (char >= "\x7f" && char <= "\x9f")) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function createPostgresDriveStore(connectionString: string, bytes: DurableByteStore): DriveStore {
  const pg = createPgPool(connectionString);

  return {
    async list(tenant, rootId, { after, limit }) {
      const rows = await pg.forTenant(tenant).q(
        `SELECT * FROM (SELECT DISTINCT ON (path) ${COLUMNS} FROM drive_revisions
           WHERE tenant_id = $1 AND root_id = $2 AND path > $3 ORDER BY path, seq DESC) head
          WHERE NOT head.deleted ORDER BY path LIMIT $4`,
        [tenant.id, rootId, after ?? "", limit],
      );
      return rows.map(toRevision);
    },

    async history(tenant, rootId, path, { before, limit }) {
      if (!isDrivePath(path)) return [];
      const rows = await pg
        .forTenant(tenant)
        .q(`${REVISIONS} AND path = $3 AND ($4::bigint IS NULL OR seq < $4) ORDER BY seq DESC LIMIT $5`, [
          tenant.id,
          rootId,
          path,
          before ?? null,
          limit,
        ]);
      return rows.map(toRevision);
    },

    async open(tenant, rootId, path, seq) {
      if (!isDrivePath(path)) return null;
      const [row] = await pg
        .forTenant(tenant)
        .q(`${REVISIONS} AND path = $3 AND ($4::bigint IS NULL OR seq = $4) ORDER BY seq DESC LIMIT 1`, [
          tenant.id,
          rootId,
          path,
          seq ?? null,
        ]);
      if (!row || row.deleted === true) return null;
      const opened = await bytes.open(row.blob_key as string);
      if (!opened) throw new Error(`drive revision ${rootId}#${String(row.seq)} has no stored bytes`);
      return { revision: toRevision(row), stream: opened.stream };
    },

    async commit(tenant, rootId, actor, change) {
      if (!isDrivePath(change.path)) return { ok: false, reason: "invalid_path" };
      const put = "content" in change ? await bytes.put(change.content) : undefined;
      return pg.forTenant(tenant).transaction(async (client) => {
        const room = [tenant.id, rootId];
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [driveLockKey(rootId)]);
        const done = await client.query<Row>(`${REVISIONS} AND op_id = $3`, [...room, change.opId]);
        if (done.rows[0]) return { ok: true, revision: toRevision(done.rows[0]) };
        const latest = await client.query<Row>(`${REVISIONS} AND path = $3 ORDER BY seq DESC LIMIT 1`, [
          ...room,
          change.path,
        ]);
        const head = latest.rows[0]?.deleted === false ? latest.rows[0] : undefined;
        if (change.baseEtag === null ? head : typeof change.baseEtag === "string" && head?.etag !== change.baseEtag)
          return { ok: false, reason: "conflict", ...(head ? { head: toRevision(head) } : {}) };
        if ("delete" in change && !head) return { ok: false, reason: "not_found" };
        let stored = put ? { blobKey: put.blobKey, sha256: put.sha256, size: put.sizeBytes } : undefined;
        if ("restoreSeq" in change) {
          const source = await client.query<Row>(`${REVISIONS} AND path = $3 AND seq = $4 AND NOT deleted`, [
            ...room,
            change.path,
            change.restoreSeq,
          ]);
          if (!source.rows[0]) return { ok: false, reason: "not_found" };
          const { blob_key, sha256, size } = source.rows[0];
          stored = { blobKey: blob_key as string, sha256: sha256 as string, size: Number(size) };
        }
        const inserted = await client.query<Row>(
          `INSERT INTO drive_revisions (tenant_id, root_id, seq, path, etag, blob_key, sha256, size, deleted, actor, created_at, op_id)
           SELECT $1::uuid, $2::text, COALESCE(MAX(seq), 0) + 1, $3::text, $4::text, $5::text, $6::text, $7::bigint, $8::boolean, $9::text, $10::bigint, $11::text
             FROM drive_revisions WHERE tenant_id = $1 AND root_id = $2
           RETURNING ${COLUMNS}`,
          [
            ...room,
            change.path,
            randomUUID(),
            stored?.blobKey ?? null,
            stored?.sha256 ?? null,
            stored?.size ?? 0,
            !stored,
            actor,
            Date.now(),
            change.opId,
          ],
        );
        return { ok: true, revision: toRevision(inserted.rows[0]!) };
      });
    },
  };
}
