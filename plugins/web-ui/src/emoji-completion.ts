import { html, nothing, render } from "lit";
import { AsyncDirective } from "lit/async-directive.js";
import { directive, type ElementPart } from "lit/directive.js";
import { mentions as findMentions, mentionToken } from "./mention-wire";
import { emojiMatches, rowForName, type EmojiRow } from "./emoji-picker";

export interface MentionRow {
  key: string;
  label: string;
  lead: unknown;
  detail?: string;
  status?: string;
}
export type MentionSource = (query: string) => MentionRow[] | Promise<MentionRow[]>;
type Row = { lead: unknown; label: string; insert: string; key?: string; detail?: string; status?: string };

function emojiToken(
  value: string,
  caret: number,
): { start: number; end: number; query: string; complete: boolean } | null {
  if (value[caret - 1] === ":" && (caret === 1 || " \n\t([{\"'".includes(value[caret - 2]!)))
    return { start: caret - 1, end: caret, query: "", complete: false };
  const complete = value[caret - 1] === ":";
  const end = complete ? caret - 1 : caret;
  let start = end;
  while (start > 0 && "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_+-".includes(value[start - 1]!))
    start--;
  if (start === end || value[start - 1] !== ":") return null;
  start--;
  if (start > 0 && !" \n\t([{\"'".includes(value[start - 1]!)) return null;
  return { start, end: caret, query: value.slice(start + 1, end), complete };
}

class EmojiCompletion extends AsyncDirective {
  private input!: HTMLTextAreaElement;
  private popup: HTMLDivElement | null = null;
  private token: { start: number; end: number; query: string; complete?: boolean; mention?: boolean } | null = null;
  private matches: Row[] = [];
  private mentions?: MentionSource;
  private active = 0;
  private browsed = false;
  private id = `emoji-${crypto.randomUUID()}`;
  private picked = new Map<string, { key: string; status: string }>();
  private rowsFor: string | null = null;
  private acceptWhenReady = false;
  private layer: HTMLDivElement | null = null;
  private resized: ResizeObserver | null = null;

  render(_value: string, _mentions?: MentionSource) {
    return nothing;
  }

  override update(part: ElementPart, [value, mentions]: [string, MentionSource?]) {
    this.mentions = mentions;
    if (!this.input) {
      this.input = part.element as HTMLTextAreaElement;
      this.listen();
    }
    if (this.token && value !== this.input.value) this.close();
    queueMicrotask(this.paint);
    return nothing;
  }

  private listen() {
    this.input.addEventListener("input", this.onInput, true);
    this.input.addEventListener("keydown", this.onKeydown, true);
    this.input.addEventListener("click", this.close);
    this.input.addEventListener("blur", this.close);
    this.input.addEventListener("scroll", this.scrolled);
    if (typeof ResizeObserver !== "undefined") {
      this.resized ??= new ResizeObserver(() => this.paint());
      this.resized.observe(this.input);
    }
  }

  private paint = () => {
    if (!this.input?.isConnected) return;
    const text = this.input.value;
    const found = this.picked.size ? findMentions(text, this.picked.keys()) : [];
    if (!found.length) {
      this.input.classList.remove("mentioning");
      if (this.layer) this.layer.hidden = true;
      return;
    }
    if (!this.layer) {
      this.layer = document.createElement("div");
      this.layer.className = "composer-mention-layer";
      this.layer.setAttribute("aria-hidden", "true");
    }
    if (this.layer.previousElementSibling !== this.input) this.input.insertAdjacentElement("afterend", this.layer);
    const style = getComputedStyle(this.input);
    const layer = this.layer.style;
    for (const name of [
      "font-family",
      "font-size",
      "font-weight",
      "font-style",
      "font-stretch",
      "line-height",
      "letter-spacing",
      "word-spacing",
      "text-transform",
      "text-indent",
      "tab-size",
      "direction",
      "text-align",
      "padding-top",
      "padding-bottom",
      "padding-left",
      "border-top-width",
      "border-bottom-width",
      "border-left-width",
      "border-right-width",
    ])
      layer.setProperty(name, style.getPropertyValue(name));
    const sides = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    const scrollbar = this.input.offsetWidth - this.input.clientWidth - sides;
    layer.paddingRight = `${parseFloat(style.paddingRight) + scrollbar}px`;
    layer.top = `${this.input.offsetTop}px`;
    layer.left = `${this.input.offsetLeft}px`;
    layer.width = `${this.input.offsetWidth}px`;
    layer.height = `${this.input.offsetHeight}px`;
    let from = 0;
    const parts: unknown[] = [];
    for (const { at, label } of found) {
      parts.push(
        text.slice(from, at),
        html`<span
          class="composer-mention"
          data-id=${this.picked.get(label)!.key}
          data-status=${this.picked.get(label)!.status}
          >@${label}</span
        >`,
      );
      from = at + 1 + label.length;
    }
    parts.push(`${text.slice(from)}\u200b`);
    render(html`${parts}`, this.layer);
    this.layer.hidden = false;
    this.layer.scrollTop = this.input.scrollTop;
    this.input.classList.add("mentioning");
  };

  private scrolled = () => {
    if (this.layer) this.layer.scrollTop = this.input.scrollTop;
  };

  private closePopup() {
    if (!this.popup) return;
    render(nothing, this.popup);
    this.popup.remove();
    this.popup = null;
  }

  private close = () => {
    this.closePopup();
    this.token = null;
    this.matches = [];
    this.rowsFor = null;
    this.acceptWhenReady = false;
    this.input.removeAttribute("aria-controls");
    this.input.removeAttribute("aria-activedescendant");
    this.input.removeAttribute("aria-autocomplete");
  };

  private onInput = (event: Event) => {
    this.paint();
    globalThis.requestAnimationFrame?.(this.paint);
    const typing = !(event as InputEvent).isComposing && this.input.selectionStart === this.input.selectionEnd;
    const mention = typing && this.mentions && mentionToken(this.input.value, this.input.selectionStart);
    if (mention && (!this.popup || this.token?.mention)) return void this.lookup({ ...mention, mention: true });
    this.close();
    if (!typing) return;
    if (mention) return void this.lookup({ ...mention, mention: true });
    this.token = emojiToken(this.input.value, this.input.selectionStart);
    if (!this.token) return;
    if (this.token.complete) {
      const row = rowForName(this.token.query);
      if (row && (event as InputEvent).inputType === "insertText") {
        const value = this.input.value;
        const caret = this.input.selectionStart;
        setTimeout(() => {
          if (this.isConnected && this.input.value === value && this.input.selectionStart === caret)
            this.insert(emojiRow(row));
        });
      }
      return;
    }
    this.matches = emojiMatches(this.token.query, 8).map(emojiRow);
    this.active = 0;
    this.browsed = false;
    if (this.matches.length) this.draw();
  };

  private async lookup(token: NonNullable<EmojiCompletion["token"]>) {
    this.token = token;
    const rows = await this.mentions!(token.query);
    if (this.token !== token || !this.current()) return;
    this.matches = rows.slice(0, 8).map((row) => ({ ...row, insert: `@${row.label} ` }));
    this.rowsFor = token.query;
    this.active = 0;
    this.browsed = true;
    if (this.acceptWhenReady && this.matches.length) return this.insert(this.matches[0]!);
    this.acceptWhenReady = false;
    if (this.matches.length) this.draw();
    else this.closePopup();
  }

  private insert(row: Row) {
    if (!this.current()) return;
    const token = this.token!;
    if (token.mention && row.key)
      this.picked.set(row.label, { key: row.key, status: row.status ? "Not in this chat" : "In this chat" });
    this.close();
    this.input.setSelectionRange(token.start, token.end);
    if (this.input.ownerDocument.execCommand?.("insertText", false, row.insert)) return;
    this.input.setRangeText(row.insert, token.start, token.end, "end");
    this.input.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: row.insert }),
    );
  }

  private current(): boolean {
    const token = this.token;
    if (!token) return false;
    if (
      this.input.selectionStart !== token.end ||
      this.input.selectionEnd !== token.end ||
      this.input.value.slice(token.start, token.end) !==
        (token.mention ? `@${token.query}` : `:${token.query}${token.complete ? ":" : ""}`)
    ) {
      this.close();
      return false;
    }
    return true;
  }

  private draw() {
    if (!this.popup) {
      this.popup = document.createElement("div");
      this.popup.className = `slash-popover ${this.token?.mention ? "mention-completion" : "emoji-completion"}`;
      this.popup.id = this.id;
      this.popup.setAttribute("role", "listbox");
      this.popup.setAttribute("aria-label", this.token?.mention ? "People" : "Emoji");
      this.input.insertAdjacentElement("afterend", this.popup);
      this.input.setAttribute("aria-controls", this.id);
      this.input.setAttribute("aria-autocomplete", "list");
    }
    this.input.setAttribute("aria-activedescendant", `${this.id}-${this.active}`);
    render(
      html`${this.matches.map(
        (row, index) =>
          html`<button
            type="button"
            role="option"
            tabindex="-1"
            id=${`${this.id}-${index}`}
            class="slash-option ${index === this.active ? "active" : ""}"
            aria-selected=${index === this.active}
            @mousedown=${(event: MouseEvent) => event.preventDefault()}
            @mousemove=${() => {
              if (this.active === index) return;
              this.active = index;
              this.browsed = true;
              this.draw();
            }}
            @click=${() => this.insert(row)}
          >
            <span class="slash-icon">${row.lead}</span>
            <span class="completion-names"
              ><span class="completion-label" dir="auto">${row.label}</span>${
                row.detail ? html`<span class="completion-detail" dir="auto">${row.detail}</span>` : nothing
              }</span
            >
            ${
              this.token?.mention
                ? html`<span class="completion-end"
                    >${index === this.active ? html`<kbd class="chat-search-kbd" aria-hidden="true">Enter</kbd>` : row.status}</span
                  >`
                : nothing
            }
          </button>`,
      )}`,
      this.popup,
    );
  }

  private onKeydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || !this.popup || !this.current()) return;
    if (event.ctrlKey || event.metaKey) {
      this.close();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.close();
    } else if (!event.shiftKey && !event.ctrlKey && !event.metaKey && (event.key === "Enter" || event.key === "Tab")) {
      if (!this.token?.query && !this.browsed) {
        this.close();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (this.token?.mention && this.rowsFor !== this.token.query) this.acceptWhenReady = true;
      else this.insert(this.matches[this.active]!);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.active = (this.active + (event.key === "ArrowDown" ? 1 : this.matches.length - 1)) % this.matches.length;
      this.browsed = true;
      this.draw();
    } else if (["ArrowLeft", "ArrowRight", "Home", "End", "Tab"].includes(event.key)) this.close();
  };

  protected override disconnected() {
    this.close();
    this.input.removeEventListener("input", this.onInput, true);
    this.input.removeEventListener("keydown", this.onKeydown, true);
    this.input.removeEventListener("click", this.close);
    this.input.removeEventListener("blur", this.close);
    this.input.removeEventListener("scroll", this.scrolled);
    this.resized?.disconnect();
    this.layer?.remove();
    this.input.classList.remove("mentioning");
  }

  protected override reconnected() {
    this.listen();
  }
}

function emojiRow(row: EmojiRow): Row {
  return { lead: row.c, label: `:${row.n}:`, insert: row.c };
}

export const emojiCompletion = directive(EmojiCompletion);
