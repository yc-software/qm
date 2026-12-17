import "@mariozechner/mini-lit/dist/CopyButton.js";
import type { CopyButton } from "@mariozechner/mini-lit/dist/CopyButton.js";
import { LitElement, html, nothing, type PropertyValues } from "lit";
import { live } from "lit/directives/live.js";
import { Check, Pencil } from "lucide";
import { icon } from "./icons.ts";
import { attachTooltip, hideTooltip } from "./tooltip.ts";

export interface DraftChange {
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
    sendable: { type: Boolean },
    busy: { type: Boolean },
    edited: { state: true },
    sending: { state: true },
    failure: { state: true },
  };

  declare text: string;
  declare to: string;
  declare sent: boolean;
  declare index: number;
  declare editable: boolean;
  declare sendable: boolean;
  declare busy: boolean;
  declare edited: string | null;
  declare sending: boolean;
  declare failure: string;

  constructor() {
    super();
    this.text = "";
    this.to = "";
    this.sent = false;
    this.index = -1;
    this.editable = false;
    this.sendable = false;
    this.busy = false;
    this.edited = null;
    this.sending = false;
    this.failure = "";
    this.addEventListener("focusout", (event) => {
      if (!(event.relatedTarget instanceof Node && this.contains(event.relatedTarget))) this.announce(false);
    });
  }

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  get saved(): string {
    return withoutTrailingLines(this.text);
  }

  settle(failure = ""): void {
    this.sending = false;
    this.failure = failure;
  }

  private announce(send: boolean): void {
    const text = withoutTrailingLines(this.edited ?? this.saved);
    if (!this.editable || this.sending || !text.trim() || (send && this.busy)) return;
    if (!send && text === this.saved) {
      this.edited = null;
      return;
    }
    this.sending = send;
    this.failure = "";
    this.dispatchEvent(
      new window.CustomEvent<DraftChange>("qm-draft-change", {
        bubbles: true,
        detail: { text, send },
      }),
    );
  }

  protected willUpdate(changed: PropertyValues): void {
    if (this.sent) this.settle();
    const landed = changed.has("text") && this.edited !== null && withoutTrailingLines(this.edited) === this.saved;
    if (this.sent || landed) this.edited = null;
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
    this.failure = "";
  }

  private keyed(event: KeyboardEvent): void {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !this.sendable) return;
    event.preventDefault();
    this.announce(true);
  }

  private edit(): void {
    const field = this.querySelector("textarea");
    if (!field) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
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
          ${
            open && !this.sending
              ? html`<button type="button" class="draft-card-action draft-card-pencil" @click=${this.edit}>
                  ${icon(Pencil, 13)}Edit
                </button>`
              : nothing
          }
          <copy-button .text=${text} title=""></copy-button>
          ${
            open && this.sendable
              ? html`<button
                  type="button"
                  class="draft-card-action draft-card-send"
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
      }
      ${this.failure ? html`<div class="draft-card-failure" role="alert">${this.failure}</div>` : nothing}`;
  }
}

if (!customElements.get("qm-draft")) customElements.define("qm-draft", DraftCard);
