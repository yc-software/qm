import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Attachment } from "@earendil-works/pi-web-ui";
import { errMessage } from "../../chassis/src/errors.ts";
import { flushDrafts, saveDraft, storedDraft } from "./drafts.ts";

export type SlackDraft = { text: string; staged: Attachment[] };

export const slackDraftKey = (sessionId: string): string => `slack-reply:${sessionId}`;

export type SlackPost = {
  sessionId: string;
  draft: SlackDraft;
  text: string;
  speaker: string;
  speakerId: string;
  send: () => Promise<string>;
};

type Outgoing = {
  post: SlackPost;
  onSent: () => void;
  ts?: string;
  message: AgentMessage & { sendFailure?: string };
};

export class SlackOutbox {
  private entries: Outgoing[] = [];
  private readonly inOrder = new Map<string, Promise<void>>();
  private readonly redraw: () => void;

  constructor(redraw: () => void) {
    this.redraw = redraw;
  }

  post(post: SlackPost, onSent: () => void): void {
    const { text, speaker, speakerId } = post;
    const message = { role: "user", content: text, timestamp: Date.now(), speaker, speakerId } as AgentMessage;
    const entry = { post, onSent, message };
    this.entries = [...this.entries, entry];
    this.deliver(entry);
  }

  private deliver(entry: Outgoing): void {
    delete entry.message.sendFailure;
    this.redraw();
    const earlier = this.inOrder.get(entry.post.sessionId) ?? Promise.resolve();
    this.inOrder.set(
      entry.post.sessionId,
      earlier.then(async () => {
        if (!this.entries.includes(entry)) return;
        try {
          entry.ts = await entry.post.send();
        } catch (error) {
          entry.message.sendFailure = errMessage(error, "Slack could not send your message.");
          return this.redraw();
        }
        entry.onSent();
      }),
    );
  }

  retry(message: AgentMessage): boolean {
    const entry = this.entries.find((candidate) => candidate.message === message);
    if (entry) this.deliver(entry);
    return Boolean(entry);
  }

  take(message: AgentMessage): SlackDraft | undefined {
    const entry = this.entries.find((candidate) => candidate.message === message);
    this.entries = this.entries.filter((candidate) => candidate !== entry);
    this.redraw();
    return entry?.post.draft;
  }

  confirm(sessionId: string, messages: readonly AgentMessage[]): void {
    const posted = new Set(messages.map((message) => (message as { ts?: string }).ts));
    this.entries = this.entries.filter(
      (entry) => entry.post.sessionId !== sessionId || !entry.ts || !posted.has(entry.ts),
    );
  }

  pending(sessionId: string): AgentMessage[] {
    return this.entries.filter((entry) => entry.post.sessionId === sessionId).map((entry) => entry.message);
  }

  holds(message: AgentMessage): boolean {
    return this.entries.some((entry) => entry.message === message);
  }

  sending(): boolean {
    return this.entries.some((entry) => !entry.ts && !entry.message.sendFailure);
  }

  saveFailedAsDrafts(): void {
    const failed = this.entries.filter((entry) => entry.message.sendFailure);
    for (const sessionId of new Set(failed.map((entry) => entry.post.sessionId))) {
      const key = slackDraftKey(sessionId);
      const texts = failed.filter((entry) => entry.post.sessionId === sessionId).map((entry) => entry.post.draft.text);
      saveDraft(key, [...texts, storedDraft(key)].filter(Boolean).join("\n"));
    }
    flushDrafts();
  }
}
