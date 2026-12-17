import { html, LitElement, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import type { Conversation } from "./conv-types";
import { disposeConversation, openThreadPane } from "./conversations";
import { appState, can } from "./shell-state";
import type { AssistantSidebarContext } from "./assistant-sidebar";
import { brandName } from "./brand-name";

class InboxChat extends LitElement {
  static properties = { context: { attribute: false } };
  declare context: AssistantSidebarContext;

  protected updated(): void {
    this.conversation?.redraw();
  }

  private element: HTMLElement | null = null;
  private conversation: Conversation | null = null;

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  render(): TemplateResult {
    return html`<div class="inbox-index-conversation" ${ref(this.bind)}></div>`;
  }

  private bind = (element: Element | undefined): void => {
    this.element = (element as HTMLElement | undefined) ?? null;
    if (this.element && !this.conversation) queueMicrotask(() => this.load());
  };

  private load(): void {
    const user = appState.me?.user;
    if (!user || !can("inbox") || !this.element || !this.isConnected || this.conversation) return;
    this.conversation = openThreadPane(
      `web:${user}:inbox`,
      {
        container: () => this.element,
        visible: () => this.isConnected && this.element?.isConnected === true,
        inbox: { context: () => this.context },
      },
      { placeholder: `Ask ${brandName()} about your inbox`, runtimeAccount: "company" },
      "Inbox",
    );
  }

  private release(): void {
    if (this.conversation) disposeConversation(this.conversation);
    this.conversation = null;
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.release();
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.updateComplete.then(() => this.load());
  }
}

if (!customElements.get("qm-inbox-chat")) customElements.define("qm-inbox-chat", InboxChat);

export function inboxChat(
  context: AssistantSidebarContext = { kind: "inbox", hasEmail: false, hasSlack: false, hasDrafts: false },
): TemplateResult {
  return html`<qm-inbox-chat
    .context=${context}
    class="inbox-index-chat"
    role="complementary"
    aria-label="Inbox assistant"
  ></qm-inbox-chat>`;
}
