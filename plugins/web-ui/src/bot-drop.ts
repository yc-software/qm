import type { CoreSession } from "./core-bridge";
import { repliesAsViewer } from "./session-list";

const OVER_CLASS = "session-drop-over";

interface BotDropTarget {
  personaId: string | null;
  scopeId?: string;
}

type MoveToBot = (sessions: readonly CoreSession[], personaId: string | null) => void;

let dragged: readonly CoreSession[] = [];

function movableInto(sessions: readonly CoreSession[], target: BotDropTarget): CoreSession[] {
  return sessions.filter((s) => {
    if (!s.id || s.parentSessionId || (!repliesAsViewer(s) && !s.canContinue)) return false;
    if (target.personaId) return s.personaId !== target.personaId;
    return Boolean(s.personaId) && s.scopeId === target.scopeId;
  });
}

export function beginBotDrag(sessions: readonly CoreSession[]): void {
  dragged = sessions;
}

export function endBotDrag(): void {
  dragged = [];
  for (const el of document.querySelectorAll(`.${OVER_CLASS}`)) el.classList.remove(OVER_CLASS);
}

export function botDropHandlers(target: BotDropTarget, move: MoveToBot) {
  const accept = (e: DragEvent): void => {
    if (!movableInto(dragged, target).length) return;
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
      const sessions = movableInto(dragged, target);
      endBotDrag();
      if (!sessions.length) return;
      e.preventDefault();
      move(sessions, target.personaId);
    },
  };
}
