import "@mariozechner/mini-lit/dist/CopyButton.js";
import type { CopyButton } from "@mariozechner/mini-lit/dist/CopyButton.js";
import { LitElement, html, nothing, type PropertyValues } from "lit";
import { live } from "lit/directives/live.js";
import { Check } from "lucide";
import { icon } from "./icons.ts";
import { attachTooltip, hideTooltip } from "./tooltip.ts";

export interface DraftChange {
  index: number;
  base: string;
  text: string;
  send: boolean;
}

const withoutTrailingLines = (text: string): string => text.replace(/\n+$/, "");

export class DraftCard extends LitElement {
  static properties = {
    text: {},
    to: {},
    sent: { type: Boolean },
    index: { type: Number },
    editable: { type: Boolean },
    busy: { type: Boolean },
    edited: { state: true },
    sending: { state: true },
  };

  declare text: string;
  declare to: string;
  declare sent: boolean;
  declare index: number;
  declare editable: boolean;
  declare busy: boolean;
  declare edited: string | null;
  declare sending: boolean;

  constructor() {
    super();
    this.text = "";
    this.to = "";
    this.sent = false;
    this.index = -1;
    this.editable = false;
    this.busy = false;
    this.edited = null;
    this.sending = false;
    this.addEventListener("focusout", (event) => {
      if (!(event.relatedTarget instanceof Node && this.contains(event.relatedTarget))) this.announce(false);
    });
  }

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  private get saved(): string {
    return withoutTrailingLines(this.text);
  }

  private announce(send: boolean): void {
    const text = withoutTrailingLines(this.edited ?? this.saved);
    if (!this.editable || this.sending || !text.trim() || (send ? this.busy : text === this.saved)) return;
    this.sending = send;
    this.dispatchEvent(
      new window.CustomEvent<DraftChange>("qm-draft-change", {
        bubbles: true,
        detail: { index: this.index, base: this.saved, text, send },
      }),
    );
  }

  protected willUpdate(changed: PropertyValues): void {
    if (this.sent) this.sending = false;
    if (this.sent || (changed.has("text") && !this.matches(":focus-within"))) this.edited = null;
  }

  protected async updated(): Promise<void> {
    const copy = this.querySelector<CopyButton>("copy-button");
    await copy?.updateComplete;
    const button = copy?.querySelector("button");
    if (!this.isConnected || !button) return;
    button.setAttribute("aria-label", "Copy draft");
    attachTooltip(button, "Copy draft");
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    const button = this.querySelector("copy-button button");
    if (button) hideTooltip(button);
  }

  private typed(event: Event): void {
    this.edited = (event.target as HTMLTextAreaElement).value;
  }

  private keyed(event: KeyboardEvent): void {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !this.to) return;
    event.preventDefault();
    this.announce(true);
  }

  render() {
    const text = this.edited ?? this.saved;
    const open = this.editable && !this.sent;
    return html`<div class="draft-card-header">
        <span class="draft-card-label"
          >${this.sent ? html`${icon(Check, 13)}Sent` : "Draft"}${
            this.to ? html` <span class="draft-card-to">to ${this.to}</span>` : nothing
          }</span
        >
        <span class="draft-card-actions">
          <copy-button .text=${text} title=""></copy-button>
          ${
            open && this.to
              ? html`<button
                  type="button"
                  class="draft-card-send"
                  ?disabled=${this.busy || this.sending || !text.trim()}
                  @click=${() => this.announce(true)}
                >
                  ${this.sending ? "Sending…" : "Send"}
                </button>`
              : nothing
          }
        </span>
      </div>
      ${
        open && !this.sending
          ? html`<div class="draft-card-edit">
              <div class="draft-card-body" aria-hidden="true">${`${text}\u200b`}</div>
              <textarea
                class="draft-card-body"
                rows="1"
                aria-label="Draft text"
                .value=${live(text)}
                @input=${this.typed}
                @keydown=${this.keyed}
              ></textarea>
            </div>`
          : html`<div class="draft-card-body">${text}</div>`
      }`;
  }
}

if (!customElements.get("qm-draft")) customElements.define("qm-draft", DraftCard);
