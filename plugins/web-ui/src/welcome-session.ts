import type { Me } from "./shell-state.ts";

const welcomePrefix = (user: string): string => `web:${user}:welcome:`;

export const welcomeThreadRef = (user: string): string => welcomePrefix(user) + crypto.randomUUID();

export const isWelcomeThread = (user: string, threadRef: string | null): boolean =>
  Boolean(threadRef?.startsWith(welcomePrefix(user)));

export function welcomeLayout(view: { me: Me | null; threadRef: string | null; empty: boolean; draft: boolean }): {
  show: boolean;
  hideSuggestions: boolean;
  hideComposer: boolean;
  variant: "seeded" | "generic";
} {
  const { me, threadRef, empty } = view;
  const variant = me?.welcome ? "seeded" : "generic";
  if (!me) return { show: false, hideSuggestions: false, hideComposer: false, variant };
  if (me.impersonatedBy) return { show: false, hideSuggestions: true, hideComposer: false, variant };
  const show = isWelcomeThread(me.user, threadRef) && empty;
  return { show, hideSuggestions: show, hideComposer: show && Boolean(me.welcome) && !view.draft, variant };
}

export const getStartedKey = (user: string): string => `qm:get-started-dismissed:${user}`;

export const WEB_MESSAGE_SENT_EVENT = "webui:web-message-sent";

export const offersGetStarted = (me: Pick<Me, "user" | "hasSentWebMessage">, dismissed: (key: string) => boolean) =>
  !me.hasSentWebMessage && !dismissed(getStartedKey(me.user));
