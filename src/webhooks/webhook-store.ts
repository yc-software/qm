import type { Webhook } from "../triggers/types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { ClaimedRow } from "../tenants/claim.ts";
import {
  assertNoEscalation,
  buildTriggerBase,
  contentPart,
  createDeduped,
  normalizeTitle,
  setTriggerEnabled,
  type CreateTriggerInput,
  ownedBy,
} from "../triggers/trigger-store.ts";
import { hashId } from "../util/crypto.ts";
import { getVerifier } from "./verifiers.ts";

export interface CreateWebhookInput extends CreateTriggerInput {
  title?: string;
  action: string;
  verification: Webhook["verification"];
  filters?: Webhook["filters"];
}

export function invalidWebhookFilters(filters: Webhook["filters"]): boolean {
  return !!filters?.some(
    (filter) => !filter.path.trim() || filter.in.length === 0 || filter.in.some((value) => !value.trim()),
  );
}

export interface WebhookPatch {
  title?: string;
  action?: string;
  filters?: NonNullable<Webhook["filters"]>;
}

export interface WebhookEvent {
  deliveryId: string;
  receivedAt: number;
  payload: string;
  pending?: boolean;
}

export interface WebhookHistory {
  events: WebhookEvent[];
}

export interface WebhookStore {
  recordEvent(id: string, event: WebhookEvent): Promise<void>;
  settleEvent(id: string, deliveryId: string): Promise<void>;
  listEvents(id: string): Promise<WebhookEvent[]>;
  listPendingEvents(since: number, until: number): Promise<Array<{ webhookId: string; event: WebhookEvent }>>;
  claimHistoryTenants(): Promise<ClaimedRow[]>;
  create(input: CreateWebhookInput): Promise<Webhook>;
  get(id: string): Promise<Webhook | null>;
  list(): Promise<Webhook[]>;
  ownedBy(scopeId: string): Promise<Webhook[]>;
  setEnabled(id: string, enabled: boolean): Promise<void>;
  update(id: string, patch: WebhookPatch): Promise<Webhook | null>;
  recordFire(id: string, info: { at: number; deliveryId?: string; error?: string }): Promise<void>;
}

export function createWebhookStore(backing: DurableMap<Webhook>, history: DurableMap<WebhookHistory>): WebhookStore {
  const updateHistory = history.update.bind(history);
  return {
    async recordEvent(id, event) {
      await history.putIfAbsent(id, { events: [] });
      await updateHistory(id, (value) => {
        if (value.events.some((e) => e.deliveryId === event.deliveryId)) return value;
        return {
          events: [
            ...value.events,
            {
              ...event,
              payload: event.payload.slice(0, 16_100),
            },
          ]
            .sort((a, b) => b.receivedAt - a.receivedAt || a.deliveryId.localeCompare(b.deliveryId))
            .slice(0, 50),
        };
      });
    },
    async settleEvent(id, deliveryId) {
      await updateHistory(id, (value) => {
        if (!value.events.some((e) => e.deliveryId === deliveryId && e.pending)) return value;
        return {
          events: value.events.map((e) =>
            e.deliveryId === deliveryId
              ? { deliveryId: e.deliveryId, receivedAt: e.receivedAt, payload: e.payload }
              : e,
          ),
        };
      });
    },
    async listEvents(id) {
      return structuredClone((await history.get(id))?.events ?? []);
    },
    async listPendingEvents(since, until) {
      const out: Array<{ webhookId: string; event: WebhookEvent }> = [];
      for (const [webhookId, { events }] of await history.entries()) {
        for (const event of events) {
          if (event.pending && event.receivedAt >= since && event.receivedAt <= until) {
            out.push({ webhookId, event: { ...event } });
          }
        }
      }
      return out;
    },
    claimHistoryTenants: () => history.claimTenants(),
    async create(input) {
      assertNoEscalation(input);
      const verifier = getVerifier(input.verification.scheme);
      if (!verifier || !input.verification.secret) {
        throw new Error("webhook verification requires a supported scheme and secret");
      }
      try {
        verifier.verify({ secret: input.verification.secret, headers: {}, rawBody: "" });
      } catch (e) {
        throw new Error(`${input.verification.scheme} cannot use this secret`, { cause: e });
      }
      if (invalidWebhookFilters(input.filters)) {
        throw new Error("every webhook filter requires a path and at least one value");
      }
      const filters = input.filters?.length ? input.filters : undefined;
      const title = normalizeTitle(input.title);
      const contentId = hashId([
        contentPart(input.owner),
        contentPart(input.ownerScopeId),
        contentPart(input.action),
        contentPart(input.verification),
        contentPart(filters),
        contentPart(input.destination),
        ...(title ? [contentPart(title)] : []),
      ]);
      const webhook = await createDeduped(backing, contentId, (id) => ({
        ...buildTriggerBase(input, id, Date.now()),
        ...(title ? { title } : {}),
        action: input.action,
        verification: input.verification,
        ...(filters ? { filters } : {}),
      }));
      if (webhook.enabled) return webhook;
      await setTriggerEnabled(backing, webhook.id, true);
      return { ...webhook, enabled: true };
    },
    get: (id) => backing.get(id),
    list: () => backing.all(),
    ownedBy: (scopeId) => ownedBy(backing, scopeId),
    setEnabled(id, enabled) {
      return setTriggerEnabled(backing, id, enabled);
    },
    update(id, patch) {
      return backing.merge(id, {
        ...(patch.title !== undefined ? { title: normalizeTitle(patch.title) } : {}),
        ...(patch.action !== undefined ? { action: patch.action } : {}),
        ...(patch.filters !== undefined ? { filters: patch.filters.length ? patch.filters : undefined } : {}),
      });
    },
    async recordFire(id, info) {
      await backing.merge(id, {
        lastFiredAt: info.at,
        ...(info.deliveryId ? { lastDeliveryId: info.deliveryId } : {}),
        lastError: info.error,
      });
    },
  };
}
