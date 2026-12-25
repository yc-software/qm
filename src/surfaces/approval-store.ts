import { swallowAs } from "../util/errors.ts";
import { isSystemActor, type Destination, type PendingApprovalRecord, type TurnRequest } from "../types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { principalDestination } from "../reach/reach.ts";
import { approvalDeliveryKey } from "./approval-cards.ts";
import { surfaceFiredSession } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { screenApprovalText } from "../core/approval-requester.ts";

export type ApprovalCardRoute = (
  request: TurnRequest,
  sessionId: string,
) => Destination | undefined | Promise<Destination | undefined>;

export async function deleteApprovalCards(
  deliveries: Pick<DeliveryStore, "listByKeys" | "enqueueMany">,
  cards: ReadonlyArray<[string, PendingApprovalRecord]>,
): Promise<void> {
  const keys = cards.map(([id, record]) => approvalDeliveryKey(id, record));
  const posted = keys.length ? await deliveries.listByKeys(keys) : [];
  const deletes = posted.flatMap(({ destination, messageTs, idempotencyKey }) => {
    if (!messageTs) return [];
    const { commandApprovalId: _card, webHome: _home, ...where } = destination;
    return [{ destination: { ...where, delete: { messageTs } }, text: "", idempotencyKey: `${idempotencyKey}:delete` }];
  });
  if (deletes.length) await deliveries.enqueueMany(deletes);
}

export function createApprovalStore(
  backing: DurableMap<PendingApprovalRecord>,
  deliveries: Pick<DeliveryStore, "enqueue">,
  routes: Readonly<Record<string, ApprovalCardRoute>>,
  sessions: Pick<SessionStore, "get" | "updateParticipantView">,
  automationRoute?: ApprovalCardRoute,
) {
  async function routed(record: PendingApprovalRecord): Promise<Destination | undefined> {
    const req = record.request;
    if (!req || req.surface === "web") return undefined;
    const route = routes[req.surface] ?? (req.origin?.kind === "automation" ? automationRoute : undefined);
    return await route?.(req, record.sessionId);
  }
  async function withCardHome(record: PendingApprovalRecord): Promise<PendingApprovalRecord> {
    const owner = record.request?.actor.externalId;
    if (!record.request || !owner || isSystemActor(owner)) return record;
    const web = record.request.surface === "web";
    if (!web && (await routed(record))) return record;
    const fired = await surfaceFiredSession(sessions, record.sessionId, owner);
    return web && !fired ? record : { ...record, cardTo: owner };
  }
  async function cardDestination(record: PendingApprovalRecord): Promise<Destination | undefined> {
    return (
      (await routed(record)) ??
      (record.cardTo ? { ...principalDestination(record.cardTo, record.cardTo), webHome: true } : undefined)
    );
  }
  async function enqueue(id: string, record: PendingApprovalRecord, destination?: Destination): Promise<void> {
    if (!destination || (record.cardBatch && record.cardBatch.leader !== id)) return;
    await deliveries.enqueue({
      destination: { ...destination, commandApprovalId: id },
      text: `Approval needed: ${screenApprovalText(record.summary ?? record.command)}`,
      idempotencyKey: approvalDeliveryKey(id, record),
    });
  }
  async function deliver(id: string, record: PendingApprovalRecord): Promise<void> {
    if (record.cardBatch && record.cardBatch.leader !== id) return;
    await enqueue(id, record, await cardDestination(record));
  }
  async function rehome(leader: string, ids: string[]) {
    const remaining = new Map<string, PendingApprovalRecord>();
    await backing.mutateMany(
      ids
        .filter((id) => id !== leader)
        .map((id) => ({
          id,
          apply(record) {
            if (record?.cardBatch?.leader !== leader) return null;
            const { cardBatch: _batch, ...single } = record;
            remaining.set(id, single);
            return single;
          },
        })),
    );
    await Promise.all([...remaining].map(([id, record]) => deliver(id, record)));
  }
  async function putTurn(records: Map<string, PendingApprovalRecord>) {
    const routed = await Promise.all(
      [...records].map(async ([id, issued]) => {
        const homed = await withCardHome(issued).catch(swallowAs("approvals: home card", issued));
        const destination = await cardDestination(homed).catch(swallowAs("approvals: route card", undefined));
        return { id, homed, destination };
      }),
    );
    const apart = new Set(
      routed.filter(({ destination }) => destination?.type !== "principal").map(({ homed }) => homed.cardBatch?.leader),
    );
    const cards = routed.map(({ id, homed, destination }) => {
      const { cardBatch, ...own } = homed;
      return { id, destination, record: cardBatch && !apart.has(cardBatch.leader) ? homed : own };
    });
    await backing.mutateMany(cards.map(({ id, record }) => ({ id, apply: () => record })));
    for (const { id, record, destination } of cards)
      await enqueue(id, record, destination).catch(swallowAs("approvals: enqueue delivery", undefined));
  }
  return {
    ...backing,
    putTurn,
    put: (id: string, record: PendingApprovalRecord) => putTurn(new Map([[id, record]])),
    async take(id: string) {
      const record = await backing.take(id);
      const members = record?.cardBatch?.members;
      if (members) await rehome(id, members).catch(swallowAs("approvals: redeliver remaining calls", undefined));
      return record;
    },
    async deliverPending(): Promise<void> {
      await claimThenBind(backing.claimTenants, async () => {
        const entries = new Map(await backing.entries());
        const orphaned = new Map<string, string[]>();
        for (const [id, record] of entries) {
          const leader = record.cardBatch?.leader;
          if (leader && !entries.has(leader)) {
            const ids = orphaned.get(leader) ?? [];
            ids.push(id);
            orphaned.set(leader, ids);
          } else await deliver(id, record);
        }
        for (const [leader, ids] of orphaned) await rehome(leader, ids);
      });
    },
  };
}
