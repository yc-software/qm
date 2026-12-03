import type { CoreSession } from "./core-bridge";
import { repliesAsViewer } from "./session-list";

const OVER_CLASS = "session-drop-over";

type MoveToBot = (sessions: readonly CoreSession[], personaId: string | null) => void;

let dragged: readonly CoreSession[] = [];

function movable(arrives: (session: CoreSession) => boolean): CoreSession[] {
  return dragged.filter(
    (s) => Boolean(s.id) && !s.parentSessionId && (repliesAsViewer(s) || Boolean(s.canContinue)) && arrives(s),
  );
}

export function beginBotDrag(sessions: readonly CoreSession[]): void {
  dragged = sessions;
}

export function endBotDrag(): void {
  dragged = [];
  for (const el of document.querySelectorAll(`.${OVER_CLASS}`)) el.classList.remove(OVER_CLASS);
}

export function botDropHandlers(
  personaId: string | null,
  move: MoveToBot,
  arrives = (session: CoreSession): boolean => session.personaId !== personaId,
) {
  const accept = (e: DragEvent): void => {
    if (!movable(arrives).length) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    (e.currentTarget as HTMLElement).classList.add(OVER_CLASS);
  };
  return {
    dragenter: accept,
    dragover: accept,
    dragleave: (e: DragEvent): void => {
      const el = e.currentTarget as HTMLElement;
      if (!el.contains(e.relatedTarget as Node | null)) el.classList.remove(OVER_CLASS);
    },
    drop: (e: DragEvent): void => {
      const sessions = movable(arrives);
      endBotDrag();
      if (!sessions.length) return;
      e.preventDefault();
      move(sessions, personaId);
    },
  };
}
