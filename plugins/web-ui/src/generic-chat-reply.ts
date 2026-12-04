import { LitElement, html, nothing } from "lit";
import { ArrowUp } from "lucide";
import { api } from "./core-bridge";
import { composerInput, imeComposing, resizeComposerInput } from "./composer-input";
import { avatarTpl } from "./ui";
import { icon } from "./icons";
import { errMessage } from "../../chassis/src/errors";
import { reportHandledError } from "./browser-errors";
import "./slack-reply.css";

export class GenericChatReply extends LitElement {
  static properties = {
    sessionId: {},
    user: {},
    label: {},
    text: { state: true },
    sending: { state: true },
    error: { state: true },
  };
  sessionId = "";
  user = "";
  label = "";
  private text = "";
  private sending = false;
  private error = "";

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  private storageKey(): string {
    return `generic-chat-reply:${this.user}:${this.sessionId}`;
  }

  protected firstUpdated(): void {
    try {
      const saved = JSON.parse(localStorage.getItem(this.storageKey()) ?? "null");
      if (typeof saved?.text === "string") this.text = saved.text;
    } catch (error) {
      reportHandledError("web:generic_chat_reply_draft", error);
    }
  }

  protected updated(): void {
    const input = this.querySelector("textarea");
    if (input) resizeComposerInput(input, 32);
  }

  private submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (this.sending || !this.text.trim()) return;
    const text = this.text;
    let id: string;
    try {
      const previous = JSON.parse(localStorage.getItem(this.storageKey()) ?? "null");
      id = previous?.text === text && typeof previous.id === "string" ? previous.id : crypto.randomUUID();
      localStorage.setItem(this.storageKey(), JSON.stringify({ id, text }));
    } catch (error) {
      reportHandledError("web:generic_chat_reply_draft", error);
      this.error = "Could not save your message for retry. Please check your browser storage.";
      return;
    }
    this.error = "";
    this.sending = true;
    this.dispatchEvent(
      new CustomEvent("reply-sending", {
        bubbles: true,
        detail: { id, sessionId: this.sessionId, text, speaker: this.user, speakerId: this.user },
      }),
    );
    try {
      const result = await api<{ sent: boolean; ts: string }>("/api/generic-chat/reply", {
        method: "POST",
        body: JSON.stringify({ sessionId: this.sessionId, text, clientMessageId: id }),
      });
      if (!result.sent) throw new Error("Could not send your message. Please try again.");
      try {
        localStorage.removeItem(this.storageKey());
      } catch (error) {
        reportHandledError("web:generic_chat_reply_draft_clear", error);
      }
      this.text = "";
      this.dispatchEvent(new CustomEvent("reply-sent", { bubbles: true, detail: { id, ts: result.ts } }));
    } catch (error) {
      reportHandledError("web:generic_chat_reply", error);
      this.error = errMessage(error, "Could not send your message. Please try again.");
      this.dispatchEvent(new CustomEvent("reply-failed", { bubbles: true, detail: { id } }));
    } finally {
      this.sending = false;
      await this.updateComplete;
      this.querySelector("textarea")?.focus();
    }
  };

  protected render() {
    return html`<div class="slack-reply-box">
      <form class="slack-reply-pill" @submit=${this.submit}>
        ${avatarTpl({ key: this.user, name: this.user })}
        ${composerInput({
          value: this.text,
          placeholder: "Message…",
          label: `Reply in ${this.label}`,
          disabled: this.sending,
          onInput: (event) => {
            this.text = (event.target as HTMLTextAreaElement).value;
          },
          onKeydown: (event) => {
            if (event.key === "Enter" && !event.shiftKey && !imeComposing(event)) void this.submit(event);
          },
        })}
        <div class="slack-reply-actions">
          <button
            class="send-btn"
            type="submit"
            aria-label="Send message"
            ?disabled=${this.sending || !this.text.trim()}
          >
            ${icon(ArrowUp, 16)}
          </button>
        </div>
        ${this.error ? html`<div class="composer-error" role="alert">${this.error}</div>` : nothing}
      </form>
    </div>`;
  }
}
if (!customElements.get("qm-generic-chat-reply")) customElements.define("qm-generic-chat-reply", GenericChatReply);
