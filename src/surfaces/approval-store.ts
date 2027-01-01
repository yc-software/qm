import { swallowAs } from "../util/errors.ts";
import {
  isSystemActor,
  type Destination,
  type PendingApproval,
  type PendingApprovalRecord,
  type TurnRequest,
  type Session,
} from "../types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { principalDestination } from "../reach/reach.ts";
import { approvalView, grantModesWithin } from "../core/orchestrator/approvals.ts";
import { approvalDeliveryKey, fileApprovalBatch } from "./approval-cards.ts";
import { surfaceFiredSession } from "../sessions/session-syscalls.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { screenApprovalText } from "../core/approval-requester.ts";

export type ApprovalCardRoute = (
  request: TurnRequest,
  sessionId: string,
  session?: Session | null,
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
  sessions: Pick<SessionStore, "get" | "getMany" | "updateParticipantView">,
  partition: (calls: readonly PendingApproval[]) => string[][],
  automationRoute?: ApprovalCardRoute,
) {
  async function routed(record: PendingApprovalRecord, session?: Session | null): Promise<Destination | undefined> {
    const req = record.request;
    if (!req || req.surface === "web") return undefined;
    const route = routes[req.surface] ?? (req.origin?.kind === "automation" ? automationRoute : undefined);
    return await route?.(req, record.sessionId, session);
  }
  async function withCardHome(record: PendingApprovalRecord, session: Session | null): Promise<PendingApprovalRecord> {
    const owner = record.request?.actor.externalId;
    if (!record.request || !owner || isSystemActor(owner)) return record;
    const web = record.request.surface === "web";
    if (!web && (await routed(record, session))) return record;
    const fired = session && (await surfaceFiredSession(sessions, session, owner));
    return web && !fired ? record : { ...record, cardTo: owner };
  }
  async function cardDestination(
    record: PendingApprovalRecord,
    session?: Session | null,
  ): Promise<Destination | undefined> {
    return (
      (await routed(record, session)) ??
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
  async function loadSessions(records: Iterable<PendingApprovalRecord>, homing = false) {
    const ids = new Set<string>();
    for (const { request, sessionId } of records) {
      if (
        request &&
        (homing || (request.origin?.kind === "automation" && request.surface !== "web" && !routes[request.surface]))
      )
        ids.add(sessionId);
    }
    const loaded = ids.size ? await sessions.getMany({ ids: [...ids], threadRefs: [] }) : [];
    return new Map(loaded.map((session) => [session.id, session]));
  }
  async function deliver(records: Map<string, PendingApprovalRecord>) {
    const leaders = [...records].filter(([id, record]) => !record.cardBatch || record.cardBatch.leader === id);
    const byId = await loadSessions(leaders.map(([, record]) => record));
    for (const [id, record] of leaders) {
      const destination = await cardDestination(record, byId.get(record.sessionId) ?? null).catch(
        swallowAs("approvals: route pending card", undefined),
      );
      await enqueue(id, record, destination).catch(swallowAs("approvals: enqueue pending card", undefined));
    }
  }
  async function rehome(orphaned: ReadonlyMap<string, string>) {
    const remaining = new Map<string, PendingApprovalRecord>();
    await backing.mutateMany(
      Array.from(orphaned, ([id, leader]) => ({
        id,
        apply(record) {
          if (record?.cardBatch?.leader !== leader) return null;
          const { cardBatch: _batch, ...single } = record;
          remaining.set(id, single);
          return single;
        },
      })),
    );
    await deliver(remaining);
  }
  async function putTurn(records: Map<string, PendingApprovalRecord>) {
    const byId = await loadSessions(records.values(), true);
    const routed = await Promise.all(
      [...records].map(async ([id, issued]) => {
        const session = byId.get(issued.sessionId) ?? null;
        const homed = await withCardHome(issued, session).catch(swallowAs("approvals: home card", issued));
        const destination = await cardDestination(homed, session).catch(swallowAs("approvals: route card", undefined));
        return { id, homed, destination };
      }),
    );
    const homedRecords = new Map(routed.map(({ id, homed }) => [id, homed]));
    const views = new Map(Array.from(homedRecords, ([id, record]) => [id, approvalView(id, record)]));
    const apart = new Set(
      routed.filter(({ destination }) => destination?.type !== "principal").map(({ homed }) => homed.cardBatch?.leader),
    );
    for (const { id, homed, destination } of routed) {
      const group = homed.cardBatch?.members;
      if (!group || apart.has(id) || destination?.webHome) continue;
      const batches = partition(group.map((key) => views.get(key)!));
      if (batches.length < 2) continue;
      for (const members of batches) fileApprovalBatch(homedRecords, members);
      for (const key of group) {
        const record = homedRecords.get(key)!;
        Object.assign(record, grantModesWithin({ session: false, always: false }, record.grantModes));
        views.set(key, approvalView(key, record));
      }
    }
    const cards = routed.map(({ id, homed, destination }) => {
      const { cardBatch, ...own } = homed;
      return { id, destination, record: cardBatch && !apart.has(cardBatch.leader) ? homed : own };
    });
    await backing.mutateMany(cards.map(({ id, record }) => ({ id, apply: () => record })));
    for (const { id, record, destination } of cards)
      await enqueue(id, record, destination).catch(swallowAs("approvals: enqueue delivery", undefined));
    return [...views.values()];
  }
  return {
    ...backing,
    putTurn,
    async put(id: string, record: PendingApprovalRecord) {
      const { cardBatch, ...single } = record;
      const sibling =
        cardBatch && cardBatch.leader !== id && (await backing.get(cardBatch.leader))?.cardBatch?.members?.includes(id);
      await putTurn(new Map([[id, sibling ? record : single]]));
    },
    async take(id: string) {
      const record = await backing.take(id);
      const members = record?.cardBatch?.members;
      if (members) {
        const remaining = new Map(members.filter((member) => member !== id).map((member) => [member, id]));
        await rehome(remaining).catch(swallowAs("approvals: redeliver remaining calls", undefined));
      }
      return record;
    },
    async deliverPending(): Promise<void> {
      await claimThenBind(backing.claimTenants, async () => {
        const entries = new Map(await backing.entries());
        const orphaned = new Map<string, string>();
        const members = new Map<string, Set<string>>();
        for (const [id, record] of entries) {
          if (record.cardBatch?.members) members.set(id, new Set(record.cardBatch.members));
        }
        for (const [id, record] of entries) {
          const leader = record.cardBatch?.leader;
          if (leader && leader !== id && !members.get(leader)?.has(id)) orphaned.set(id, leader);
        }
        await deliver(entries);
        if (orphaned.size) await rehome(orphaned);
      });
    },
  };
}
