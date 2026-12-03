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

export function welcomeIdeas(me: Pick<Me, "welcome"> | null | undefined): Me["welcome"] {
  const seeds = me?.welcome;
  return seeds && (seeds.activities.length || !seeds.page) ? seeds : undefined;
}

export function welcomeLayout(view: {
  me: Me | null;
  sessions: readonly CoreSession[];
  threadRef: string | null;
  scopeId: string | null;
  empty: boolean;
  draft: boolean;
}): { show: boolean; hideSuggestions: boolean; hideComposer: boolean } {
  const { me, threadRef, empty } = view;
  if (!me) return { show: false, hideSuggestions: false, hideComposer: false };
  const requested = Boolean(threadRef?.startsWith(`web:${me.user}:welcome:`));
  const first = isWelcomeConversation(view.sessions, me, threadRef, view.scopeId);
  const show = (requested || first) && empty;
  const seededOnly = Boolean(welcomeIdeas(me)) && !me.permissions?.includes("welcome_rework");
  return { show, hideSuggestions: show, hideComposer: show && seededOnly && !view.draft };
}
