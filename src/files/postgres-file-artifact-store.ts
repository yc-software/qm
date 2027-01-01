import { MIMEType } from "node:util";
import { likeContains } from "../persistence/like.ts";
import { createPgPool, withPgTransaction } from "../persistence/pg-pool.ts";
import { claimRows, inTenant } from "../tenants/claim.ts";
import type { ScopeId } from "../types.ts";
import { forEachConcurrent } from "../util/async.ts";
import { reportFailure } from "../util/errors.ts";
import { editBlobKey, isEditBlobKey, type DurableByteStore } from "./durable-byte-store.ts";
import {
  FileArtifactDeletedError,
  clampFilePageLimit,
  decodeCursor,
  encodeCursor,
  type FileArtifact,
  type FileArtifactRef,
  type FileArtifactStore,
  type FileDirection,
  type FilePage,
  type FileSource,
  type ListOwnedOptions,
} from "./file-artifact-store.ts";

const EDIT_STAGE_LEASE_MS = 24 * 60 * 60 * 1000;
const RECLAIM_DELETE_CONCURRENCY = 8;
const PG_NOW_MS = "floor(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint";

function storedMimetype(mimetype: string): string {
  try {
    return new MIMEType(mimetype).toString();
  } catch {
    return "application/octet-stream";
  }
}

function rowToArtifact(r: Record<string, unknown>): FileArtifact {
  return {
    id: r.id as string,
    ownerScopeId: r.owner_scope_id as ScopeId,
    createdBy: r.created_by as string,
    name: r.name as string,
    path: r.path as string,
    mimetype: r.mimetype as string,
    sizeBytes: Number(r.size_bytes),
    blobKey: (r.blob_key as string | null) ?? null,
    sha256: (r.sha256 as string | null) ?? null,
    direction: r.direction as FileDirection,
    source: r.source as FileSource,
    ...(r.created_in_scope != null ? { createdInScope: r.created_in_scope as ScopeId } : {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    enabled: r.enabled as boolean,
  };
}

export function createPostgresFileArtifactStore(
  connectionString: string,
  byteStore: DurableByteStore,
): FileArtifactStore {
  const { q, query, pool, forTenant } = createPgPool(connectionString);

  async function getRows(ids: readonly string[]): Promise<FileArtifact[]> {
    if (ids.length === 0) return [];
    const rows = await q("SELECT * FROM file_artifacts WHERE id = ANY($1::text[])", [ids]);
    return rows.map(rowToArtifact);
  }

  async function getRow(id: string): Promise<FileArtifact | null> {
    return (await getRows([id]))[0] ?? null;
  }

  async function listFiles(
    scopes: readonly ScopeId[],
    opts?: ListOwnedOptions,
    sharedRefs?: readonly FileArtifactRef[],
  ): Promise<FilePage> {
    const owned = opts?.ownerScope != null ? scopes.filter((scope) => scope === opts.ownerScope) : scopes;
    const refs =
      opts?.ownerScope != null && sharedRefs !== undefined
        ? sharedRefs.filter((ref) => ref.ownerScopeId === opts.ownerScope)
        : sharedRefs;
    if (owned.length === 0 && !refs?.length) return { files: [] };
    const limit = clampFilePageLimit(opts?.limit);
    const cursor = opts?.cursor ? decodeCursor(opts.cursor) : null;
    const params: unknown[] = [owned as string[]];
    let access = "owner_scope_id = ANY($1::text[])";
    if (refs !== undefined) {
      const ownersIdx = params.push(refs.map((r) => r.ownerScopeId));
      const idsIdx = params.push(refs.map((r) => r.id));
      access = `(${access} OR (enabled = TRUE AND (owner_scope_id, id) IN (SELECT * FROM unnest($${ownersIdx}::text[], $${idsIdx}::text[]))))`;
    }
    const filters = [access];
    if (opts?.createdInScope != null) {
      params.push(opts.createdInScope);
      filters.push(`created_in_scope = $${params.length}::text`);
    }
    if (opts?.ownerScope != null) {
      params.push(opts.ownerScope);
      filters.push(`owner_scope_id = $${params.length}::text`);
    }
    if (!opts?.includeDisabled) filters.push("enabled = TRUE");
    if (opts?.nameQuery != null) {
      params.push(likeContains(opts.nameQuery));
      filters.push(`name ILIKE $${params.length}::text ESCAPE '\\'`);
    }
    if (opts?.name != null) {
      params.push(opts.name);
      filters.push(`name = $${params.length}::text`);
    }
    const visible = `SELECT * FROM file_artifacts WHERE ${filters.join(" AND ")}`;
    const documents =
      sharedRefs === undefined
        ? visible
        : `
      SELECT DISTINCT ON (
        COALESCE(created_in_scope, owner_scope_id),
        CASE WHEN starts_with(COALESCE(blob_key, ''), 'files/edits/') THEN blob_key
             ELSE COALESCE(sha256, 'id:' || id) END
      ) *
      FROM (${visible}) visible
      ORDER BY COALESCE(created_in_scope, owner_scope_id),
               CASE WHEN starts_with(COALESCE(blob_key, ''), 'files/edits/') THEN blob_key
                    ELSE COALESCE(sha256, 'id:' || id) END,
               (owner_scope_id = ANY($1::text[])) DESC, created_at ASC, id ASC`;
    let pageFilter = "";
    if (cursor) {
      params.push(cursor.createdAt, cursor.id);
      pageFilter = `WHERE (created_at, id) < ($${params.length - 1}::bigint, $${params.length}::text)`;
    }
    params.push(limit + 1);
    const rows = await q(
      `SELECT * FROM (${documents}) documents ${pageFilter}
      ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    const all = rows.map(rowToArtifact);
    const files = all.slice(0, limit);
    const nextCursor = all.length > limit && files.length > 0 ? encodeCursor(files[files.length - 1]!) : undefined;
    return { files, ...(nextCursor ? { nextCursor } : {}) };
  }

  return {
    async put(input) {
      const existing = await getRow(input.id);
      if (existing) return { artifact: existing, created: false };

      const { blobKey, sizeBytes, sha256 } = await byteStore.put(
        input.data,
        input.maxBytes != null ? { maxBytes: input.maxBytes } : {},
      );
      return this.publish({ ...input, blobKey, sizeBytes, sha256 });
    },

    async publish(input) {
      const { blobKey, sizeBytes, sha256 } = input;
      if (isEditBlobKey(blobKey)) throw new Error(`cannot publish private edit blob key: ${blobKey}`);
      const at = input.createdAt ?? Date.now();
      return withPgTransaction(await pool(), async (client) => {
        if (input.reuseExistingPath) {
          await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
            `file-path:${input.ownerScopeId}:${input.path}`,
          ]);
          const existing = await client.query(
            "SELECT * FROM file_artifacts WHERE owner_scope_id=$1 AND path=$2 AND enabled=TRUE ORDER BY created_at DESC,id DESC LIMIT 1",
            [input.ownerScopeId, input.path],
          );
          if (existing.rows[0]) return { artifact: rowToArtifact(existing.rows[0]), created: false };
        }
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`file-artifact:${input.id}`]);
        const deleted = await client.query("SELECT id FROM file_artifact_deletions WHERE id=$1", [input.id]);
        if (deleted.rows.length) throw new FileArtifactDeletedError();
        const ins = await client.query(
          `INSERT INTO file_artifacts
           (id, kind, owner_scope_id, path, name, mimetype, size_bytes, blob_key, sha256,
            direction, created_by, created_in_scope, created_at, updated_at, enabled, source)
         VALUES ($1,'file',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,TRUE,'live')
         ON CONFLICT (tenant_id, id) DO NOTHING`,
          [
            input.id,
            input.ownerScopeId,
            input.path,
            input.name,
            storedMimetype(input.mimetype),
            sizeBytes,
            blobKey,
            sha256,
            input.direction,
            input.createdBy,
            input.createdInScope ?? null,
            at,
          ],
        );
        const result = await client.query("SELECT * FROM file_artifacts WHERE id=$1", [input.id]);
        return { artifact: rowToArtifact(result.rows[0]), created: (ins.rowCount ?? 0) > 0 };
      });
    },

    async get(id, opts) {
      const r = await getRow(id);
      if (!r) return null;
      if (!r.enabled && !opts?.includeDisabled) return null;
      return r;
    },

    async getMany(ids) {
      const unique = [...new Set(ids)];
      return (await getRows(unique)).filter((r) => r.enabled);
    },

    async openArtifact(artifact, range) {
      if (!artifact.enabled || !artifact.blobKey) return null;
      const bytes = await byteStore.open(artifact.blobKey, range);
      if (!bytes) return null;
      return { artifact, sizeBytes: bytes.sizeBytes, stream: bytes.stream };
    },

    async open(id, range) {
      const r = await getRow(id);
      if (!r || !r.enabled || !r.blobKey) return null;
      const bytes = await byteStore.open(r.blobKey, range);
      if (!bytes) return null;
      return { artifact: r, sizeBytes: bytes.sizeBytes, stream: bytes.stream };
    },

    listOwnedByScopes: (scopes, opts) => listFiles(scopes, opts),

    listDocuments: (scopes, sharedRefs, opts) => listFiles(scopes, opts, sharedRefs),

    async resolveByIds(refs) {
      if (refs.length === 0) return [];
      const owners = refs.map((r) => r.ownerScopeId as string);
      const ids = refs.map((r) => r.id);
      const rows = await q(
        `SELECT * FROM file_artifacts
           WHERE enabled = TRUE
             AND (owner_scope_id, id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
        [owners, ids],
      );
      return rows.map(rowToArtifact);
    },

    async setEnabled(id, enabled) {
      await query("UPDATE file_artifacts SET enabled = $2, updated_at = $3 WHERE id = $1", [id, enabled, Date.now()]);
    },

    async setOwnerScope(tenant, id, ownerScopeId) {
      await forTenant(tenant).q(
        "UPDATE file_artifacts SET owner_scope_id = $3, updated_at = $4 WHERE tenant_id = $1 AND id = $2",
        [tenant.id, id, ownerScopeId, Date.now()],
      );
    },

    async replaceContent(tenant, held, precondition, data, maxBytes, editedBy, impersonatedBy, beforeCommit) {
      const blobKey = editBlobKey(tenant.id);
      const dbTenant = forTenant(tenant);
      const expedite = () =>
        dbTenant
          .query(
            `INSERT INTO file_edit_blobs (tenant_id, blob_key, reclaim_after, claim_token)
             SELECT $1, $2, ${PG_NOW_MS}, NULL
              WHERE NOT EXISTS (
                SELECT 1
                  FROM file_artifacts
                 WHERE tenant_id = $1
                   AND blob_key = $2
                   AND starts_with(blob_key, 'files/edits/')
              )
             ON CONFLICT (tenant_id, blob_key) DO UPDATE
               SET reclaim_after = LEAST(file_edit_blobs.reclaim_after, EXCLUDED.reclaim_after),
                   claim_token = NULL`,
            [tenant.id, blobKey],
          )
          .catch((cleanupErr: unknown) => reportFailure("files: expedite edit blob reclaim", cleanupErr));
      const expediteStagedOnly = () =>
        dbTenant
          .query(
            `UPDATE file_edit_blobs
                SET reclaim_after = LEAST(reclaim_after, ${PG_NOW_MS}),
                    claim_token = NULL
              WHERE tenant_id = $1 AND blob_key = $2`,
            [tenant.id, blobKey],
          )
          .catch((cleanupErr: unknown) => reportFailure("files: expedite edit blob reclaim", cleanupErr));
      await dbTenant.query(
        `INSERT INTO file_edit_blobs (tenant_id, blob_key, reclaim_after)
         VALUES ($1, $2, ${PG_NOW_MS} + $3)`,
        [tenant.id, blobKey, EDIT_STAGE_LEASE_MS],
      );
      let sizeBytes: number;
      let sha256: string;
      try {
        ({ sizeBytes, sha256 } = await byteStore.put(data, { maxBytes, blobKey }));
      } catch (err) {
        await expedite();
        throw err;
      }
      if (beforeCommit) {
        let abortReason;
        try {
          abortReason = await beforeCommit();
        } catch (err) {
          await expedite();
          throw err;
        }
        if (abortReason != null) {
          await expedite();
          return { status: "aborted", reason: abortReason };
        }
      }
      const matchAny = precondition.kind === "any";
      const matchKeys = precondition.kind === "tags" ? [...precondition.blobKeys] : [];
      let rows;
      try {
        rows = await dbTenant.q(
          `WITH intent AS (
           SELECT blob_key
             FROM file_edit_blobs
            WHERE tenant_id = $1 AND blob_key = $3 AND claim_token IS NULL
              FOR UPDATE
         ), edited AS (
           UPDATE file_artifacts
              SET blob_key = $3, sha256 = $4, size_bytes = $5, updated_at = ${PG_NOW_MS}
            WHERE tenant_id = $1
              AND id = $2
              AND enabled = TRUE
              AND owner_scope_id = $6
              AND blob_key IS NOT NULL
              AND ($7::boolean OR blob_key = ANY($8::text[]))
              AND EXISTS (SELECT 1 FROM intent)
           RETURNING *
         ), audited AS (
           INSERT INTO audit_log(tenant_id, at, principal_id, action, resource, scope_label, impersonated_by)
           SELECT tenant_id, updated_at, $9, 'file.edit', path,
                  CASE WHEN starts_with(owner_scope_id, 'persona:') THEN owner_scope_id
                       ELSE COALESCE(created_in_scope, owner_scope_id) END,
                  $10
             FROM edited
         ), cleared AS (
           DELETE FROM file_edit_blobs
            WHERE tenant_id = $1 AND blob_key = $3
              AND EXISTS (SELECT 1 FROM edited)
         ), requeued AS (
           INSERT INTO file_edit_blobs (tenant_id, blob_key, reclaim_after, claim_token)
           SELECT $1, $3, ${PG_NOW_MS}, NULL
            WHERE NOT EXISTS (SELECT 1 FROM edited)
           ON CONFLICT (tenant_id, blob_key) DO UPDATE
             SET reclaim_after = LEAST(file_edit_blobs.reclaim_after, EXCLUDED.reclaim_after),
                 claim_token = NULL
         )
         SELECT EXISTS (SELECT 1 FROM intent) AS had_intent, e.*
           FROM (SELECT 1) one
           LEFT JOIN edited e ON TRUE`,
          [
            tenant.id,
            held.id,
            blobKey,
            sha256,
            sizeBytes,
            held.ownerScopeId,
            matchAny,
            matchKeys,
            editedBy,
            impersonatedBy ?? null,
          ],
        );
      } catch (err) {
        await expediteStagedOnly();
        throw err;
      }
      const row = rows[0];
      if (row?.id != null) return { status: "ok", artifact: rowToArtifact(row) };
      return row?.had_intent ? { status: "stale" } : { status: "expired" };
    },

    async reclaimBlobs() {
      const claimed = await claimRows({ q }, "claim_reclaimable_file_edit_blobs");
      if (claimed.length === 0) return 0;
      let reclaimed = 0;
      let failed = 0;
      let firstError: unknown;
      const entries: Array<{ tenantId: string; blobKey: string; claimToken: string }> = [];
      const claimedKeys = new Set<string>();
      for (const { tenantId, id } of claimed) {
        const sep = id.indexOf(" ");
        if (sep <= 0) continue;
        const blobKey = id.slice(0, sep);
        entries.push({ tenantId, blobKey, claimToken: id.slice(sep + 1) });
        claimedKeys.add(blobKey);
      }
      if (entries.length === 0) return 0;
      let abortedOk = true;
      if (byteStore.abortAbandonedEdits) {
        try {
          await byteStore.abortAbandonedEdits(claimedKeys, EDIT_STAGE_LEASE_MS);
        } catch (err) {
          firstError ??= err;
          failed += entries.length;
          abortedOk = false;
        }
      }
      if (abortedOk) {
        const deletedByTenant = new Map<string, { keys: string[]; tokens: string[] }>();
        await forEachConcurrent(entries, RECLAIM_DELETE_CONCURRENCY, async ({ tenantId, blobKey, claimToken }) => {
          try {
            await byteStore.delete(blobKey);
            let bucket = deletedByTenant.get(tenantId);
            if (!bucket) {
              bucket = { keys: [], tokens: [] };
              deletedByTenant.set(tenantId, bucket);
            }
            bucket.keys.push(blobKey);
            bucket.tokens.push(claimToken);
          } catch (err) {
            firstError ??= err;
            failed++;
          }
        });
        for (const [tenantId, { keys, tokens }] of deletedByTenant) {
          try {
            const deleted = await inTenant(tenantId, async (tenant) => {
              const res = await forTenant(tenant).query(
                `DELETE FROM file_edit_blobs
                  WHERE tenant_id = $1
                    AND (blob_key, claim_token) IN (SELECT * FROM unnest($2::text[], $3::uuid[]))`,
                [tenant.id, keys, tokens],
              );
              return res.rowCount ?? 0;
            });
            reclaimed += deleted;
          } catch (err) {
            firstError ??= err;
            failed += keys.length;
          }
        }
      }
      if (failed > 0) reportFailure("files: reclaim edit blob", firstError, `${failed} failed`);
      return reclaimed;
    },

    async delete(id) {
      await withPgTransaction(await pool(), async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`file-artifact:${id}`]);
        await client.query(
          "INSERT INTO file_artifact_deletions(id,deleted_at) VALUES($1,$2) ON CONFLICT (tenant_id, id) DO NOTHING",
          [id, Date.now()],
        );
        await client.query("DELETE FROM file_artifacts WHERE id=$1", [id]);
      });
    },
  };
}
