import "./app-chat.css";
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { ChevronDown, MessageSquare } from "lucide";
import { appEditThreadRef } from "../../chassis/src/app-edit";
import { appSlug, type AppView } from "./app-view";
import type { Conversation } from "./conv-types";
import { disposeConversation, escapePane, openThreadPane } from "./conversations";
import { icon } from "./icons";
import { storedFlag, storeFlag } from "./sessions";
import { appState } from "./shell-state";
import { hideTooltip, tip } from "./tooltip";
import { brandName, workingWave } from "./ui";

const OPEN_KEY = "web-ui:app-chat-open:";

class AppChat extends LitElement {
  static properties = {
    app: { attribute: false },
    checkApp: { attribute: false },
    onState: { attribute: false },
    open: { state: true },
    working: { state: true },
  };
  declare app: AppView;
  declare checkApp: () => void;
  declare onState: (open: boolean, working: boolean) => void;
  declare open: boolean;
  declare working: boolean;

  private element: HTMLElement | null = null;
  private conversation: Conversation | null = null;

  constructor() {
    super();
    this.open = false;
    this.working = false;
  }

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  protected willUpdate(changed: PropertyValues<this>): void {
    if (!changed.has("app") || changed.get("app")?.id === this.app.id) return;
    this.release();
    this.open = storedFlag(OPEN_KEY + this.app.id);
  }

  protected updated(changed: PropertyValues<this>): void {
    if (this.open) this.load();
    if (changed.has("open") || changed.has("working")) this.onState(this.open, this.working);
  }

  render(): TemplateResult {
    const label = chatLabel();
    return html`${appChatButton({
        cls: "btn app-chat-launcher",
        open: this.open,
        working: this.working,
        hidden: this.open,
        text: "Chat",
        press: () => this.setOpen(true),
      })}
      <aside
        class="app-chat-panel"
        aria-label=${label}
        ?hidden=${!this.open}
        @keydown=${(event: KeyboardEvent) => escapePane(event, this.conversation, () => this.setOpen(false))}
      >
        <header class="app-chat-head">
          <span class="app-chat-title">Chat</span>
          <button
            class="icon-btn subtle compact"
            type="button"
            aria-expanded="true"
            aria-label="Collapse chat"
            ${tip("Collapse chat")}
            @click=${() => this.setOpen(false)}
          >
            ${icon(ChevronDown, 16)}
          </button>
        </header>
        <div class="app-chat-conversation" ${ref(this.bind)}></div>
      </aside>`;
  }

  private bind = (element: Element | undefined): void => {
    this.element = (element as HTMLElement | undefined) ?? null;
  };

  toggle(): void {
    this.setOpen(!this.open);
  }

  private setOpen(open: boolean): void {
    this.open = open;
    storeFlag(OPEN_KEY + this.app.id, open);
    void this.updateComplete.then(() => {
      if (!open) {
        this.querySelector<HTMLElement>(".app-chat-launcher")?.focus();
        return hideTooltip();
      }
      this.conversation?.scrollToBottom();
      this.conversation?.composer.focusComposerEnd();
    });
  }

  private load(): void {
    const user = appState.me?.user;
    if (!user || !this.element || !this.isConnected || this.conversation) return;
    this.conversation = openThreadPane(appEditThreadRef(user, appSlug(this.app)), {
      container: () => this.element,
      visible: () => this.isConnected,
      onState: (state) => {
        this.working = state.working;
      },
      onToolFinished: () => this.checkApp(),
    });
    this.checkApp();
  }

  private release(): void {
    this.working = false;
    if (this.conversation) disposeConversation(this.conversation);
    this.conversation = null;
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.release();
  }
}

if (!customElements.get("qm-app-chat")) customElements.define("qm-app-chat", AppChat);

const chatLabel = (): string => `Chat with ${brandName()} about this app`;

export function appChatButton(opts: {
  cls: string;
  open: boolean;
  working: boolean;
  press: () => void;
  hidden?: boolean;
  text?: string;
}): TemplateResult {
  const label = chatLabel();
  return html`<button
    class=${opts.cls}
    type="button"
    aria-expanded=${opts.open}
    aria-label=${label}
    ?hidden=${opts.hidden ?? false}
    ${tip(label)}
    @click=${opts.press}
  >
    ${opts.working ? workingWave() : icon(MessageSquare, 15)}${opts.text ? html`<span>${opts.text}</span>` : nothing}
  </button>`;
}

export function toggleAppChat(within: ParentNode): void {
  within.querySelector<AppChat>("qm-app-chat")?.toggle();
}

export function appChat(
  app: AppView,
  checkApp: () => void,
  onState: (open: boolean, working: boolean) => void,
): TemplateResult {
  return html`<qm-app-chat .app=${app} .checkApp=${checkApp} .onState=${onState}></qm-app-chat>`;
}
