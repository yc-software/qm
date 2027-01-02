type Query = (sql: string, args: unknown[]) => Promise<Record<string, unknown>[]>;

export type TelemetryListOptions<K extends string> = {
  scope?: string;
  kinds?: K[];
  before?: number;
  beforeId?: number;
  limit?: number;
};

export function telemetryTable<T, K extends string>(
  q: Query,
  orgId: string,
  spec: {
    table: string;
    scope: string;
    kind: string;
    summary: string;
    empty: Record<K, number>;
    row: (r: Record<string, unknown>) => T;
  },
) {
  const isKind = (v: unknown): v is K => typeof v === "string" && Object.hasOwn(spec.empty, v);
  const scoped = (scope: string | undefined, args: unknown[], where: string[]) => {
    if (!scope) return;
    args.push(scope);
    where.push(`${spec.scope} = $${args.length}`);
  };
  return {
    async list(opts: TelemetryListOptions<K> = {}): Promise<T[]> {
      const limit = Math.max(1, Math.min(1000, opts.limit ?? 100));
      const where = ["org_id = $1"];
      const args: unknown[] = [orgId];
      scoped(opts.scope, args, where);
      if (opts.kinds?.length) {
        const ph = opts.kinds.map((k) => {
          args.push(k);
          return `$${args.length}`;
        });
        where.push(`${spec.kind} IN (${ph.join(",")})`);
      }
      if (opts.before != null) {
        args.push(opts.before);
        const c = `$${args.length}`;
        if (opts.beforeId != null) {
          args.push(opts.beforeId);
          where.push(`(created_at < ${c} OR (created_at = ${c} AND id < $${args.length}))`);
        } else {
          where.push(`created_at < ${c}`);
        }
      }
      args.push(limit);
      const rows = await q(
        `SELECT ${spec.summary} FROM ${spec.table} WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${args.length}`,
        args,
      );
      return rows.map(spec.row);
    },
    async get(id: number): Promise<T | null> {
      const rows = await q(`SELECT * FROM ${spec.table} WHERE org_id = $1 AND id = $2`, [orgId, id]);
      return rows[0] ? spec.row(rows[0]) : null;
    },
    async counts(scope?: string): Promise<Record<K, number>> {
      const where = ["org_id = $1"];
      const args: unknown[] = [orgId];
      scoped(scope, args, where);
      const rows = await q(
        `SELECT ${spec.kind} AS kind, COUNT(*)::int AS n FROM ${spec.table} WHERE ${where.join(" AND ")} GROUP BY ${spec.kind}`,
        args,
      );
      const out = { ...spec.empty };
      for (const r of rows) if (isKind(r.kind)) out[r.kind] = Number(r.n);
      return out;
    },
  };
}
