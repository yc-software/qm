import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { errMessage } from "../../chassis/src/errors.ts";

export type SlackPost = {
  sessionId: string;
  draft: string;
  text: string;
  speaker: string;
  speakerId: string;
  send: () => Promise<string | undefined>;
};

type Outgoing = {
  post: SlackPost;
  sent: () => void;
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

  post(post: SlackPost, sent: () => void): void {
    const { text, speaker, speakerId } = post;
    const message = { role: "user", content: text, timestamp: Date.now(), speaker, speakerId } as AgentMessage;
    const entry = { post, sent, message };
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
          entry.sent();
        } catch (error) {
          entry.message.sendFailure = errMessage(error, "Slack could not send your message.");
          this.redraw();
        }
      }),
    );
  }

  retry(message: AgentMessage): boolean {
    const entry = this.entries.find((candidate) => candidate.message === message);
    if (entry) this.deliver(entry);
    return Boolean(entry);
  }

  take(message: AgentMessage): string | undefined {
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
}
