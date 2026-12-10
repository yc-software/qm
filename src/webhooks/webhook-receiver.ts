import type { Destination } from "../types.ts";
import type { Webhook } from "../triggers/types.ts";
import type { WebhookStore } from "./webhook-store.ts";
import { getVerifier, type VerifierInput } from "./verifiers.ts";
import { ownerPersona, runTrigger, type TriggerDeps } from "../triggers/run-trigger.ts";
import { buildWebhookWakeEnvelope, capForEscaping } from "../wake/wake-envelope.ts";
import { TransientTurnFailure } from "../core/turn-error.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { WorkAdmissionClosed, type AdmittedWork } from "../util/admitted-work.ts";
import { errMessage, reportFailure, reportFailureAs } from "../util/errors.ts";

export type DeliverResult =
  { status: 202 } | { status: 200; body: string } | { status: 401; reason?: string } | { status: 404 };

export interface WebhookReceiver {
  deliver(id: string, req: Omit<VerifierInput, "secret">): Promise<DeliverResult>;
  redriveHandedOff(at?: number): Promise<number>;
}

export interface WebhookReceiverDeps extends TriggerDeps {
  webhooks: WebhookStore;
  advisoryLock?: AdvisoryLock;
  admittedWork?: AdmittedWork;
  now?: () => number;
}

const MAX_EVENT_CHARS = 16_000;
const REDRIVE_GRACE_MS = 60_000;
const REDRIVE_MAX_AGE_MS = 24 * 60 * 60_000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function parseBody(headers: VerifierInput["headers"], rawBody: string): unknown {
  const ctRaw = headers["content-type"];
  const ct = ((Array.isArray(ctRaw) ? ctRaw[0] : ctRaw) ?? "").toLowerCase();
  try {
    if (ct.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(rawBody);
      const payload = params.get("payload");
      return payload ? JSON.parse(payload) : Object.fromEntries(params.entries());
    }
    return JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
}

function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), obj);
}

function passesFilters(filters: Webhook["filters"], parsed: unknown): boolean {
  if (!filters || filters.length === 0) return true;
  return filters.every((f) => {
    const v = getPath(parsed, f.path);
    return v != null && f.in.includes(String(v));
  });
}

function buildEvent(
  wh: Webhook,
  deliveryId: string,
  capped: string,
  at: Date,
): { input: string; securityScreenData: string } {
  return {
    input: buildWebhookWakeEnvelope({
      webhookId: wh.id,
      scheme: wh.verification.scheme,
      deliveryId,
      at,
      action: wh.action,
      payload: capped,
    }),
    securityScreenData: capped,
  };
}

function renderEvent(
  wh: Webhook,
  deliveryId: string,
  parsed: unknown,
  rawBody: string,
  at: Date,
): { input: string; securityScreenData: string } {
  const pretty = isObj(parsed) || Array.isArray(parsed) ? JSON.stringify(parsed, null, 2) : rawBody;
  const kept = capForEscaping(pretty, MAX_EVENT_CHARS, "head");
  const capped = kept.length < pretty.length ? `${kept}\n…[truncated]` : kept;
  return buildEvent(wh, deliveryId, capped, at);
}

export function createWebhookReceiver(deps: WebhookReceiverDeps): WebhookReceiver {
  const now = deps.now ?? Date.now;
  const withWork = <T>(work: () => Promise<T>): Promise<T> => deps.admittedWork?.run(work) ?? work();
  const withLock = <T>(fireKey: string, work: () => Promise<T>): Promise<T | null> =>
    deps.advisoryLock ? deps.advisoryLock.tryWithLock(`webhook-fire:${fireKey}`, work) : work();
  const triggerDeps: TriggerDeps = {
    deliveries: deps.deliveries,
    idempotency: deps.idempotency,
    identity: deps.identity,
    run: deps.run,
    ...(deps.directory ? { directory: deps.directory } : {}),
    ...(deps.currentScopeMembers ? { currentScopeMembers: deps.currentScopeMembers } : {}),
    ...(deps.managedGroups ? { managedGroups: deps.managedGroups } : {}),
    ...(deps.personas ? { personas: deps.personas } : {}),
    ...(deps.sessions ? { sessions: deps.sessions } : {}),
    ...(deps.resolveRecipient ? { resolveRecipient: deps.resolveRecipient } : {}),
  };

  function dispatch(
    wh: Webhook,
    event: { input: string; securityScreenData: string },
    deliveryId: string,
    fireKey: string,
  ): Promise<void> {
    const destination: Destination | undefined = wh.destination;
    const settle = () =>
      deps.webhooks
        .settleEvent(wh.id, deliveryId)
        .catch(reportFailureAs("webhook: settle event", undefined, `webhook=${wh.id}`));
    return withWork(() =>
      withLock(fireKey, async () => {
        const outcome = await runTrigger(triggerDeps, {
          owner: wh.owner,
          ownerScopeId: wh.ownerScopeId,
          input: event.input,
          securityScreenData: event.securityScreenData,
          fireKey,
          surface: "webhook",
          sourceId: wh.id,
          redrivesHandOff: true,
          ...ownerPersona(wh.ownerScopeId),
          ...(wh.title ? { title: wh.title } : {}),
          ...(destination ? { destination } : {}),
          errorNotice: (s) => `⚠️ Webhook did not complete: ${s}`,
        });
        if (!outcome.ran && !outcome.authzFailed) return;
        await settle();
        if (outcome.authzFailed) {
          await deps.webhooks.setEnabled(wh.id, false);
          await deps.webhooks.recordFire(wh.id, { at: now(), error: outcome.note ?? "fail-closed" });
          return;
        }
        await deps.webhooks.recordFire(wh.id, {
          at: now(),
          deliveryId,
          ...(outcome.note ? { error: outcome.note } : {}),
        });
      }),
    )
      .then(() => undefined)
      .catch((e: unknown) => {
        if (e instanceof TransientTurnFailure || e instanceof WorkAdmissionClosed) return;
        void settle();
        const msg = errMessage(e);
        void deps.webhooks
          .recordFire(wh.id, { at: now(), error: msg })
          .catch(reportFailureAs("webhook: persist fire failure", undefined, `webhook=${wh.id}`));
        reportFailure("webhook: fire", e, `webhook=${wh.id}`);
      });
  }

  return {
    async deliver(id, req) {
      const wh = await deps.webhooks.get(id);
      if (!wh || !wh.enabled) return { status: 404 };

      const verifier = getVerifier(wh.verification.scheme);
      if (!verifier) return { status: 404 };

      const input: VerifierInput = {
        ...(wh.verification.secret ? { secret: wh.verification.secret } : {}),
        ...req,
      };
      const verdict = verifier.verify(input);
      if (verdict !== true) return { status: 401, ...(verdict ? { reason: verdict } : {}) };

      const parsed = parseBody(req.headers, req.rawBody);

      const hs = verifier.handshake?.(input, parsed);
      if (hs != null) return { status: 200, body: hs };

      if (!passesFilters(wh.filters, parsed)) return { status: 200, body: "skipped" };

      const deliveryId = verifier.deliveryId(input);
      const fireKey = `webhook:${wh.id}:${deliveryId}`;
      if (await deps.idempotency.committed(fireKey)) return { status: 200, body: "duplicate" };

      const receivedAt = now();
      const event = renderEvent(wh, deliveryId, parsed, req.rawBody, new Date(receivedAt));
      await deps.webhooks.recordEvent(wh.id, {
        deliveryId,
        receivedAt,
        payload: event.securityScreenData,
        pending: true,
      });

      void dispatch(wh, event, deliveryId, fireKey);

      return { status: 202 };
    },
    async redriveHandedOff(at = now()) {
      let redriven = 0;
      await claimThenBind(deps.webhooks.claimHistoryTenants, async () => {
        const pending = await deps.webhooks.listPendingEvents(at - REDRIVE_MAX_AGE_MS, at - REDRIVE_GRACE_MS);
        const cache = new Map<string, Webhook | null>();
        for (const { webhookId, event } of pending) {
          const fireKey = `webhook:${webhookId}:${event.deliveryId}`;
          if (await deps.idempotency.committed(fireKey)) {
            await deps.webhooks.settleEvent(webhookId, event.deliveryId);
            continue;
          }
          let wh = cache.get(webhookId);
          if (wh === undefined) {
            wh = await deps.webhooks.get(webhookId);
            cache.set(webhookId, wh);
          }
          if (!wh || !wh.enabled) {
            await deps.webhooks.settleEvent(webhookId, event.deliveryId);
            continue;
          }
          redriven += 1;
          void dispatch(
            wh,
            buildEvent(wh, event.deliveryId, event.payload, new Date(event.receivedAt)),
            event.deliveryId,
            fireKey,
          );
        }
      });
      return redriven;
    },
  };
}
