import type { Me } from "./shell-state";
import type { ConnectionAttempt } from "./connection-return";
import { reportHandledError } from "./browser-errors.ts";

type EventProperties = Record<string, string | number>;

interface AnalyticsHook {
  page?(view: string): void;
  track?(event: string, properties: EventProperties & { insertId: string }): void;
  stop?(): void;
}

type AnalyticsModule = {
  createAnalytics?: (context: {
    org: string;
    user: string;
    options?: unknown;
  }) => AnalyticsHook | Promise<AnalyticsHook>;
};

let hook: AnalyticsHook | undefined;
let pending: Array<() => void> | undefined;
let generation = 0;
let currentView = "chats";
let lastCapturedView: string | undefined;
const sent = new Set<string>();

function call(context: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    reportHandledError(`analytics: ${context}`, error);
  }
}

function reset(): void {
  generation++;
  const previous = hook;
  hook = undefined;
  pending = undefined;
  if (previous) call("stop", () => previous.stop?.());
  sent.clear();
  lastCapturedView = undefined;
}

export function stopAnalytics(): void {
  reset();
  currentView = "chats";
}

export async function initializeAnalytics(
  me: Me,
  view = "chats",
  load: (url: string) => Promise<AnalyticsModule> = (url) => import(url) as Promise<AnalyticsModule>,
): Promise<void> {
  currentView = view;
  reset();
  const current = generation;
  if (!me.analytics?.module || me.impersonatedBy) return;
  pending = [];
  try {
    const { createAnalytics } = await load(me.analytics.module);
    if (typeof createAnalytics !== "function") throw new Error("the analytics module must export createAnalytics");
    const created = await createAnalytics({ org: me.org, user: me.user, options: me.analytics.options });
    if (current !== generation) {
      call("stop", () => created.stop?.());
      return;
    }
    hook = created;
    capturePageview(currentView);
    const queued = pending ?? [];
    pending = undefined;
    for (const send of queued) send();
  } catch (error) {
    if (current === generation) pending = undefined;
    reportHandledError("analytics: initialization", error);
  }
}

export function capturePageview(view: string): void {
  currentView = view;
  const active = hook;
  if (!active || lastCapturedView === view) return;
  lastCapturedView = view;
  call("page", () => active.page?.(view));
}

function track(event: string, insertId: string, properties: EventProperties = {}): void {
  const send = () => call("track", () => hook?.track?.(event, { ...properties, insertId }));
  if (hook) send();
  else pending?.push(send);
}

function once(key: string, action: () => void): void {
  if ((!hook && !pending) || sent.has(key)) return;
  sent.add(key);
  if (sent.size > 1000) sent.delete(sent.values().next().value!);
  action();
}

export function captureMessage(runId: string, firstMessage: boolean): void {
  once(runId, () => {
    track("message_sent", `${runId}:message_sent`);
    if (firstMessage) track("session_started", `${runId}:session_started`);
  });
}

export function captureWelcomeShown(
  threadRef: string,
  variant: "seeded" | "generic",
  entry: "first_chat" | "onboard",
): void {
  once(`welcome_shown:${threadRef}`, () => track("welcome_shown", crypto.randomUUID(), { variant, entry }));
}

export function captureWelcomeIdea(index: number, source: "seed" | "app"): void {
  track("welcome_idea_clicked", crypto.randomUUID(), { index, source });
}

export function captureConnection(
  event: "connect_started" | "connect_completed" | "connect_failed",
  attempt: Pick<ConnectionAttempt, "state" | "service" | "widget">,
  reason?: "authorize_error" | "cancelled" | "unverified",
): void {
  track(event, `${attempt.state}:${event}`, {
    toolkit: attempt.service.id,
    origin: attempt.widget.split(":")[0]!,
    ...(reason ? { reason } : {}),
  });
}
