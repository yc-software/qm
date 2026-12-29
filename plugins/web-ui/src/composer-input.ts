import { emojiCompletion, type MentionSource } from "./emoji-completion";
import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { customEmojiRows } from "./project-icon";

export function composerInput(options: {
  value: string;
  placeholder: string;
  disabled: boolean;
  label: string;
  description?: string;
  maxLength?: number;
  onInput: (event: InputEvent) => void;
  onKeydown: (event: KeyboardEvent) => void;
  onPaste?: (event: ClipboardEvent) => void;
  mentions?: MentionSource;
}): TemplateResult {
  return html`<textarea
    class="composer-input"
    ${emojiCompletion(options.value, options.mentions, customEmojiRows)}
    dir="auto"
    rows="1"
    aria-label=${options.label}
    aria-description=${options.description ?? nothing}
    maxlength=${options.maxLength ?? nothing}
    placeholder=${options.placeholder}
    ?disabled=${options.disabled}
    .value=${live(options.value)}
    @input=${options.onInput}
    @keydown=${options.onKeydown}
    @paste=${options.onPaste ?? nothing}
  ></textarea>`;
}

export const isMac = ["Mac", "iPhone", "iPad", "iPod"].some((p) => navigator.platform.startsWith(p));
export const modKey = isMac ? "⌘" : "Ctrl+";

export function imeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

const modifierListeners = new Set<(held: boolean) => void>();
let modifierDown = false;

function trackModifier(event: Event): void {
  const held = (event instanceof KeyboardEvent || event instanceof MouseEvent) && (event.metaKey || event.ctrlKey);
  if (held === modifierDown) return;
  modifierDown = held;
  for (const listener of modifierListeners) listener(held);
}

export function onModifierHeld(listener: (held: boolean) => void): () => void {
  for (const type of ["keydown", "keyup", "blur", "pointermove", "pointerdown"])
    window.addEventListener(type, trackModifier);
  modifierListeners.add(listener);
  return () => modifierListeners.delete(listener);
}

export function resizeComposerInput(input: HTMLTextAreaElement, minHeight = 48): void {
  const wrap = input.closest<HTMLElement>(".composer-wrap");
  const wrapHeight = wrap?.style.height ?? "";
  if (wrap) wrap.style.height = `${wrap.getBoundingClientRect().height}px`;
  input.style.height = "auto";
  const cap = parseFloat(getComputedStyle(input).maxHeight) || 180;
  const content = input.scrollHeight;
  input.style.height = `${Math.min(cap, Math.max(minHeight, content))}px`;
  if (wrap) wrap.style.height = wrapHeight;
  input.style.overflowY = content > cap ? "auto" : "hidden";
  if (content <= cap) input.scrollTop = 0;
}
