import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Attachment } from "@earendil-works/pi-web-ui";
import { errMessage } from "../../chassis/src/errors.ts";

export type SlackDraft = { text: string; staged: Attachment[] };

export type SlackPost = {
  sessionId: string;
  draft: SlackDraft;
  text: string;
  speaker: string;
  speakerId: string;
  send: () => Promise<string | undefined>;
};

type Outgoing = {
  post: SlackPost;
  onSent: () => void;
  sent: boolean;
  ts?: string;
  placed?: boolean;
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
    const { text, speaker, speakerId, draft } = post;
    const row = { content: text, timestamp: Date.now(), speaker, speakerId };
    const message = (
      draft.staged.length
        ? { ...row, role: "user-with-attachments", attachments: draft.staged }
        : { ...row, role: "user" }
    ) as AgentMessage;
    const entry = { post, onSent, sent: false, message };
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
          entry.sent = true;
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
    const posted = new Map(messages.map((message) => [(message as { ts?: string }).ts, message]));
    this.entries = this.entries.filter((entry) => {
      if (entry.post.sessionId !== sessionId || !entry.sent) return true;
      const row = entry.ts ? (posted.get(entry.ts) as { attachments?: Attachment[] } | undefined) : undefined;
      if (!row) return Boolean(entry.ts);
      const files = entry.post.draft.staged;
      if (!files.length || (row.attachments?.length && row.attachments !== files)) return false;
      Object.assign(row, { role: "user-with-attachments", attachments: files });
      return (entry.placed = true);
    });
  }

  pending(sessionId: string): AgentMessage[] {
    return this.entries
      .filter((entry) => entry.post.sessionId === sessionId && !entry.placed)
      .map((entry) => entry.message);
  }

  holds(message: AgentMessage): boolean {
    return this.entries.some((entry) => entry.message === message);
  }

  unsent(): boolean {
    return this.entries.some((entry) => !entry.sent);
  }
}
