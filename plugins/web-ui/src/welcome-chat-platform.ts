import { LitElement, html, nothing } from "lit";
import { errMessage } from "../../chassis/src/errors";
import { api } from "./core-bridge";

export class WelcomeChatPlatform extends LitElement {
  static properties = {
    company: {},
    open: { state: true },
    busy: { state: true },
    sent: { state: true },
    error: { state: true },
  };
  declare company: string;
  private open = false;
  private busy = false;
  private sent = "";
  private error = "";

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  private async toggle(): Promise<void> {
    this.open = !this.open;
    await this.updateComplete;
    this.querySelector("input")?.focus();
  }

  private async send(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const input = this.querySelector("input")!;
    const platform = input.value.trim();
    if (!platform || this.busy) return input.focus();
    this.busy = true;
    this.error = "";
    try {
      await api("/api/chat-platform-requests", { method: "POST", body: JSON.stringify({ platform }) });
      this.sent = platform;
    } catch (error) {
      this.error = errMessage(error, "Couldn’t send that. Please try again.");
    } finally {
      this.busy = false;
    }
  }

  protected render() {
    return html`<div class="welcome-noslack">
        <button
          type="button"
          class="welcome-more-ideas"
          aria-expanded=${this.open ? "true" : "false"}
          @click=${() => void this.toggle()}
        >
          Not on Slack?
        </button>
      </div>
      ${
        this.open
          ? html`<div class="welcome-noslack-panel">
              ${
                this.sent
                  ? html`<p role="status">Thanks. We’ll let you know when QM works in ${this.sent}.</p>`
                  : html`<form @submit=${(event: SubmitEvent) => void this.send(event)}>
                      <label for="welcome-noslack-input"
                        >It’s important to us that QM can work right alongside your team. Where does ${this.company}
                        work together?</label
                      >
                      <div class="welcome-noslack-row">
                        <input
                          id="welcome-noslack-input"
                          name="platform"
                          autocomplete="off"
                          placeholder="Discord, iMessage, WhatsApp, other…"
                        />
                        <button class="btn primary" type="submit" ?disabled=${this.busy}>Send</button>
                      </div>
                      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
                    </form>`
              }
            </div>`
          : nothing
      }`;
  }
}

if (!customElements.get("qm-welcome-chat-platform"))
  customElements.define("qm-welcome-chat-platform", WelcomeChatPlatform);
