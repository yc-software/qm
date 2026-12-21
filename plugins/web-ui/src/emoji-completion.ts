import { html, nothing, render } from "lit";
import { AsyncDirective } from "lit/async-directive.js";
import { directive, type ElementPart } from "lit/directive.js";
import { MentionHighlight } from "./mention-highlight";
import { enterKeyTpl, LISTED_PEOPLE, optionRowTpl } from "./people-results";
import { mentionToken } from "./mention-wire";
import { emojiMatches, rowForName, type EmojiRow } from "./emoji-picker";
import { projectIconTpl } from "./project-icon";

export interface MentionRow {
  key: string;
  label: string;
  lead: unknown;
  detail?: string;
  status?: string;
  picked?: () => void;
}
export type MentionSource = (query: string) => MentionRow[] | Promise<MentionRow[]>;
type CustomEmojiSource = () => Promise<readonly EmojiRow[]>;
type Row = {
  lead: unknown;
  label: string;
  insert: string;
  key?: string;
  detail?: string;
  status?: string;
  picked?: () => void;
};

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
  private custom?: CustomEmojiSource;
  private customRows: readonly EmojiRow[] = [];
  private customLoad?: Promise<void>;
  private active = 0;
  private browsed = false;
  private convert: (() => void) | null = null;
  private id = `emoji-${crypto.randomUUID()}`;
  private rowsFor: string | null = null;
  private acceptWhenReady = false;
  private highlight!: MentionHighlight;

  render(_value: string, _mentions?: MentionSource, _custom?: CustomEmojiSource) {
    return nothing;
  }

  override update(part: ElementPart, [value, mentions, custom]: [string, MentionSource?, CustomEmojiSource?]) {
    this.mentions = mentions;
    this.custom = custom;
    if (!this.input) {
      this.input = part.element as HTMLTextAreaElement;
      this.highlight = new MentionHighlight(this.input);
      this.listen();
    }
    if (this.token && value !== this.input.value) this.close();
    queueMicrotask(this.highlight.paint);
    return nothing;
  }

  private listen() {
    this.input.addEventListener("input", this.onInput, true);
    this.input.addEventListener("keydown", this.onKeydown, true);
    this.input.addEventListener("click", this.close);
    this.input.addEventListener("blur", this.close);
    this.highlight.connect();
  }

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
    this.convert = null;
    this.highlight.paint();
    globalThis.requestAnimationFrame?.(this.highlight.paint);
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
        this.convert = () => {
          if (this.isConnected && this.input.value === value && this.input.selectionStart === caret)
            this.insert(emojiRow(row));
        };
        setTimeout(this.convert);
      }
      return;
    }
    this.browsed = false;
    this.suggest();
    this.customLoad ??= this.custom?.().then((rows) => {
      this.customRows = rows;
      if (this.token && !this.token.mention && !this.token.complete && this.current()) this.suggest();
    });
  };

  private suggest() {
    const held = this.browsed ? this.matches[this.active]?.label : undefined;
    const matches = emojiMatches(this.token!.query, 8, this.customRows).map(emojiRow);
    const active = matches.findIndex((row) => row.label === held);
    if (held && active < 0) return;
    this.matches = matches;
    this.active = Math.max(0, active);
    if (this.matches.length) this.draw();
  }

  private async lookup(token: NonNullable<EmojiCompletion["token"]>) {
    this.token = token;
    const rows = await this.mentions!(token.query);
    if (this.token !== token || !this.current()) return;
    this.matches = rows.slice(0, LISTED_PEOPLE).map((row) => ({ ...row, insert: `@${row.label} ` }));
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
    if (token.mention && row.key) this.highlight.pick(row.label, row.key, !row.status);
    row.picked?.();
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
      this.popup.addEventListener("mousedown", (event) => event.preventDefault());
      this.input.insertAdjacentElement("afterend", this.popup);
      this.input.setAttribute("aria-controls", this.id);
      this.input.setAttribute("aria-autocomplete", "list");
    }
    this.input.setAttribute("aria-activedescendant", `${this.id}-${this.active}`);
    render(
      html`${this.matches.map((row, index) =>
        optionRowTpl({
          id: `${this.id}-${index}`,
          active: index === this.active,
          lead: row.lead,
          label: row.label,
          ...(row.detail ? { detail: row.detail } : {}),
          ...(this.token?.mention ? { end: index === this.active ? enterKeyTpl : row.status } : {}),
          hover: () => {
            if (this.active === index) return;
            this.active = index;
            this.browsed = true;
            this.draw();
          },
          pick: () => this.insert(row),
        }),
      )}`,
      this.popup,
    );
  }

  private onKeydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    this.convert?.();
    if (!this.popup || !this.current() || event.getModifierState(event.key)) return;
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
    this.highlight.disconnect();
  }

  protected override reconnected() {
    this.listen();
  }
}

function emojiRow(row: EmojiRow): Row {
  const label = `:${row.n}:`;
  return row.url
    ? { lead: projectIconTpl({ kind: "image", url: row.url }, 20), label, insert: `${label} ` }
    : { lead: row.c, label, insert: row.c };
}

export const emojiCompletion = directive(EmojiCompletion);
