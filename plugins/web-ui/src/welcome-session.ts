import type { CoreSession } from "./core-bridge";
import type { Me } from "./shell-state.ts";

export const welcomeThreadRef = (user: string): string => `web:${user}:welcome:${crypto.randomUUID()}`;

export function isWelcomeConversation(
  sessions: readonly CoreSession[],
  { user, personalScope }: Pick<Me, "user" | "personalScope">,
  threadRef: string | null,
  scopeId: string | null,
): boolean {
  if (threadRef?.startsWith(`web:${user}:ideas:`)) return false;
  if (!threadRef?.startsWith(`web:${user}:`) || (scopeId && scopeId !== personalScope)) return false;
  const personal = sessions.filter(
    (session) =>
      session.scopeId === personalScope &&
      session.threadRef.startsWith(`web:${user}:`) &&
      !session.threadRef.startsWith(`web:${user}:ideas:`),
  );
  const first = personal.reduce<CoreSession | undefined>(
    (oldest, session) =>
      !oldest ||
      session.createdAt < oldest.createdAt ||
      (session.createdAt === oldest.createdAt && session.threadRef < oldest.threadRef)
        ? session
        : oldest,
    undefined,
  );
  return !first || first.threadRef === threadRef;
}

export function welcomeLayout(view: {
  me: Me | null;
  sessions: readonly CoreSession[];
  threadRef: string | null;
  scopeId: string | null;
  empty: boolean;
  draft: boolean;
}): {
  show: boolean;
  hideSuggestions: boolean;
  hideComposer: boolean;
  variant: "seeded" | "generic";
  entry: "first_chat" | "onboard";
} {
  const { me, threadRef, empty } = view;
  const variant = me?.welcome ? "seeded" : "generic";
  if (!me) return { show: false, hideSuggestions: false, hideComposer: false, variant, entry: "first_chat" };
  const requested = Boolean(threadRef?.startsWith(`web:${me.user}:welcome:`));
  const first = isWelcomeConversation(view.sessions, me, threadRef, view.scopeId);
  const show = (requested || first) && empty;
  return {
    show,
    hideSuggestions: show,
    hideComposer: show && Boolean(me.welcome) && !view.draft,
    variant,
    entry: requested ? "onboard" : "first_chat",
  };
}
