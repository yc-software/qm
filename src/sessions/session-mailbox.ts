import type { DurableMap } from "../persistence/durable-map.ts";
import type { ClaimedRow } from "../tenants/claim.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import type { ScopeId } from "../types.ts";

export const PEER_TASK_BANNER =
  "Task handed to you by another conversation (see from/fromSessionId below). Decide whether to do it now, after your current task, or not at all; if you defer or decline it, tell the sender with sessions send_message and wake:false:";
export const CROSS_OWNER_BOT_ASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface BotAskMeta {
  askId: string;
  callerSessionId: string;
  callerScopeId: ScopeId;
  callerLabel: string;
  callerActorId: string;
  callerActorName?: string;
  callerAudienceIds: string[];
  callerSharedChat?: boolean;
  callerPublicRoom?: boolean;
  targetPersonaId: string;
  targetPersonaName: string;
  crossOwner: boolean;
  question: string;
  answeredAt?: number;
  reopenCount?: number;
  lastFailedReplyId?: string;
}

export interface BotReplyMeta {
  askId: string;
  fromPersonaId: string;
  fromPersonaName: string;
  approvedBy?: string;
  approvedAudienceIds?: string[];
  approvedPublicRoom?: boolean;
}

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
  verifyAttempts?: number;
  botAsk?: BotAskMeta;
  botReply?: BotReplyMeta;
}

export function isExpiredBotAsk(row: Pick<SessionMessage, "createdAt" | "botAsk">, now = Date.now()): boolean {
  return Boolean(row.botAsk?.crossOwner && !row.botAsk.answeredAt && now - row.createdAt >= CROSS_OWNER_BOT_ASK_TTL_MS);
}

export function createSessionMailbox(backing: DurableMap<SessionMessage>) {
  return {
    async send(message: SessionMessage): Promise<void> {
      await backing.putIfAbsent(message.id, message);
    },
    async get(id: string): Promise<SessionMessage | null> {
      return backing.get(id);
    },
    async markBotAskAnswered(recipientId: string, id: string): Promise<boolean> {
      const row = await backing.get(id);
      if (!row || row.recipientId !== recipientId || !row.botAsk || row.botAsk.answeredAt) return false;
      await backing.merge(id, {
        consumed: true,
        wake: undefined,
        botAsk: { ...row.botAsk, answeredAt: Date.now() },
      });
      return true;
    },
    async reject(recipientId: string, id: string): Promise<void> {
      const row = await backing.get(id);
      if (row?.recipientId !== recipientId) return;
      await backing.merge(id, {
        consumed: true,
        wake: undefined,
        ...(row.botAsk && !row.botAsk.answeredAt ? { botAsk: { ...row.botAsk, answeredAt: Date.now() } } : {}),
      });
    },
    async recordVerifyAttempt(recipientId: string, id: string): Promise<number> {
      const updated = await backing.update(id, (row) =>
        row.recipientId === recipientId ? { ...row, verifyAttempts: (row.verifyAttempts ?? 0) + 1 } : row,
      );
      return updated?.verifyAttempts ?? 0;
    },
    async reopenBotAsk(recipientId: string, id: string, failedReplyId: string): Promise<SessionMessage | null> {
      const now = Date.now();
      let reopened: SessionMessage | null = null;
      await backing.update(id, (row) => {
        if (row.recipientId !== recipientId || !row.botAsk) return row;
        if (row.botAsk.lastFailedReplyId === failedReplyId) return row;
        if (row.botAsk.crossOwner && now - row.createdAt >= CROSS_OWNER_BOT_ASK_TTL_MS) return row;
        const { answeredAt: _a, ...openAsk } = row.botAsk;
        const { consumed: _c, wake: _w, ...rest } = row;
        reopened = {
          ...rest,
          botAsk: {
            ...openAsk,
            reopenCount: (openAsk.reopenCount ?? 0) + 1,
            lastFailedReplyId: failedReplyId,
          },
        };
        return reopened;
      });
      return reopened;
    },
    async pending(...recipientIds: string[]): Promise<SessionMessage[]> {
      const now = Date.now();
      const rows = await backing.select({ where: { field: "recipientId", anyOfFold: recipientIds } });
      return rows
        .filter((row) => !row.consumed && !isExpiredBotAsk(row, now))
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async unansweredBotAsks(recipientId: string): Promise<Array<Omit<SessionMessage, "text">>> {
      const now = Date.now();
      const rows = await backing.select({
        where: { field: "recipientId", anyOfFold: [recipientId] },
        omit: ["text"],
      });
      return rows
        .filter(
          (row) =>
            row.recipientId === recipientId && row.botAsk && !row.botAsk.answeredAt && !isExpiredBotAsk(row, now),
        )
        .sort((a, b) => a.createdAt - b.createdAt);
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
    async acknowledge(recipientId: string, ids: string[]): Promise<void> {
      for (const id of ids) {
        const row = await backing.get(id);
        if (row?.recipientId === recipientId) await backing.merge(id, { consumed: true, wake: undefined });
      }
    },
  };
}

export type SessionMailbox = ReturnType<typeof createSessionMailbox>;
