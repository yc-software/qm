import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import "./slack-reply";
import type { SlackReply } from "./slack-reply";
import { slackDraftKey, type SlackOutbox, type SlackPost } from "./slack-outbox";
import { draftAhead, flushDrafts, saveDraft, storedDraft } from "./drafts";
import {
  runApprovalTurn,
  unresolvedApprovals,
  type ApprovalAnswer,
  type CoreSession,
  type PendingApproval,
} from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { transcriptModel } from "./model-options";
import { repliesAsViewer } from "./session-list";
import { appState } from "./shell";
import { impersonating } from "./shell-state";

export type ReadOnlySessionDeps = {
  slackOutbox: SlackOutbox;
  inPane: () => boolean;
  resolvingApprovals: Set<string>;
  loadApprovals: (sessionId: string) => Promise<PendingApproval[] | null>;
  onRedraw: () => void;
  onDelivery: (threadRef: string) => void;
  onScrollToBottom: () => void;
  onError: (message: string) => void;
};

export type ReadOnlySessionController = {
  active: () => boolean;
  session: () => CoreSession | null;
  slackReply: () => SlackReply | null;
  approvals: () => PendingApproval[];
  pendingSlackMessages: () => AgentMessage[];
  confirmSlackMessages: (messages: AgentMessage[]) => void;
  retrySlackMessage: (message: AgentMessage) => boolean;
  editableSlackMessage: (message: AgentMessage) => boolean;
  editSlackMessage: (message: AgentMessage) => void;
  returnFailedSlackReplies: () => void;
  consumeFollowSend: () => boolean;
  activate: (s: CoreSession, container: HTMLElement, sameSession: boolean, messages: AgentMessage[]) => void;
  refreshApprovals: () => Promise<void>;
  approve: (decision: ApprovalAnswer) => Promise<void> | null;
  clear: () => void;
};

export function createReadOnlySession(deps: ReadOnlySessionDeps): ReadOnlySessionController {
  let currentSession: CoreSession | null = null;
  let replyEl: SlackReply | null = null;
  let pendingApprovals: PendingApproval[] = [];
  let followSend = false;
  let generation = 0;

  function clear(): void {
    generation++;
    currentSession = null;
    replyEl = null;
    pendingApprovals = [];
  }

  function activate(s: CoreSession, container: HTMLElement, sameSession: boolean, messages: AgentMessage[]): void {
    generation++;
    currentSession = s;
    pendingApprovals = [];
    const priorReply = sameSession ? container.querySelector<SlackReply>("qm-slack-reply") : null;
    replyEl =
      repliesAsViewer(s) && !impersonating()
        ? (priorReply ?? (document.createElement("qm-slack-reply") as SlackReply))
        : null;
    if (replyEl) {
      replyEl.sessionId = s.id;
      replyEl.user = appState.me?.user ?? "";
      replyEl.compact = deps.inPane();
      const seen = new Map<string, string>();
      for (const m of messages) {
        const { speaker, speakerId } = m as { speaker?: string; speakerId?: string };
        if (speaker && speakerId && speakerId !== replyEl.user) seen.set(speakerId, speaker);
      }
      replyEl.participants = [...seen].map(([id, name]) => ({ id, name }));
      if (!priorReply)
        replyEl.addEventListener("slack-post", (event) => {
          deps.slackOutbox.post((event as CustomEvent<SlackPost>).detail, () => {
            followSend = true;
            deps.onDelivery(s.threadRef);
          });
          deps.onScrollToBottom();
        });
    }
    deps.slackOutbox.confirm(s.id, messages);
  }

  async function refreshApprovals(): Promise<void> {
    const s = currentSession;
    const gen = generation;
    if (!s) return;
    const own = await deps.loadApprovals(s.id);
    if (gen !== generation) return;
    pendingApprovals = own ?? [];
    deps.onRedraw();
  }

  function approve(decision: ApprovalAnswer): Promise<void> | null {
    const s = currentSession;
    const gen = generation;
    if (!s) return null;
    return (async () => {
      if (
        gen !== generation ||
        deps.resolvingApprovals.size ||
        !pendingApprovals.some((a) => a.requestId === decision.requestId)
      )
        return;
      deps.resolvingApprovals.add(decision.requestId);
      deps.onRedraw();
      let completed = false;
      try {
        await runApprovalTurn(new Agent({ initialState: { model: transcriptModel() } }), decision, undefined);
        completed = true;
      } catch (error) {
        if (gen === generation) deps.onError(errMessage(error, "Could not send the approval."));
      } finally {
        if (gen === generation) {
          deps.resolvingApprovals.delete(decision.requestId);
          await refreshApprovals();
          if (completed && gen === generation) deps.onDelivery(s.threadRef);
        }
      }
    })();
  }

  return {
    active: () => currentSession !== null,
    session: () => currentSession,
    slackReply: () => replyEl,
    approvals: () => {
      pendingApprovals = unresolvedApprovals(pendingApprovals);
      return pendingApprovals;
    },
    pendingSlackMessages: () => (currentSession ? deps.slackOutbox.pending(currentSession.id) : []),
    confirmSlackMessages: (messages) => {
      if (currentSession) deps.slackOutbox.confirm(currentSession.id, messages);
    },
    retrySlackMessage: (message) => {
      const held = deps.slackOutbox.retry(message);
      if (held) replyEl?.querySelector("textarea")?.focus();
      return held;
    },
    editableSlackMessage: (message) => Boolean(replyEl?.editable) && deps.slackOutbox.holds(message),
    editSlackMessage: (message) => {
      if (replyEl?.editable) replyEl.restore(deps.slackOutbox.take(message));
    },
    returnFailedSlackReplies: () => {
      for (const { sessionId, draft } of deps.slackOutbox.takeFailed().reverse()) {
        const key = slackDraftKey(sessionId);
        if (sessionId === currentSession?.id && replyEl?.editable) replyEl.restore(draft);
        else saveDraft(key, draftAhead(draft.text, storedDraft(key)));
      }
      flushDrafts();
    },
    consumeFollowSend: () => {
      const value = followSend;
      followSend = false;
      return value;
    },
    activate,
    refreshApprovals,
    approve,
    clear,
  };
}
