import { personIds } from "../directory/person.ts";
import { deriveKey } from "../../plugins/portal/src/session.ts";
import { open, seal } from "../../plugins/chassis/src/sealed.ts";
import { PERSONAL_TOKEN_PREFIX, personalTokenOf } from "../../plugins/chassis/src/personal-token.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { isTenantId, type Tenant } from "../tenants/context.ts";
import type { PortalIdentity } from "./portal-identity.ts";

const KIND = "personal-token";
const keyOf = (secret: string) => deriveKey(secret, "personal-token.v1");

export function openPersonalToken(authorization: string | undefined, secret: string) {
  const claims = open(personalTokenOf(authorization), keyOf(secret));
  return claims?.k === KIND && isTenantId(claims.tenant) && typeof claims.id === "string"
    ? { tenant: claims.tenant, id: claims.id }
    : null;
}

export type PersonalTokenStore = ReturnType<typeof createPersonalTokenStore>;

export function createPersonalTokenStore(pool: PgPool) {
  return {
    async create(tenant: Tenant, user: string, name: string, expiresAt: Date, secret: string) {
      const [row] = await pool
        .forTenant(tenant)
        .q("INSERT INTO personal_access_tokens (principal_id, name, expires_at) VALUES ($1, $2, $3) RETURNING id", [
          user,
          name,
          expiresAt,
        ]);
      const id = String(row!.id);
      return { id, token: PERSONAL_TOKEN_PREFIX + seal({ k: KIND, tenant: tenant.id, id }, keyOf(secret)) };
    },
    list(tenant: Tenant, user: string) {
      return pool
        .forTenant(tenant)
        .q(
          'SELECT id, name, expires_at AS "expiresAt" FROM personal_access_tokens WHERE principal_id = ANY($1) ORDER BY name, id',
          [personIds(user)],
        );
    },
    async revoke(tenant: Tenant, user: string, id: string) {
      const { rowCount } = await pool
        .forTenant(tenant)
        .query("DELETE FROM personal_access_tokens WHERE principal_id = ANY($1) AND id::text = $2", [
          personIds(user),
          id,
        ]);
      return rowCount !== 0;
    },
    async identity(tenant: Tenant, id: string): Promise<PortalIdentity | null> {
      const [row] = await pool
        .forTenant(tenant)
        .q("SELECT principal_id, expires_at FROM personal_access_tokens WHERE id = $1 AND expires_at > now()", [id]);
      if (!row) return null;
      const p = String(row.principal_id);
      return { p, authenticatedAs: p, token: true, exp: new Date(row.expires_at as string | Date).getTime() };
    },
  };
}
