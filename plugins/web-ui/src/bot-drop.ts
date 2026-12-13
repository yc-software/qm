import { errMessage } from "../../chassis/src/errors";
import { wearPersona } from "./bot-chat";
import { redrawBots } from "./bot-watch";
import { reportHandledError } from "./browser-errors";
import { allConversations } from "./conversations";
import type { CoreSession } from "./core-bridge";
import { personaName } from "./personas";
import { repliesAsViewer } from "./session-list";
import { endSessionDrag, queueSessionWrite, renderList, sessionsState } from "./sessions";
import { canvasToast, drawCanvas, splitState } from "./split";

export const SESSION_DRAG_TYPE = "application/x-webui-session";
const OVER_CLASS = "session-drop-over";

let dragged: readonly CoreSession[] = [];

function movable(e: DragEvent, arrives: (session: CoreSession) => boolean): CoreSession[] {
  if (!e.dataTransfer?.types.includes(SESSION_DRAG_TYPE)) return [];
  const current = dragged.map((s) => sessionsState.list.find((row) => row.id === s.id) ?? s);
  return current.filter((s) => Boolean(s.id) && !s.parentSessionId && arrives(s));
}

export function beginBotDrag(sessions: readonly CoreSession[]): void {
  dragged = sessions;
}

export function endBotDrag(): void {
  dragged = [];
  for (const el of document.querySelectorAll(`.${OVER_CLASS}`)) el.classList.remove(OVER_CLASS);
}

function redrawSessionBots(): void {
  renderList();
  for (const conversation of allConversations()) conversation.redraw();
  if (splitState.active) drawCanvas();
  redrawBots();
}

function refreshOpenRuntime(s: CoreSession): void {
  const open = allConversations().find((conversation) => conversation.state.threadRef === s.threadRef);
  if (!open?.state.agent) return;
  open.composer
    .refreshRuntimeSelection(open.state.scopeId, open.state.agent)
    .catch((error: unknown) => reportHandledError("web:move_to_bot_runtime", error));
}

async function moveToBot(sessions: readonly CoreSession[], personaId: string | null): Promise<void> {
  endSessionDrag();
  const worn = personaId ?? undefined;
  const ids = new Set(sessions.map((s) => s.id));
  const before = new Map(sessionsState.list.filter((s) => ids.has(s.id)).map((s) => [s.id, s.personaId]));
  sessionsState.list = sessionsState.list.map((s) => (before.has(s.id) ? { ...s, personaId: worn } : s));
  redrawSessionBots();
  const moves = sessions.map((s) =>
    queueSessionWrite(
      s.id,
      () => wearPersona(s, personaId),
      (persona) => {
        if (persona?.sessionModelId) refreshOpenRuntime(s);
      },
    ),
  );
  const results = await Promise.allSettled(moves);
  const refused = sessions.flatMap((s, i) => {
    const result = results[i]!;
    return result.status === "rejected" ? [{ id: s.id, reason: result.reason as unknown }] : [];
  });
  if (!refused.length) return;
  for (const { reason } of refused) reportHandledError("web:move_to_bot", reason);
  const back = new Set(refused.map(({ id }) => id));
  sessionsState.list = sessionsState.list.map((s) =>
    back.has(s.id) && s.personaId === worn ? { ...s, personaId: before.get(s.id) } : s,
  );
  redrawSessionBots();
  const what = personaId ? `Couldn't move to ${personaName(personaId)}` : "Couldn't move out of the bot";
  const reasons = [...new Set(refused.map(({ reason }) => errMessage(reason)))].join("; ");
  canvasToast(`${what}: ${reasons}`);
}

export function botMove(
  personaId: string | null,
  arrives = (session: CoreSession): boolean => session.personaId !== personaId,
) {
  return {
    accepts: (s: CoreSession): boolean => (repliesAsViewer(s) || Boolean(s.canContinue)) && arrives(s),
    land: (sessions: readonly CoreSession[]): void => {
      moveToBot(sessions, personaId).catch((error: unknown) => reportHandledError("web:move_to_bot", error));
    },
  };
}

export function botDropHandlers(personaId: string | null) {
  const move = botMove(personaId);
  return sessionDropHandlers(move.accepts, move.land);
}

export function sessionDropHandlers(
  arrives: (session: CoreSession) => boolean,
  land: (sessions: CoreSession[]) => void,
) {
  const accept = (e: DragEvent): void => {
    if (!movable(e, arrives).length) return;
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
      const sessions = movable(e, arrives);
      endBotDrag();
      if (!sessions.length) return;
      e.preventDefault();
      land(sessions);
    },
  };
}
