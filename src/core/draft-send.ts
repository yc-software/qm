import { draftRecipient } from "../../plugins/chassis/src/draft-block.ts";
import { API_ACTION_TOOL } from "../api/contract.ts";
import { isShownReply, type Item, type NewItem } from "../sessions/items.ts";
import { currentVersions } from "../sessions/message-revisions.ts";
import { DuplicateCallError, type SessionStore } from "../sessions/session-store.ts";
import type { ToolContext } from "../tools/primitives.ts";
import type { DraftSend, Session, TurnResult } from "../types.ts";
import { errMessage } from "../util/errors.ts";
import { isObj } from "../util/objects.ts";
import {
  announceReplyEdit,
  draftBlockAt,
  editReply,
  rewriteDraft,
  type ReplyEditDeps,
  type ReplyRewrite,
} from "./reply-edit.ts";

export const PREPARE_SEND_TOOL = "prepare_send";
const SEND_DRAFT_TOOL = "send_draft";

export interface PreparedSend {
  to: string;
  tool: string;
  input: Record<string, unknown>;
  textAt: string[];
}

export const DRAFT_CHANGED = "This draft has changed. Check it and try again.";
export const DRAFT_GONE = "This draft can no longer be changed from here.";
const NOT_PREPARED = "No send is prepared for this draft. Ask for it to be sent instead.";
const INTERRUPTED =
  "The send was interrupted before its result was recorded, so it may or may not have gone. Check before sending again.";

export function withDraftText(
  input: Record<string, unknown>,
  textAt: readonly string[],
  text: string,
): Record<string, unknown> | undefined {
  const [key, ...rest] = textAt;
  if (key === undefined) return undefined;
  if (!rest.length) return { ...input, [key]: text };
  const child = input[key] ?? {};
  const filled = isObj(child) ? withDraftText(child, rest, text) : undefined;
  return filled && { ...input, [key]: filled };
}

function preparedSend(turnItems: readonly Item[], to: string): PreparedSend | undefined {
  const wanted = draftRecipient(to).toLowerCase();
  for (const item of turnItems.toReversed()) {
    const prepared = item.body.prepared;
    if (item.kind !== "ToolResult" || item.tool !== PREPARE_SEND_TOOL || item.isError === true || !isObj(prepared))
      continue;
    const { to: label, tool, input, textAt } = prepared;
    if (typeof label !== "string" || draftRecipient(label).toLowerCase() !== wanted) continue;
    if (typeof tool !== "string" || !isObj(input) || !Array.isArray(textAt)) continue;
    return { to: label, tool, input, textAt: textAt.filter((key): key is string => typeof key === "string") };
  }
  return undefined;
}

interface SendOutcome {
  ok: boolean;
  text: string;
  why: string;
}

async function runPreparedSend(
  prepared: PreparedSend,
  text: string,
  tools: Pick<ToolContext, "selfApi" | "callMcpTool" | "mcpToolNeedsApproval">,
  signal: AbortSignal | undefined,
): Promise<SendOutcome> {
  const failed = (why: string, shown = `[error] ${why}`): SendOutcome => ({ ok: false, text: shown, why });
  const input = withDraftText(prepared.input, prepared.textAt, text);
  if (!input) return failed("the prepared call has no place for the text");
  try {
    if (prepared.tool !== API_ACTION_TOOL) {
      if (await tools.mcpToolNeedsApproval(prepared.tool, input))
        return failed(`${prepared.tool} asks for approval before each call, so it can't be sent from the card`);
      return { ok: true, text: (await tools.callMcpTool(prepared.tool, input)) || "[empty result]", why: "" };
    }
    if (!tools.selfApi) return failed("this conversation can't make API calls");
    const { method, path, body } = input as {
      method: Parameters<NonNullable<ToolContext["selfApi"]>>[0];
      path: string;
      body?: unknown;
    };
    const response = await tools.selfApi(method, path, body, signal);
    const answer = isObj(response.body) ? response.body : {};
    const shown = `HTTP ${response.status}\n${typeof response.body === "string" ? response.body : JSON.stringify(response.body)}`;
    if (response.status < 400 && answer.error !== "approval_required") return { ok: true, text: shown, why: "" };
    return failed(
      typeof answer.message === "string" && answer.message ? answer.message : `HTTP ${response.status}`,
      shown,
    );
  } catch (error) {
    return failed(errMessage(error));
  }
}

function sentAs(index: number, text: string): ReplyRewrite {
  return (reply) => {
    const block = draftBlockAt(reply, index);
    return block
      ? rewriteDraft({ index, base: block.text, text, sent: true })(reply)
      : { ok: false, reason: "missing" };
  };
}

export interface DraftSendTurn {
  deps: ReplyEditDeps & { sessions: Pick<SessionStore, "getItem" | "getItems" | "appendEdit" | "participantsOfMany"> };
  session: Pick<Session, "id" | "threadRef" | "surface">;
  actor: { id: string; displayName?: string };
  send: DraftSend;
  runId: string;
  tools: Pick<ToolContext, "selfApi" | "callMcpTool" | "mcpToolNeedsApproval">;
  record: (item: NewItem) => Promise<unknown>;
  signal?: AbortSignal;
}

export async function sendDraft(turn: DraftSendTurn): Promise<TurnResult> {
  const { deps, session, actor, send, tools, record } = turn;
  const refused = (reason: string): TurnResult => ({ status: "refused", sessionId: session.id, reason });
  const reply = await deps.sessions.getItem(session.id, send.seq);
  if (session.surface !== "web" || !reply?.turnId || !isShownReply(reply)) return refused(DRAFT_GONE);
  const shown = (await currentVersions(deps.sessions, session.id, [reply])).get(reply.seq)!.text;
  const block = draftBlockAt(shown, send.index);
  if (!block?.to) return refused(DRAFT_GONE);
  const text = send.text.trimEnd();
  const reads = (candidate: string) => candidate.trimEnd() === block.text.trimEnd();
  if (block.sent) return reads(text) ? { status: "silent", sessionId: session.id } : refused(DRAFT_CHANGED);
  if (!text.trim() || (!reads(text) && !reads(send.base))) return refused(DRAFT_CHANGED);
  const prepared = preparedSend(await deps.sessions.getItems(session.id, { turnId: reply.turnId }), block.to);
  if (!prepared) return refused(NOT_PREPARED);

  const callId = `${SEND_DRAFT_TOOL}:${turn.runId}`;
  const result = (outcome: SendOutcome): NewItem => ({
    kind: "ToolResult",
    tool: SEND_DRAFT_TOOL,
    callId,
    isError: !outcome.ok,
    text: outcome.text,
    body: {},
  });
  let outcome: SendOutcome;
  try {
    await record({ kind: "ToolCall", tool: SEND_DRAFT_TOOL, callId, body: { to: block.to, text } });
    outcome = await runPreparedSend(prepared, text, tools, turn.signal);
    await record(result(outcome));
  } catch (error) {
    if (!(error instanceof DuplicateCallError)) throw error;
    const earlier = (await deps.sessions.getItems(session.id, { turnId: turn.runId })).find(
      (item) => item.kind === "ToolResult" && item.callId === callId,
    );
    outcome = earlier
      ? { ok: earlier.isError !== true, text: earlier.text ?? "", why: earlier.text ?? "" }
      : { ok: false, text: `[error] ${INTERRUPTED}`, why: INTERRUPTED };
    if (!earlier) await record(result(outcome));
  }

  const by = { speakerId: actor.id, editedBy: actor.displayName?.trim() || actor.id };
  const rewrite = outcome.ok ? sentAs(send.index, text) : rewriteDraft({ ...send, text, sent: false });
  const edit = await editReply(deps, session, reply, rewrite, by, false);
  if (edit.ok)
    announceReplyEdit(deps, session, (await deps.sessions.participantsOfMany([session.id])).get(session.id) ?? []);
  return outcome.ok ? { status: "silent", sessionId: session.id } : refused(outcome.why);
}
