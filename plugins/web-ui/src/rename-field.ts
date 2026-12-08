import { html, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { emojiCompletion } from "./emoji-completion";

export function renameField(opts: {
  label: string;
  value: string;
  input: (value: string) => void;
  commit: () => void;
  cancel: () => void;
}): TemplateResult {
  return html`
    <input
      class="session-rename-input"
      ${emojiCompletion(opts.value)}
      aria-label=${opts.label}
      .value=${live(opts.value)}
      @input=${(e: InputEvent) => opts.input((e.currentTarget as HTMLInputElement).value)}
      @keydown=${(e: KeyboardEvent) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          opts.commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          opts.cancel();
        }
      }}
      @blur=${opts.commit}
      @click=${(e: Event) => e.stopPropagation()}
    />
  `;
}
