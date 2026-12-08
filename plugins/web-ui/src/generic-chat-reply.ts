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
  onSent?: () => void;
  private text = "";
  private pending?: { text: string; clientMessageId: string };
  private sending = false;
  private error = "";

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  protected updated(): void {
    const input = this.querySelector("textarea");
    if (input) resizeComposerInput(input, 32);
  }

  private submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (this.sending || !this.text.trim()) return;
    if (this.pending?.text !== this.text) this.pending = { text: this.text, clientMessageId: crypto.randomUUID() };
    this.error = "";
    this.sending = true;
    try {
      const result = await api<{ sent: boolean }>("/api/generic-chat/reply", {
        method: "POST",
        body: JSON.stringify({ sessionId: this.sessionId, ...this.pending }),
      });
      if (!result.sent) throw new Error("Could not send your message. Please try again.");
      this.pending = undefined;
      this.text = "";
    } catch (error) {
      reportHandledError("web:generic_chat_reply", error);
      this.error = errMessage(error, "Could not send your message. Please try again.");
      return;
    } finally {
      this.sending = false;
      await this.updateComplete;
      this.querySelector("textarea")?.focus();
    }
    this.onSent?.();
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
