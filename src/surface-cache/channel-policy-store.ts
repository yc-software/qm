import { orgId as configOrgId } from "../config.ts";
import { createPgPool } from "../persistence/pg-pool.ts";

import type { CachedMessage } from "./types.ts";

export type TriggerBot = { name?: string };

const BOT_ID = /^\S+$/;

export function parseTriggerBots(input: unknown): { bots: Record<string, TriggerBot> } | { error: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return { error: "bots must be an object keyed by bot ID" };
  const bots: Record<string, TriggerBot> = Object.create(null);
  for (const [key, v] of Object.entries(input as Record<string, unknown>)) {
    const id = key.trim();
    if (!BOT_ID.test(id))
      return {
        error: `bot "${id}": keys are bot IDs (like B0123456789), not names; guidance read lists bots seen here`,
      };
    const name = (v as { name?: unknown } | null)?.name;
    if (name !== undefined && typeof name !== "string") return { error: `bot "${id}": name must be a string` };
    bots[id] = name?.trim() ? { name: name.trim() } : {};
  }
  return { bots: { ...bots } };
}

export function isTriggerBot(
  bots: Record<string, TriggerBot> | undefined,
  m: Pick<CachedMessage, "bot" | "botId" | "authorId">,
): boolean {
  if (!m.bot || !bots) return false;
  return Boolean((m.botId && Object.hasOwn(bots, m.botId)) || (m.authorId && Object.hasOwn(bots, m.authorId)));
}

export function otherBots(
  seen: ReadonlyArray<{ id: string; name?: string }>,
  triggers: Record<string, TriggerBot> | undefined,
): Array<{ id: string; name?: string }> {
  return seen.filter((b) => !Object.hasOwn(triggers ?? {}, b.id));
}

export interface ChannelPolicy {
  container: string;
  orders: string;
  bots: Record<string, TriggerBot>;
  ambientEnabled?: boolean;
  setBy?: string;
  updatedAt: number;
}

export function policyView(p: ChannelPolicy | null | undefined, seen: ReadonlyArray<{ id: string; name?: string }>) {
  return {
    orders: p?.orders ?? "",
    bots: p?.bots ?? {},
    otherBots: otherBots(seen, p?.bots),
    ambientEnabled: p?.ambientEnabled ?? null,
    updatedAt: p?.updatedAt ?? 0,
  };
}

interface ChannelPolicyRevision {
  container: string;
  orders: string;
  bots?: Record<string, TriggerBot>;
  ambientEnabled?: boolean;
  setBy?: string;
  sessionId?: string;
  createdAt: number;
}

export interface ChannelPolicyStore {
  get(container: string): Promise<ChannelPolicy | null>;
  set(
    container: string,
    orders: string | undefined,
    opts?: {
      setBy?: string;
      bots?: Record<string, TriggerBot>;
      sessionId?: string;
      ambientEnabled?: boolean | null;
      expectedOrders?: string;
    },
  ): Promise<ChannelPolicy>;
  history(container: string, limit?: number): Promise<ChannelPolicyRevision[]>;
  list(): Promise<ChannelPolicy[]>;
  close(): Promise<void>;
}

const HISTORY_DEFAULT_LIMIT = 50;

export function createPostgresChannelPolicyStore(connectionString: string): ChannelPolicyStore {
  const orgId = configOrgId();
  const { q, close } = createPgPool(connectionString);
  const row = (r: Record<string, unknown>): ChannelPolicy => ({
    container: r.container as string,
    orders: (r.orders as string) ?? "",
    bots: (r.bots as Record<string, TriggerBot>) ?? {},
    ...(r.ambient_enabled != null ? { ambientEnabled: r.ambient_enabled as boolean } : {}),
    ...(r.set_by != null ? { setBy: r.set_by as string } : {}),
    updatedAt: Number(r.updated_at),
  });
  const revision = (r: Record<string, unknown>): ChannelPolicyRevision => ({
    container: r.container as string,
    orders: (r.orders as string) ?? "",
    ...(r.bots != null ? { bots: r.bots as Record<string, TriggerBot> } : {}),
    ...(r.ambient_enabled != null ? { ambientEnabled: r.ambient_enabled as boolean } : {}),
    ...(r.set_by != null ? { setBy: r.set_by as string } : {}),
    ...(r.session_id != null ? { sessionId: r.session_id as string } : {}),
    createdAt: Number(r.created_at),
  });
  return {
    async get(container) {
      const rows = await q("SELECT * FROM channel_policy WHERE org_id = $1 AND container = $2", [orgId, container]);
      return rows[0] ? row(rows[0]) : null;
    },
    async set(container, orders, opts) {
      const now = Date.now();
      const rows = await q(
        `WITH up AS (
          ${
            opts?.expectedOrders !== undefined
              ? `UPDATE channel_policy SET orders = COALESCE($3, channel_policy.orders),
                 bots = COALESCE($4::jsonb, channel_policy.bots),
                 ambient_enabled = CASE WHEN $9 THEN $8::boolean ELSE channel_policy.ambient_enabled END,
                 set_by = $5, updated_at = $6
               WHERE org_id = $1 AND container = $2 AND orders = $10
               RETURNING *`
              : `
           INSERT INTO channel_policy(org_id, container, orders, bots, ambient_enabled, set_by, updated_at)
           VALUES ($1,$2,COALESCE($3,''),COALESCE($4::jsonb,'{}'::jsonb),CASE WHEN $9 THEN $8::boolean END,$5,$6)
           ON CONFLICT (tenant_id, org_id, container) DO UPDATE SET orders = COALESCE($3, channel_policy.orders),
             bots = COALESCE($4::jsonb, channel_policy.bots),
             ambient_enabled = CASE WHEN $9 THEN $8::boolean ELSE channel_policy.ambient_enabled END,
             set_by = EXCLUDED.set_by, updated_at = EXCLUDED.updated_at
           RETURNING *`
          }
         ), hist AS (
           INSERT INTO channel_policy_history(org_id, container, orders, bots, ambient_enabled, set_by, session_id, created_at)
           SELECT $1, $2, up.orders, up.bots, up.ambient_enabled, $5, $7, $6 FROM up
         )
         SELECT * FROM up`,
        [
          orgId,
          container,
          orders ?? null,
          opts?.bots ? JSON.stringify(opts.bots) : null,
          opts?.setBy ?? null,
          now,
          opts?.sessionId ?? null,
          opts?.ambientEnabled ?? null,
          opts?.ambientEnabled !== undefined,
          ...(opts?.expectedOrders !== undefined ? [opts.expectedOrders] : []),
        ],
      );
      if (!rows.length) throw new Error("Channel guidance changed; read it and retry the edit.");
      return row(rows[0]!);
    },
    async history(container, limit = HISTORY_DEFAULT_LIMIT) {
      const rows = await q(
        "SELECT * FROM channel_policy_history WHERE org_id = $1 AND container = $2 ORDER BY id DESC LIMIT $3",
        [orgId, container, limit],
      );
      return rows.map(revision);
    },
    async list() {
      const rows = await q("SELECT * FROM channel_policy WHERE org_id = $1 ORDER BY updated_at DESC", [orgId]);
      return rows.map(row);
    },
    close,
  };
}
