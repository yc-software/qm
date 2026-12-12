import "./app-chat.css";
import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from "lit";
import { classMap } from "lit/directives/class-map.js";
import { ref } from "lit/directives/ref.js";
import { styleMap } from "lit/directives/style-map.js";
import { ChevronDown, MessageSquare, SquareArrowDownRight } from "lucide";
import { appEditThreadRef } from "../../chassis/src/app-edit";
import { appSlug, type AppView } from "./app-view";
import type { Conversation } from "./conv-types";
import { disposeConversation, escapePane, openThreadPane } from "./conversations";
import { icon } from "./icons";
import { storedFlag, storeFlag } from "./sessions";
import { appState } from "./shell-state";
import { tip } from "./tooltip";
import { brandName, workingWave } from "./ui";
import { reducedMotion } from "./viewer-shell";
import {
  box,
  clamp,
  DOCKED,
  dockIn,
  follow,
  glide,
  grow,
  HANDLES,
  pillCorner,
  resized,
  shrink,
  snapFor,
  storedFrame,
  storeFrame,
  type Frame,
  type Rect,
  type Snap,
} from "./app-chat-frame";

const OPEN_KEY = "web-ui:app-chat-open:";
const ignore = (): void => undefined;

class AppChat extends LitElement {
  static properties = {
    app: { attribute: false },
    checkApp: { attribute: false },
    onState: { attribute: false },
    open: { state: true },
    working: { state: true },
    frame: { state: true },
    snap: { state: true },
    lifted: { state: true },
    closing: { state: true },
  };
  declare app: AppView;
  declare checkApp: () => void;
  declare onState: (open: boolean, working: boolean) => void;
  declare open: boolean;
  declare working: boolean;
  declare frame: Frame;
  declare snap: Snap | null;
  declare lifted: boolean;
  declare closing: boolean;

  private element: HTMLElement | null = null;
  private conversation: Conversation | null = null;

  constructor() {
    super();
    this.open = false;
    this.working = false;
    this.frame = DOCKED;
    this.snap = null;
    this.lifted = false;
    this.closing = false;
  }

  protected createRenderRoot(): HTMLElement {
    return this;
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("resize", this.reflow);
  }

  private reflow = (): void => this.requestUpdate();

  protected willUpdate(changed: PropertyValues<this>): void {
    if (!changed.has("app") || changed.get("app")?.id === this.app.id) return;
    this.release();
    this.open = storedFlag(OPEN_KEY + this.app.id);
    this.frame = storedFrame(this.app.id);
  }

  protected updated(changed: PropertyValues<this>): void {
    if (this.open) this.load();
    if (changed.has("open") || changed.has("working")) this.onState(this.open, this.working);
  }

  render(): TemplateResult {
    const label = chatLabel();
    const { docked } = this.frame;
    const floating = docked ? null : clamp(this.frame);
    return html`${appChatButton({
        cls: `btn app-chat-launcher${floating ? " floating" : ""}${this.closing ? " arriving" : ""}`,
        open: this.open,
        working: this.working,
        hidden: this.open,
        text: "Chat",
        style: floating ? pillCorner(floating) : {},
        press: () => this.setOpen(true),
      })}
      <div class="app-chat-morph" ?hidden=${!this.closing}></div>
      ${this.snap ? html`<div class="app-chat-snap" style=${styleMap(box(this.snap.rect))}></div>` : nothing}
      <aside
        class=${classMap({ "app-chat-panel": true, floating: !docked, lifted: this.lifted, closing: this.closing })}
        style=${styleMap(floating ? box(floating) : { width: `min(${this.frame.w}px, 100%)`, height: `min(${this.frame.h}px, 100%)` })}
        aria-label=${label}
        ?hidden=${!this.open && !this.closing}
        @keydown=${(event: KeyboardEvent) => escapePane(event, this.conversation, () => this.setOpen(false))}
      >
        <header class="app-chat-head" @pointerdown=${this.drag} @dblclick=${this.dockFrom}>
          <span class="app-chat-title">Chat</span>
          ${
            docked
              ? nothing
              : html`<button
                  class="icon-btn subtle compact"
                  type="button"
                  aria-label="Dock chat"
                  ${tip("Dock chat")}
                  @click=${this.dock}
                >
                  ${icon(SquareArrowDownRight, 15)}
                </button>`
          }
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
        ${HANDLES.map(
          (edge) =>
            html`<div
              class="app-chat-resize ${edge}"
              @pointerdown=${(event: PointerEvent) => this.resize(event, edge)}
            ></div>`,
        )}
      </aside>`;
  }

  private get panel(): HTMLElement | null {
    return this.querySelector(".app-chat-panel");
  }

  private get launcher(): HTMLElement | null {
    return this.querySelector(".app-chat-launcher");
  }

  private dockArea(): Rect {
    const area = this.getBoundingClientRect();
    const pad = getComputedStyle(this);
    const x = area.left + parseFloat(pad.paddingLeft);
    const y = area.top + parseFloat(pad.paddingTop);
    return {
      x,
      y,
      w: area.right - parseFloat(pad.paddingRight) - x,
      h: area.bottom - parseFloat(pad.paddingBottom) - y,
    };
  }

  private rect(area = this.dockArea()): Rect {
    return this.frame.docked ? dockIn(area, this.frame) : clamp(this.frame);
  }

  private settle(frame: Frame, moves: boolean): void {
    const from = this.rect();
    this.frame = frame;
    storeFrame(this.app.id, frame);
    if (moves) void this.updateComplete.then(() => this.open && glide(this.panel, from, this.rect()));
  }

  private dock = (): void => this.settle({ ...this.frame, docked: true }, true);

  private dockFrom = (event: MouseEvent): void => {
    if (!(event.target as Element).closest("button")) this.dock();
  };

  private drag = (event: PointerEvent): void => {
    if ((event.target as Element).closest("button")) return;
    this.stopMotion();
    const area = this.dockArea();
    const start = this.rect(area);
    let moved = false;
    follow(
      event,
      (move) => {
        const dx = move.clientX - event.clientX;
        const dy = move.clientY - event.clientY;
        if (!moved && Math.hypot(dx, dy) < 3) return;
        moved = true;
        this.lifted = true;
        this.frame = { ...clamp({ ...start, x: start.x + dx, y: start.y + dy }), docked: false };
        this.snap = snapFor(this.frame, dockIn(area, this.frame));
      },
      () => {
        const snap = this.snap;
        this.lifted = false;
        this.snap = null;
        if (!moved) return;
        if (snap?.docked) this.settle({ ...start, docked: true }, true);
        else this.settle({ ...(snap?.rect ?? this.frame), docked: false }, Boolean(snap));
      },
    );
  };

  private resize(event: PointerEvent, edge: string): void {
    this.stopMotion();
    const area = this.dockArea();
    const start = this.rect(area);
    const docked = this.frame.docked && !edge.includes("e") && !edge.includes("s");
    follow(
      event,
      (move) => {
        const next = resized(start, edge, move.clientX - event.clientX, move.clientY - event.clientY);
        const dock = dockIn(area, next);
        this.lifted = true;
        this.frame = { ...next, docked: docked && dock.w === next.w && dock.h === next.h };
      },
      () => {
        this.lifted = false;
        storeFrame(this.app.id, this.frame);
      },
    );
  }

  private stopMotion(): void {
    for (const element of [this.panel, this.launcher, this.querySelector(".app-chat-morph")])
      for (const animation of element?.getAnimations() ?? []) animation.cancel();
    this.closing = false;
  }

  private bind = (element: Element | undefined): void => {
    this.element = (element as HTMLElement | undefined) ?? null;
  };

  toggle(): void {
    this.setOpen(!this.open);
  }

  private setOpen(open: boolean): void {
    const source = this.launcher?.getBoundingClientRect();
    this.stopMotion();
    this.open = open;
    this.closing = !open && !reducedMotion();
    storeFlag(OPEN_KEY + this.app.id, open);
    void this.updateComplete.then(() => {
      if (!open) {
        if (this.closing)
          shrink(this.panel, this.launcher, this.querySelector(".app-chat-morph")).then(
            () => this.stopMotion(),
            ignore,
          );
        return this.launcher?.focus();
      }
      grow(this.panel, source);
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
    window.removeEventListener("resize", this.reflow);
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
  style?: Record<string, string>;
}): TemplateResult {
  const label = chatLabel();
  return html`<button
    class=${opts.cls}
    style=${styleMap(opts.style ?? {})}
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
