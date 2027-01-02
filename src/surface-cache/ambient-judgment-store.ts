import { orgId as configOrgId } from "../config.ts";
import { createPgPool } from "../persistence/pg-pool.ts";
import { telemetryTable } from "./telemetry-table.ts";

type AmbientDecisionKind = "act" | "ignore" | "fastlane";

type AmbientJudgment = {
  id?: number;
  orgId?: string;
  surface: string;
  container: string;
  decision: AmbientDecisionKind;
  reason?: string;
  askedBy?: string;
  startError?: string;
  prompt?: string;
  model?: string;
  latencyMs?: number;
  tsFrom?: string;
  tsTo?: string;
  createdAt: number;
};

type AmbientJudgmentCounts = Record<AmbientDecisionKind, number>;

type AmbientJudgmentSummary = Omit<AmbientJudgment, "prompt">;

export interface AmbientJudgmentStore {
  record(j: AmbientJudgment): Promise<void>;
  list(opts?: {
    container?: string;
    decision?: AmbientDecisionKind[];
    before?: number;
    beforeId?: number;
    limit?: number;
  }): Promise<AmbientJudgmentSummary[]>;
  get(id: number): Promise<AmbientJudgment | null>;
  counts(opts?: { container?: string }): Promise<AmbientJudgmentCounts>;
  close(): Promise<void>;
}

export function createPostgresAmbientJudgmentStore(connectionString: string): AmbientJudgmentStore {
  const orgId = configOrgId();
  const db = createPgPool(connectionString);
  const { q, close } = db;
  const row = (r: Record<string, unknown>): AmbientJudgment => ({
    id: Number(r.id),
    orgId: r.org_id as string,
    surface: r.surface as string,
    container: r.container as string,
    decision: r.decision as AmbientDecisionKind,
    ...(r.reason != null ? { reason: r.reason as string } : {}),
    ...(r.asked_by != null ? { askedBy: r.asked_by as string } : {}),
    ...(r.start_error != null ? { startError: r.start_error as string } : {}),
    ...(r.prompt != null ? { prompt: r.prompt as string } : {}),
    ...(r.model != null ? { model: r.model as string } : {}),
    ...(r.latency_ms != null ? { latencyMs: Number(r.latency_ms) } : {}),
    ...(r.ts_from != null ? { tsFrom: r.ts_from as string } : {}),
    ...(r.ts_to != null ? { tsTo: r.ts_to as string } : {}),
    createdAt: Number(r.created_at),
  });
  const table = telemetryTable(db, orgId, {
    table: "ambient_judgments",
    scope: "container",
    kind: "decision",
    summary:
      "id, org_id, surface, container, decision, reason, asked_by, start_error, model, latency_ms, ts_from, ts_to, created_at",
    empty: { act: 0, ignore: 0, fastlane: 0 },
    row,
  });
  return {
    async record(j) {
      await q(
        `INSERT INTO ambient_judgments(org_id, surface, container, decision, reason, asked_by, prompt, model, latency_ms, ts_from, ts_to, created_at, start_error)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          orgId,
          j.surface,
          j.container,
          j.decision,
          j.reason ?? null,
          j.askedBy ?? null,
          j.prompt ?? null,
          j.model ?? null,
          j.latencyMs ?? null,
          j.tsFrom ?? null,
          j.tsTo ?? null,
          j.createdAt,
          j.startError ?? null,
        ],
      );
    },
    list: (opts) => table.list({ ...opts, scope: opts?.container, kinds: opts?.decision }),
    get: table.get,
    counts: (opts) => table.counts(opts?.container),
    close,
  };
}
