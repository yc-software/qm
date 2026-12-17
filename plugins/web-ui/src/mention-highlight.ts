import { html, render } from "lit";
import { mentions } from "../../chassis/src/mention-wire";

const COPIED = [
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
];

export class MentionHighlight {
  private picked = new Map<string, { principalId: string; inChat: boolean }>();
  private layer: HTMLDivElement | null = null;
  private resized: ResizeObserver | null = null;

  constructor(private input: HTMLTextAreaElement) {}

  pick(label: string, principalId: string, inChat: boolean): void {
    this.picked.set(label, { principalId, inChat });
  }

  connect(): void {
    this.input.addEventListener("scroll", this.scrolled);
    if (typeof ResizeObserver === "undefined") return;
    this.resized ??= new ResizeObserver(() => this.paint());
    this.resized.observe(this.input);
  }

  disconnect(): void {
    this.input.removeEventListener("scroll", this.scrolled);
    this.resized?.disconnect();
    this.layer?.remove();
    this.input.classList.remove("mentioning");
  }

  paint = (): void => {
    if (!this.input.isConnected) return;
    const text = this.input.value;
    const found = this.picked.size ? mentions(text, this.picked.keys()) : [];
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
    this.place(this.layer.style);
    let from = 0;
    const parts: unknown[] = [];
    for (const { at, label } of found) {
      const person = this.picked.get(label)!;
      parts.push(
        text.slice(from, at),
        html`<span class="composer-mention" data-id=${person.principalId} data-in-chat=${person.inChat}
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

  private place(layer: CSSStyleDeclaration): void {
    const style = getComputedStyle(this.input);
    for (const name of COPIED) layer.setProperty(name, style.getPropertyValue(name));
    const sides = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    const scrollbar = this.input.offsetWidth - this.input.clientWidth - sides;
    layer.paddingRight = `${parseFloat(style.paddingRight) + scrollbar}px`;
    layer.top = `${this.input.offsetTop}px`;
    layer.left = `${this.input.offsetLeft}px`;
    layer.width = `${this.input.offsetWidth}px`;
    layer.height = `${this.input.offsetHeight}px`;
  }

  private scrolled = (): void => {
    if (this.layer) this.layer.scrollTop = this.input.scrollTop;
  };
}
