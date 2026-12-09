import type { IncomingMessage } from "node:http";
import { deriveKey, open, seal } from "../../plugins/portal/src/session.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { isTenantId, type Tenant } from "../tenants/context.ts";

const prefix = "Bearer qm_pat_";

export function hasPersonalToken(req: IncomingMessage): boolean {
  return req.headers.authorization?.startsWith(prefix) === true;
}

export function personalTokenClaims(req: IncomingMessage, secret: string) {
  if (!hasPersonalToken(req)) return null;
  const claims = open(req.headers.authorization!.slice(prefix.length), deriveKey(secret, "personal-token.v1"));
  return claims && typeof claims.tenant === "string" && isTenantId(claims.tenant) && typeof claims.id === "string"
    ? { tenant: claims.tenant, id: claims.id }
    : null;
}

export function personalTokenStore(pool: PgPool) {
  return {
    async create(t: Tenant, user: string, name: string, expiresAt: Date, secret: string) {
      const [row] = await pool
        .forTenant(t)
        .q(
          "INSERT INTO personal_access_tokens (tenant_id, principal_id, name, expires_at) VALUES ($1,$2,$3,$4) RETURNING id",
          [t.id, user, name, expiresAt],
        );
      const id = String(row!.id);
      return { id, token: `qm_pat_${seal({ tenant: t.id, id }, deriveKey(secret, "personal-token.v1"))}` };
    },
    async list(t: Tenant, user: string) {
      return pool
        .forTenant(t)
        .q(
          'SELECT id, name, expires_at AS "expiresAt" FROM personal_access_tokens WHERE tenant_id=$1 AND principal_id=$2 ORDER BY name, id',
          [t.id, user],
        );
    },
    async revoke(t: Tenant, user: string, id: string) {
      return (
        (
          await pool
            .forTenant(t)
            .query("DELETE FROM personal_access_tokens WHERE tenant_id=$1 AND principal_id=$2 AND id::text=$3", [
              t.id,
              user,
              id,
            ])
        ).rowCount !== 0
      );
    },
    async identity(t: Tenant, id: string) {
      const [row] = await pool
        .forTenant(t)
        .q(
          "SELECT principal_id, expires_at FROM personal_access_tokens WHERE tenant_id=$1 AND id=$2 AND expires_at > now()",
          [t.id, id],
        );
      return row
        ? {
            p: String(row.principal_id),
            authenticatedAs: String(row.principal_id),
            exp: new Date(String(row.expires_at)).getTime(),
          }
        : null;
    },
  };
}
