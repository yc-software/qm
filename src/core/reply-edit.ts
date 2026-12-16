import { hasRunningRun, type RunStore } from "../runs/run-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import type { Item } from "../sessions/items.ts";
import { currentVersions, type MessageRevisionPayload } from "../sessions/message-revisions.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Session } from "../types.ts";
import { replaceUnique } from "../util/text.ts";

export interface ReplyEditDeps {
  sessions: Pick<SessionStore, "getItems" | "appendEdit">;
  runs: Pick<RunStore, "inFlightForThread">;
  states?: SessionStateBus;
}

export type ReplyEdit =
  | { ok: true; before: string; at: number }
  | { ok: false; reason: "missing" | "repeated" | "empty" | "busy" | "conflict"; text: string };

type EditedSession = Pick<Session, "id" | "threadRef">;

export async function editReply(
  deps: ReplyEditDeps,
  session: EditedSession,
  reply: Item,
  change: { oldText: string; newText: string },
  by: Pick<MessageRevisionPayload, "speakerId" | "sideChatId" | "editedBy">,
): Promise<ReplyEdit> {
  const current = async () => (await currentVersions(deps.sessions, session.id, [reply])).get(reply.seq)!;
  const version = await current();
  const fail = (reason: Exclude<ReplyEdit, { ok: true }>["reason"], text = version.text) => ({
    ok: false as const,
    reason,
    text,
  });
  const replaced = replaceUnique(version.text, change.oldText, change.newText);
  if (!replaced.ok) return fail(replaced.reason);
  if (!replaced.text.trim()) return fail("empty");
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
