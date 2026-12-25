import type { App } from "../../app.ts";
import { parseScopeId, type Delivery, type Session } from "../../../types.ts";
import type { Cron } from "../../../triggers/types.ts";
import type { SessionSummary } from "../../../sessions/session-store.ts";
import { parseWakeFireKey, wakeTriggerLabel } from "../../../triggers/provenance.ts";

const ADMIN_CRON_FIELDS = [
  "id",
  "ownerScopeId",
  "title",
  "action",
  "message",
  "owner",
  "createdBy",
  "enabled",
  "archived",
  "schedule",
  "createdAt",
  "lastFiredAt",
] as const;

type AdminCron = Pick<Cron, (typeof ADMIN_CRON_FIELDS)[number]>;

function adminCron(c: Cron | null): AdminCron | null {
  return c && (Object.fromEntries(ADMIN_CRON_FIELDS.map((k) => [k, c[k]])) as AdminCron);
}

type AdminCronOrigin = {
  kind: "cron";
  label: string;
  cronId: string;
  fireKey: string;
  fireSlot: string | null;
  monologue?: boolean;
  cron: AdminCron | null;
};

type AdminWakeOrigin = {
  kind: "background_wake";
  label: string;
  trigger: string;
  fireKey: string;
  fireSlot: string | null;
  sourceId: string | null;
  sourceScopeId?: string;
  sourceThreadRef?: string;
  monologue?: boolean;
};

export type AdminOrigin = AdminCronOrigin | AdminWakeOrigin;

export type AdminSessionOrigin = "cron" | "other_background";

export type AdminWakeRef = NonNullable<ReturnType<typeof parseWakeFireKey>> & {
  monologue?: boolean;
};

export function parseSessionWakeRef(threadRef: string | undefined | null): AdminWakeRef | null {
  const fire = parseWakeFireKey(threadRef);
  if (fire) return fire;
  const stable = /^agent:main:([a-z][a-z0-9_-]*):([^:]+)$/.exec(threadRef ?? "");
  if (!stable) return null;
  const trigger = stable[1];
  const sourceId = stable[2];
  if (!trigger || !sourceId) return null;
  const parsed = parseWakeFireKey(`${trigger}:${sourceId}`);
  return parsed ? { ...parsed, fireKey: threadRef!, monologue: true } : null;
}

export function sessionKind(session: Pick<Session, "type" | "threadRef"> | SessionSummary): string {
  const wake = parseSessionWakeRef(session.threadRef);
  if (!wake) return session.type;
  return wake.monologue ? `${wake.trigger}_monologue` : `${wake.trigger}_wake`;
}

function wakeSessionLabel(trigger: string, monologue?: boolean): string {
  const label = wakeTriggerLabel(trigger);
  return monologue ? `${label.replace(" wake", "")} monologue` : label;
}

function cronWakeOrigin(
  parsed: AdminWakeRef,
  requestedScope: string,
  sourceScope: string,
  cronLookup: Map<string, Cron>,
): AdminCronOrigin {
  const cron = cronLookup.get(parsed.sourceId) ?? null;
  const orgWide = parseScopeId(requestedScope).kind === "org";
  return {
    kind: "cron",
    label: wakeSessionLabel("cron", parsed.monologue),
    cronId: parsed.sourceId,
    fireKey: parsed.fireKey,
    fireSlot: parsed.fireSlot,
    ...(parsed.monologue ? { monologue: true } : {}),
    cron: orgWide || cron?.ownerScopeId === sourceScope ? adminCron(cron) : null,
  };
}

export async function cronOrigins(app: App, refs: readonly (string | undefined)[]): Promise<Map<string, Cron>> {
  const ids = [
    ...new Set(
      refs.flatMap((ref) => {
        const wake = parseSessionWakeRef(ref);
        return wake?.trigger === "cron" ? [wake.sourceId] : [];
      }),
    ),
  ];
  return new Map((await app.listCrons(ids)).map((cron) => [cron.id, cron]));
}

export function adminSessionOrigin(
  session: Pick<Session, "threadRef" | "scopeId">,
  requestedScope: string,
  cronLookup: Map<string, Cron>,
): AdminOrigin | null {
  const parsed = parseSessionWakeRef(session.threadRef);
  if (!parsed) return null;
  if (parsed.trigger === "cron") return cronWakeOrigin(parsed, requestedScope, session.scopeId, cronLookup);
  return {
    kind: "background_wake",
    label: wakeSessionLabel(parsed.trigger, parsed.monologue),
    trigger: parsed.trigger,
    fireKey: parsed.fireKey,
    fireSlot: parsed.fireSlot,
    sourceId: parsed.sourceId,
    ...(parsed.monologue ? { monologue: true } : {}),
  };
}

export function deliveryOrigin(
  delivery: Delivery,
  requestedScope: string,
  cronLookup: Map<string, Cron>,
): AdminOrigin | null {
  const provenance = delivery.provenance;
  const parsed = parseWakeFireKey(provenance?.fireKey ?? delivery.idempotencyKey);
  const trigger = parsed?.trigger ?? provenance?.trigger;
  if (!trigger || trigger === "conversation") return null;
  if (trigger === "cron" && parsed?.trigger === "cron")
    return cronWakeOrigin(parsed, requestedScope, requestedScope, cronLookup);
  return {
    kind: "background_wake",
    label: wakeTriggerLabel(trigger),
    trigger,
    fireKey: provenance?.fireKey ?? parsed?.fireKey ?? delivery.idempotencyKey,
    fireSlot: parsed?.fireSlot ?? null,
    sourceId: parsed?.sourceId ?? null,
    ...(provenance?.sourceScopeId ? { sourceScopeId: provenance.sourceScopeId } : {}),
    ...(provenance?.sourceThreadRef ? { sourceThreadRef: provenance.sourceThreadRef } : {}),
  };
}
