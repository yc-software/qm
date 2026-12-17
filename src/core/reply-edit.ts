import { Marked } from "marked";
import { draftBlocks, renderDraftBlock } from "../../plugins/chassis/src/draft-block.ts";
import { hasRunningRun, type RunStore } from "../runs/run-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import type { Item } from "../sessions/items.ts";
import { currentVersions, type MessageRevisionPayload } from "../sessions/message-revisions.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Session } from "../types.ts";

export interface ReplyEditDeps {
  sessions: Pick<SessionStore, "getItems" | "appendEdit">;
  runs: Pick<RunStore, "inFlightForThread">;
  states?: SessionStateBus;
}

export type ReplyEdit =
  | { ok: true; before: string; at: number }
  | { ok: false; reason: "missing" | "repeated" | "empty" | "busy" | "conflict"; text: string };

export type ReplyRewrite = (
  text: string,
) => { ok: true; at: number; text: string } | { ok: false; reason: "missing" | "repeated" | "conflict" };

export interface DraftChange {
  index: number;
  base: string;
  text: string;
  send: boolean;
}

type EditedSession = Pick<Session, "id" | "threadRef">;

export function rewriteDraft(change: DraftChange): ReplyRewrite {
  return (reply) => {
    const block = draftBlocks(reply, new Marked().lexer(reply))[change.index];
    if (!block || block.start < 0 || (change.send && !block.to)) return { ok: false, reason: "missing" };
    const reads = (text: string) => text.trimEnd() === block.text.trimEnd();
    if (!reads(change.text) && (block.sent || !reads(change.base))) return { ok: false, reason: "conflict" };
    const settled = block.sent || (reads(change.text) && !change.send);
    const draft = renderDraftBlock({ to: block.to, sent: change.send }, change.text.trimEnd());
    return {
      ok: true,
      at: block.start,
      text: settled ? reply : reply.slice(0, block.start) + draft + reply.slice(block.end),
    };
  };
}

export async function editReply(
  deps: ReplyEditDeps,
  session: EditedSession,
  reply: Item,
  rewrite: ReplyRewrite,
  by: Pick<MessageRevisionPayload, "speakerId" | "sideChatId" | "editedBy">,
): Promise<ReplyEdit> {
  const current = async () => (await currentVersions(deps.sessions, session.id, [reply])).get(reply.seq)!;
  const version = await current();
  const fail = (reason: Exclude<ReplyEdit, { ok: true }>["reason"], text = version.text) => ({
    ok: false as const,
    reason,
    text,
  });
  const replaced = rewrite(version.text);
  if (!replaced.ok) return fail(replaced.reason);
  if (!replaced.text.trim()) return fail("empty");
  if (replaced.text === version.text) return { ok: true, before: version.text, at: replaced.at };
  if (await hasRunningRun(deps.runs, session.threadRef)) return fail("busy");
  const recorded = await deps.sessions.appendEdit(
    { sessionId: session.id },
    {
      kind: "Retraction",
      targetSeq: reply.seq,
      body: { action: "edited", text: replaced.text, replaces: version.seq, sourceRole: "agent", ...by },
    },
    version.seq,
  );
  if (!recorded) return fail("conflict", (await current()).text);
  return { ok: true, before: version.text, at: replaced.at };
}

export function announceReplyEdit(deps: ReplyEditDeps, session: EditedSession, participants: string[]): void {
  deps.states?.emit({
    threadRef: session.threadRef,
    sessionId: session.id,
    state: "idle",
    at: Date.now(),
    participants,
  });
}
