import { escapeIdentifier } from "pg";
import type { PgPool } from "../persistence/pg-pool.ts";
import { loadTenant } from "./cache.ts";
import { type Tenant, withTenant } from "./context.ts";

export interface ClaimedRow {
  tenantId: string;
  id: string;
}

export async function claimRows(pg: Pick<PgPool, "q">, name: string, params: unknown[] = []): Promise<ClaimedRow[]> {
  const args = params.map((_, i) => `$${i + 1}`).join(", ");
  const rows = await pg.q(`SELECT tenant_id::text AS tenant_id, id FROM ${escapeIdentifier(name)}(${args})`, params);
  return rows.map((row) => ({ tenantId: String(row.tenant_id), id: String(row.id) }));
}

export async function claimThenBind<T>(
  claim: () => Promise<readonly ClaimedRow[]>,
  work: (id: string, tenant: Tenant) => Promise<T>,
): Promise<T[]> {
  const done: T[] = [];
  for (const { tenantId, id } of await claim())
    done.push(await inClaimedTenant(tenantId, (tenant) => work(id, tenant)));
  return done;
}

export async function claimThenLoad<T extends { id: string }>(
  claim: () => Promise<readonly ClaimedRow[]>,
  load: (ids: string[], tenant: Tenant) => Promise<T[]>,
): Promise<Array<T & { tenantId: string }>> {
  const claimed = await claim();
  const byKey = new Map<string, T & { tenantId: string }>();
  for (const tenantId of new Set(claimed.map((row) => row.tenantId))) {
    const ids = claimed.filter((row) => row.tenantId === tenantId).map(({ id }) => id);
    const rows = await inClaimedTenant(tenantId, (tenant) => load(ids, tenant));
    for (const row of rows) byKey.set(`${tenantId} ${row.id}`, { ...row, tenantId });
  }
  return claimed.flatMap(({ tenantId, id }) => byKey.get(`${tenantId} ${id}`) ?? []);
}

function inClaimedTenant<T>(id: string, fn: (tenant: Tenant) => Promise<T>): Promise<T> {
  return inTenant(id, fn).catch((e: unknown) => {
    throw new Error(`tenant ${id}`, { cause: e });
  });
}

export function inTenant<T>(id: string, fn: (tenant: Tenant) => Promise<T>): Promise<T> {
  return withTenant(id, async (tenant) => {
    await loadTenant();
    return fn(tenant);
  });
}
