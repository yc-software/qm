import type { DurableMap } from "../persistence/durable-map.ts";
import type { ClaimedRow } from "../tenants/claim.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";

export const PEER_TASK_BANNER =
  "Task handed to you by another conversation (see from/fromSessionId below). Decide whether to do it now, after your current task, or not at all. When this turn ends, its outcome and your final reply go back to the sender automatically, so don't send it a separate completion note; if you defer or decline, say so in that reply:";
export interface SessionMessage {
  id: string;
  recipientId: string;
  senderId: string;
  actor: OrchestratorInput["actor"];
  botActor?: boolean;
  text: string;
  createdAt: number;
  consumed?: boolean;
  wake?: true;
  senderRunId?: string;
  resultOf?: string;
  delegatingRunId?: string;
  peerDepth?: number;
  peerReturn?: true;
  consumedByRun?: string;
  reportDue?: true;
  reportAfter?: number;
}

export function createSessionMailbox(backing: DurableMap<SessionMessage>) {
  return {
    async send(message: SessionMessage): Promise<void> {
      await backing.putIfAbsent(message.id, message);
    },
    async pending(...recipientIds: string[]): Promise<SessionMessage[]> {
      const rows = await backing.select({ where: { field: "recipientId", anyOfFold: recipientIds } });
      return rows.filter((row) => !row.consumed).sort((a, b) => a.createdAt - b.createdAt);
    },
    async unread(recipientId: string, id: string): Promise<boolean> {
      const row = await backing.get(id);
      return row?.recipientId === recipientId && !row.consumed;
    },
    async wakesFor(...recipientIds: string[]): Promise<SessionMessage[]> {
      const recipients = new Set(recipientIds);
      const rows = await backing.select({ where: { field: "wake", anyOfFold: ["true"] } });
      return rows
        .filter((row) => recipients.has(row.recipientId) && !row.consumed)
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async claimWakeTenants(): Promise<ClaimedRow[]> {
      return backing.claimTenantsWhere("wake", "true");
    },
    async awaitingWake(afterId?: string): Promise<SessionMessage[]> {
      return backing.select({ where: { field: "wake", anyOfFold: ["true"] }, limit: 100, afterId });
    },
    async settle(recipientId: string, id: string): Promise<void> {
      const row = await backing.get(id);
      if (row?.recipientId === recipientId) await backing.merge(id, { wake: undefined });
    },
    async acknowledge(recipientId: string, ids: string[], runId?: string): Promise<void> {
      for (const id of ids) {
        const row = await backing.get(id);
        if (row?.recipientId !== recipientId) continue;
        const handedTask = runId && row.peerDepth !== undefined && !row.peerReturn;
        await backing.merge(id, {
          consumed: true,
          wake: undefined,
          ...(handedTask ? { consumedByRun: runId, reportDue: true as const } : {}),
        });
      }
    },
    async reportsDue(afterId?: string): Promise<SessionMessage[]> {
      return backing.select({ where: { field: "reportDue", anyOfFold: ["true"] }, limit: 100, afterId });
    },
    async reportsDueFrom(runId: string): Promise<SessionMessage[]> {
      const rows = await backing.select({ where: { field: "reportDue", anyOfFold: ["true"] } });
      return rows.filter((row) => row.consumedByRun === runId).sort((a, b) => a.createdAt - b.createdAt);
    },
    async deferReport(ids: string[], delayMs: number): Promise<void> {
      for (const id of ids) await backing.merge(id, { reportAfter: Date.now() + delayMs });
    },
    async claimReportTenants(): Promise<ClaimedRow[]> {
      return backing.claimTenantsWhere("reportDue", "true");
    },
    async reported(ids: string[]): Promise<void> {
      for (const id of ids) await backing.merge(id, { reportDue: undefined, reportAfter: undefined });
    },
  };
}

export type SessionMailbox = ReturnType<typeof createSessionMailbox>;
