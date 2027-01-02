import { orgId as configOrgId } from "../config.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import { telemetryTable } from "./telemetry-table.ts";

type AckPickOutcome = "picked" | "declined";

type AckEmojiPick = {
  id?: number;
  orgId?: string;
  surface: string;
  channel: string;
  ts: string;
  outcome: AckPickOutcome;
  picked?: string;
  icon?: string;
  message?: string;
  candidates?: string;
  model?: string;
  latencyMs?: number;
  createdAt: number;
};

type AckPickCounts = Record<AckPickOutcome, number>;

type AckEmojiPickSummary = Omit<AckEmojiPick, "candidates">;

export interface AckEmojiPickStore {
  record(p: AckEmojiPick): Promise<void>;
  list(opts?: {
    channel?: string;
    outcome?: AckPickOutcome[];
    before?: number;
    beforeId?: number;
    limit?: number;
  }): Promise<AckEmojiPickSummary[]>;
  get(id: number): Promise<AckEmojiPick | null>;
  counts(opts?: { channel?: string }): Promise<AckPickCounts>;
  close(): Promise<void>;
}

export function createPostgresAckEmojiPickStore(connectionString: string): AckEmojiPickStore {
  const orgId = configOrgId();
  const db = createPgPool(connectionString);
  const { q, close } = db;
  const row = (r: Record<string, unknown>): AckEmojiPick => ({
    id: Number(r.id),
    orgId: r.org_id as string,
    surface: r.surface as string,
    channel: r.channel as string,
    ts: r.ts as string,
    outcome: r.outcome as AckPickOutcome,
    ...(r.picked != null ? { picked: r.picked as string } : {}),
    ...(r.icon != null ? { icon: r.icon as string } : {}),
    ...(r.message != null ? { message: r.message as string } : {}),
    ...(r.candidates != null ? { candidates: r.candidates as string } : {}),
    ...(r.model != null ? { model: r.model as string } : {}),
    ...(r.latency_ms != null ? { latencyMs: Number(r.latency_ms) } : {}),
    createdAt: Number(r.created_at),
  });
  const table = telemetryTable(db, orgId, {
    table: "ack_emoji_picks",
    scope: "channel",
    kind: "outcome",
    summary: "id, org_id, surface, channel, ts, outcome, picked, icon, message, model, latency_ms, created_at",
    empty: { picked: 0, declined: 0 },
    row,
  });
  return {
    async record(p) {
      await q(
        `INSERT INTO ack_emoji_picks(org_id, surface, channel, ts, outcome, picked, icon, message, candidates, model, latency_ms, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          orgId,
          p.surface,
          p.channel,
          p.ts,
          p.outcome,
          p.picked ?? null,
          p.icon ?? null,
          p.message ?? null,
          p.candidates ?? null,
          p.model ?? null,
          p.latencyMs ?? null,
          p.createdAt,
        ],
      );
    },
    list: (opts) => table.list({ ...opts, scope: opts?.channel, kinds: opts?.outcome }),
    get: table.get,
    counts: (opts) => table.counts(opts?.channel),
    close,
  };
}
