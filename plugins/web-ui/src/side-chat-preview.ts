import { cachedTranscript, refreshCachedTranscript, storeTranscript } from "./transcript-cache";
import { fetchTranscript, itemsToMessages, messageText, type AssistantWork, type CoreSession } from "./core-bridge";
import { messageWorkTimeline } from "./timeline";
import { retractedReason } from "./items";
import { withoutSideChatExcerpt } from "./side-chat-excerpt";
import { reportHandledError } from "./browser-errors";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

const NOTE = {
  loading: "Loading…",
  ready: "No reply.",
  failed: "Could not load preview. Open the side chat to retry.",
};

type Preview = { text: string; question: string; state: keyof typeof NOTE };

function lastExchange(session: CoreSession, messages: readonly AgentMessage[]) {
  const start = messages.findLastIndex((message) => {
    const { role, opener } = message as { role?: string; opener?: boolean };
    return (role === "user" || role === "user-with-attachments") && !opener;
  });
  const answers = messages.slice(start + 1).filter((message): message is AssistantWork => message.role === "assistant");
  const replies = answers.map(messageText).filter(Boolean);
  const work = answers.at(-1)?.work;
  if (!replies.length && work)
    replies.push(
      ...messageWorkTimeline(work, "").flatMap((part) =>
        part.kind === "text" && !retractedReason(part.item) ? [part.item.text!] : [],
      ),
    );
  return {
    question: start < 0 ? "" : withoutSideChatExcerpt(messageText(messages[start]!), session.sideChat?.quote).trim(),
    text: replies.join("\n\n"),
  };
}

export function createSideChatPreviews(redraw: () => void, creating: () => boolean) {
  const previews = new Map<string, Preview>();
  let frame: number | null = null;
  let generation = 0;
  return {
    has: (id: string) => previews.has(id),
    question: (id: string) => previews.get(id)?.question ?? "",
    text(chat: CoreSession) {
      const preview = previews.get(chat.id);
      const state = preview?.state ?? "loading";
      return preview?.text || (chat.working && state !== "failed" ? "" : NOTE[state]);
    },
    async load(session: CoreSession) {
      const current = generation;
      const preview = { ...(previews.get(session.id) ?? { text: "", question: "", state: "loading" as const }) };
      previews.set(session.id, preview);
      const stale = () => generation !== current || previews.get(session.id) !== preview;
      try {
        const page = await fetchTranscript(session.id, { tailTurns: 1 });
        if (stale()) return;
        if (!creating() && !cachedTranscript(session.id)) storeTranscript(session.id, page);
        else refreshCachedTranscript(session.id);
        const { question, text } = lastExchange(
          session,
          itemsToMessages(page.items.filter((item) => item.seq > (session.forkBoundarySeq ?? -1))),
        );
        preview.question = question || preview.question;
        preview.text = text;
        preview.state = "ready";
      } catch (cause) {
        reportHandledError("web:side_chat_preview", cause);
        if (stale()) return;
        preview.text = "";
        preview.state = "failed";
      }
      frame ??= window.requestAnimationFrame(() => {
        frame = null;
        if (generation === current) redraw();
      });
    },
    settle(session: CoreSession, messages: readonly AgentMessage[]) {
      const { question, text } = lastExchange(session, messages);
      if (!question && !text) return;
      const earlier = previews.get(session.id);
      previews.set(
        session.id,
        text
          ? { text, question: question || earlier?.question || "", state: "ready" }
          : { text: earlier?.text ?? "", question: earlier?.question || question, state: earlier?.state ?? "loading" },
      );
    },
    reset() {
      generation++;
      previews.clear();
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
    },
  };
}
