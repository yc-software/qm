import "./app-chat.css";
import { html, LitElement, type PropertyValues, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { ChevronDown, MessageSquare } from "lucide";
import { swallowAs } from "../../chassis/src/errors";
import { appSlug, appTitle, type AppView } from "./app-view";
import { api } from "./core-bridge";
import type { Conversation } from "./conv-types";
import { disposeConversation, escapePane, openThreadPane } from "./conversations";
import { icon } from "./icons";
import { appState } from "./shell-state";
import { tip } from "./tooltip";
import { brandName, workingWave } from "./ui";

const OPEN_KEY = "web-ui:app-chat-open:";

function storedOpen(appId: string): boolean {
  try {
    return localStorage.getItem(OPEN_KEY + appId) === "1";
  } catch {
    return false;
  }
}

function storeOpen(appId: string, open: boolean): void {
  try {
    localStorage.setItem(OPEN_KEY + appId, open ? "1" : "0");
  } catch {
    void 0;
  }
}

class AppChat extends LitElement {
  static properties = {
    app: { attribute: false },
    onAppChanged: { attribute: false },
    open: { state: true },
    working: { state: true },
  };
  declare app: AppView;
  declare onAppChanged: () => void;
  declare open: boolean;
  declare working: boolean;

  private element: HTMLElement | null = null;
  private conversation: Conversation | null = null;
  private served: string | null = null;
  private checks = 0;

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
    this.open = storedOpen(this.app.id);
  }

  protected updated(): void {
    if (!this.open) return;
    if (this.conversation) this.conversation.redraw();
    else this.load();
  }

  render(): TemplateResult {
    const label = `Chat with ${brandName()} about this app`;
    return html`<button
        class="app-chat-launcher"
        type="button"
        aria-expanded="false"
        aria-label=${label}
        ?hidden=${this.open}
        ${tip(label)}
        @click=${() => this.setOpen(true)}
      >
        ${this.working ? workingWave() : icon(MessageSquare, 15)}<span>Chat</span>
      </button>
      <aside
        class="app-chat-panel"
        aria-label=${label}
        ?hidden=${!this.open}
        @keydown=${(event: KeyboardEvent) => escapePane(event, this.conversation, () => this.setOpen(false))}
      >
        <header class="app-chat-head">
          <span class="app-chat-title" dir="auto">${brandName()} · ${appTitle(this.app)}</span>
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

  private setOpen(open: boolean): void {
    this.open = open;
    storeOpen(this.app.id, open);
    void this.updateComplete.then(() => {
      if (!open) return this.querySelector<HTMLElement>(".app-chat-launcher")?.focus();
      this.conversation?.catchUp();
      this.conversation?.composer.focusComposerEnd();
    });
  }

  private load(): void {
    const user = appState.me?.user;
    if (!user || !this.element || this.conversation) return;
    this.conversation = openThreadPane(`web:${user}:app-edit:${appSlug(this.app)}`, {
      container: () => this.element,
      visible: () => this.open && this.isConnected,
      onState: (state) => {
        this.working = state.working;
      },
      onToolFinished: () => void this.checkApp(),
    });
    void this.checkApp();
  }

  private async checkApp(): Promise<void> {
    const check = ++this.checks;
    const { app } = await api<{ app: { served?: unknown } | null }>(
      `/api/apps/${encodeURIComponent(this.app.id)}`,
    ).catch(swallowAs("web-ui: app chat version check", { app: null }));
    if (!app || check !== this.checks) return;
    const served = JSON.stringify(app.served);
    if (this.served !== null && this.served !== served) this.onAppChanged();
    this.served = served;
  }

  private release(): void {
    this.checks++;
    this.served = null;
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

export function appChat(app: AppView, onAppChanged: () => void): TemplateResult {
  return html`<qm-app-chat .app=${app} .onAppChanged=${onAppChanged}></qm-app-chat>`;
}
