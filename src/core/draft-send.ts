import { SEND_DRAFT_TOOL, preparedSend, type PreparedSend } from "../../plugins/chassis/src/draft-block.ts";
import { runToolCallOnce, storedApiTool } from "../agent/turn-support.ts";
import { isShownReply, type Item, type NewItem } from "../sessions/items.ts";
import { currentVersions } from "../sessions/message-revisions.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { ToolContext } from "../tools/primitives.ts";
import type { SelfApiResponse } from "../tools/self-api.ts";
import type { DraftSend, Session, TurnResult } from "../types.ts";
import { isObj } from "../util/objects.ts";
import { announceReplyEdit, draftBlockAt, editReply, rewriteDraft, type ReplyEditDeps } from "./reply-edit.ts";

export const DRAFT_CHANGED = "This draft has changed. Check it and try again.";
export const DRAFT_GONE = "This draft can no longer be changed from here.";
const NOT_PREPARED = "No send is prepared for this draft. Ask for it to be sent instead.";
const INTERRUPTED =
  "The send was interrupted before its result was recorded, so it may or may not have gone. Check before sending again.";
const SENT_UNMARKED = "The message was sent, but this card could not be marked sent. Do not send it again.";

export function withDraftText(
  body: Record<string, unknown>,
  textAt: readonly string[],
  text: string,
): Record<string, unknown> | undefined {
  const [key, ...rest] = textAt;
  if (key === undefined) return undefined;
  if (!rest.length) return { ...body, [key]: text };
  const child = body[key] ?? {};
  const filled = isObj(child) ? withDraftText(child, rest, text) : undefined;
  return filled && { ...body, [key]: filled };
}

export interface DraftSendTurn {
  deps: ReplyEditDeps & { sessions: Pick<SessionStore, "getItem" | "getItems" | "appendEdit" | "participantsOfMany"> };
  session: Pick<Session, "id" | "threadRef" | "surface">;
  actor: { id: string; displayName?: string };
  send: DraftSend;
  runId: string;
  tools: Pick<ToolContext, "selfApi">;
  record: (item: NewItem) => Promise<Item | undefined>;
  signal?: AbortSignal;
}

async function runPreparedSend(
  turn: DraftSendTurn,
  prepared: PreparedSend,
  body: Record<string, unknown>,
): Promise<{ sent: boolean; why: string }> {
  const { deps, session, tools, record } = turn;
  const callId = `${SEND_DRAFT_TOOL}:${turn.runId}`;
  let refusal = "";
  const refused = (answer: SelfApiResponse): boolean => {
    const { error, message } = isObj(answer.body) ? answer.body : {};
    if (answer.status < 400 && error !== "approval_required") return false;
    refusal = typeof message === "string" && message ? message : `HTTP ${answer.status}`;
    return true;
  };
  const ref = { current: tools, emit: record };
  const ran = await runToolCallOnce(
    { tool: SEND_DRAFT_TOOL, callId, input: { to: prepared.to, method: prepared.method, path: prepared.path, body } },
    ref,
    [storedApiTool(SEND_DRAFT_TOOL, { method: prepared.method, path: prepared.path, body }, ref, {}, refused)],
    {
      fresh: {},
      notRun: () => "[error] the send was stopped before the request was made",
      ...(turn.signal ? { cancel: turn.signal } : {}),
    },
  );
  if (ran.result) return { sent: !ran.isError, why: refusal || ran.text };
  const earlier = (await deps.sessions.getItems(session.id, { turnId: turn.runId })).find(
    (item) => item.kind === "ToolResult" && item.callId === callId,
  );
  if (earlier) return { sent: earlier.isError !== true, why: earlier.text ?? "" };
  await record({
    kind: "ToolResult",
    tool: SEND_DRAFT_TOOL,
    callId,
    isError: true,
    text: `[error] ${INTERRUPTED}`,
    body: {},
  });
  return { sent: false, why: INTERRUPTED };
}

export async function sendDraft(turn: DraftSendTurn): Promise<TurnResult> {
  const { deps, session, actor, send } = turn;
  const done: TurnResult = { status: "silent", sessionId: session.id };
  const refused = (reason: string): TurnResult => ({ status: "refused", sessionId: session.id, reason });
  const reply = await deps.sessions.getItem(session.id, send.seq);
  if (session.surface !== "web" || !reply?.turnId || !isShownReply(reply)) return refused(DRAFT_GONE);
  const shown = (await currentVersions(deps.sessions, session.id, [reply])).get(reply.seq)!.text;
  const block = draftBlockAt(shown, send.index);
  if (!block?.to) return refused(DRAFT_GONE);
  const text = send.text.trimEnd();
  const reads = (candidate: string) => candidate.trimEnd() === block.text.trimEnd();
  if (block.sent) return reads(text) ? done : refused(DRAFT_CHANGED);
  if (!text.trim() || (!reads(text) && !reads(send.base))) return refused(DRAFT_CHANGED);
  const prepared = preparedSend(await deps.sessions.getItems(session.id, { turnId: reply.turnId }), block.to);
  const body = prepared && withDraftText(prepared.body, prepared.textAt, text);
  if (!prepared || !body) return refused(NOT_PREPARED);

  const { sent, why } = await runPreparedSend(turn, prepared, body);
  const by = { speakerId: actor.id, editedBy: actor.displayName?.trim() || actor.id };
  const announce = async () =>
    announceReplyEdit(deps, session, (await deps.sessions.participantsOfMany([session.id])).get(session.id) ?? []);
  if (!sent) {
    const kept = await editReply(deps, session, reply, rewriteDraft({ ...send, text, sent: false }), by, false);
    if (kept.ok) await announce();
    return refused(why);
  }
  let conflicted: string | undefined;
  for (;;) {
    const marked = await editReply(
      deps,
      session,
      reply,
      (current) => {
        const now = draftBlockAt(current, send.index);
        return now
          ? rewriteDraft({ index: send.index, base: now.text, text, sent: true })(current)
          : { ok: false, reason: "missing" };
      },
      { ...by, sent: true },
      false,
    );
    if (marked.ok || draftBlockAt(marked.text, send.index)?.sent) break;
    if (marked.reason !== "conflict" || marked.text === conflicted)
      return refused(`${SENT_UNMARKED} (${marked.reason})`);
    conflicted = marked.text;
  }
  await announce();
  return done;
}
