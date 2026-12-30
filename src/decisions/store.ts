import type { PoolClient } from "pg";
import { createPgPool } from "../persistence/pg-pool.ts";
import { checkRuleSet, type DecisionHook, type DecisionProvider, type DecisionRule } from "./decisions.ts";
import type { Tenant } from "../tenants/context.ts";

interface DecisionWriter {
  actorId: string;
}

export interface DecisionStore {
  providers(tenant: Tenant, ids?: readonly string[]): Promise<DecisionProvider[]>;
  rules(tenant: Tenant, hook?: DecisionHook): Promise<DecisionRule[]>;
  saveProvider(tenant: Tenant, provider: DecisionProvider, by: DecisionWriter): Promise<void>;
  removeProvider(tenant: Tenant, id: string): Promise<void>;
  saveRule(tenant: Tenant, rule: DecisionRule, by: DecisionWriter): Promise<void>;
  removeRule(tenant: Tenant, id: string): Promise<void>;
}

const toRule = (r: Record<string, unknown>): DecisionRule => ({
  id: r.rule_id as string,
  hook: r.hook as DecisionHook,
  question: r.question as string,
  options: r.options as DecisionRule["options"],
  model: { provider: r.provider_id as string, model: r.model as string },
  mode: r.mode as DecisionRule["mode"],
  onError: r.on_error as string,
});

const RULES = "SELECT * FROM decision_rules WHERE tenant_id = $1";

export function createPostgresDecisionStore(connectionString: string): DecisionStore {
  const pg = createPgPool(connectionString);
  const write = (tenant: Tenant, fn: (db: PoolClient) => Promise<unknown>) =>
    pg.forTenant(tenant).transaction(async (db) => {
      await db.query("LOCK TABLE decision_rules IN SHARE ROW EXCLUSIVE MODE");
      await fn(db);
    });
  return {
    async providers(tenant, ids) {
      const rows = await pg
        .forTenant(tenant)
        .q("SELECT * FROM decision_providers WHERE tenant_id = $1 ORDER BY provider_id", [tenant.id]);
      const all = rows.map((r) => ({
        id: r.provider_id as string,
        protocol: r.protocol as DecisionProvider["protocol"],
        ...(r.base_url ? { baseUrl: r.base_url as string, credential: r.credential as string } : {}),
      }));
      return ids ? all.filter((p) => ids.includes(p.id)) : all;
    },
    async rules(tenant, hook) {
      const db = pg.forTenant(tenant);
      if (!hook) return (await db.q(`${RULES} ORDER BY rule_id`, [tenant.id])).map(toRule);
      return (await db.q(`${RULES} AND hook = $2 AND mode <> 'off' ORDER BY rule_id`, [tenant.id, hook])).map(toRule);
    },
    saveProvider: (tenant, p, by) =>
      write(tenant, async (db) => {
        await db.query(
          `INSERT INTO decision_providers (tenant_id, provider_id, protocol, base_url, credential, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (tenant_id, provider_id) DO UPDATE SET protocol = $3, base_url = $4, credential = $5, updated_by = $6, updated_at = $7`,
          [tenant.id, p.id, p.protocol, p.baseUrl ?? null, p.credential ?? null, by.actorId, Date.now()],
        );
      }),
    async removeProvider(tenant, id) {
      try {
        await write(tenant, (db) =>
          db.query("DELETE FROM decision_providers WHERE tenant_id = $1 AND provider_id = $2", [tenant.id, id]),
        );
      } catch (error) {
        if ((error as { code?: string }).code === "23503")
          throw new Error(`decision provider ${id} is still used by a rule`, { cause: error });
        throw error;
      }
    },
    saveRule: (tenant, rule, by) =>
      write(tenant, async (db) => {
        const others = await db.query(`${RULES} AND rule_id <> $2 AND mode <> 'off' ORDER BY rule_id`, [
          tenant.id,
          rule.id,
        ]);
        const error = checkRuleSet([...others.rows.map(toRule), rule]);
        if (error) throw new Error(error);
        await db.query(
          `INSERT INTO decision_rules
             (tenant_id, rule_id, hook, question, options, provider_id, model, mode, on_error, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (tenant_id, rule_id) DO UPDATE SET hook = $3, question = $4, options = $5, provider_id = $6, model = $7,
             mode = $8, on_error = $9, updated_by = $10, updated_at = $11`,
          [
            tenant.id,
            rule.id,
            rule.hook,
            rule.question,
            JSON.stringify(rule.options),
            rule.model.provider,
            rule.model.model,
            rule.mode,
            rule.onError,
            by.actorId,
            Date.now(),
          ],
        );
      }),
    removeRule: (tenant, id) =>
      write(tenant, (db) =>
        db.query("DELETE FROM decision_rules WHERE tenant_id = $1 AND rule_id = $2", [tenant.id, id]),
      ),
  };
}
