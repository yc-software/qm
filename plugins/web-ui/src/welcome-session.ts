import type { CoreSession } from "./core-bridge";
import type { Me } from "./shell-state.ts";

export const welcomeThreadRef = (user: string): string => `web:${user}:welcome:${crypto.randomUUID()}`;

export const isWelcomeThread = (user: string, threadRef: string | null): boolean =>
  Boolean(threadRef?.startsWith(`web:${user}:welcome:`));

const isUuid = (value: string): boolean =>
  value
    .split("-")
    .map((part) => part.length)
    .join() === "8,4,4,4,12";

const startedInComposer = (user: string, threadRef: string): boolean => {
  const prefix = `web:${user}:`;
  if (!threadRef.startsWith(prefix)) return false;
  const rest = threadRef.slice(prefix.length);
  return isUuid(rest.startsWith("welcome:") ? rest.slice("welcome:".length) : rest);
};

export function isFirstWebVisit(
  sessions: readonly CoreSession[],
  { user, personalScope }: Pick<Me, "user" | "personalScope">,
): boolean {
  return !sessions.some((session) => session.scopeId === personalScope && startedInComposer(user, session.threadRef));
}

export function welcomeLayout(view: { me: Me | null; threadRef: string | null; empty: boolean; draft: boolean }): {
  show: boolean;
  hideSuggestions: boolean;
  hideComposer: boolean;
} {
  const { me, threadRef, empty } = view;
  if (!me) return { show: false, hideSuggestions: false, hideComposer: false };
  const show = isWelcomeThread(me.user, threadRef) && empty;
  return { show, hideSuggestions: show, hideComposer: show && Boolean(me.welcome) && !view.draft };
}

export const getStartedKey = (user: string): string => `qm:get-started-dismissed:${user}`;
