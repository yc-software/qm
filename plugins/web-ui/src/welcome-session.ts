import type { CoreSession } from "./core-bridge";
import type { Me } from "./shell-state.ts";

const welcomePrefix = (user: string): string => `web:${user}:welcome:`;

export const welcomeThreadRef = (user: string): string => welcomePrefix(user) + crypto.randomUUID();

export const isWelcomeThread = (user: string, threadRef: string | null): boolean =>
  Boolean(threadRef?.startsWith(welcomePrefix(user)));

const isUuid = (value: string): boolean =>
  value
    .split("-")
    .map((part) => part.length)
    .join() === "8,4,4,4,12";

const startedInComposer = (user: string, threadRef: string): boolean => {
  const prefix = isWelcomeThread(user, threadRef) ? welcomePrefix(user) : `web:${user}:`;
  return threadRef.startsWith(prefix) && isUuid(threadRef.slice(prefix.length));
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
