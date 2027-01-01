import { html, nothing, type TemplateResult } from "lit";

export const settingsSection = (
  title: string,
  body: unknown,
  o: { card?: boolean; note?: unknown; action?: unknown; id?: string } = {},
): TemplateResult => html`
  <section class="settings-section" id=${o.id ?? nothing}>
    <div class="settings-section-head">
      <h3>${title}</h3>
      ${o.note ? html`<span>${o.note}</span>` : nothing}${o.action ?? nothing}
    </div>
    ${o.card === false ? body : html`<div class="settings-card">${body}</div>`}
  </section>
`;

export const settingsChoice = <T>(
  label: string,
  options: { value: T; label: string; glyph?: unknown }[],
  current: T,
  choose: (value: T) => void,
): TemplateResult => html`
  <div class="settings-choice" role="radiogroup" aria-label=${label}>
    ${options.map(
      (option) => html`
        <button
          class="settings-choice-option ${current === option.value ? "selected" : ""}"
          type="button"
          role="radio"
          aria-checked=${current === option.value ? "true" : "false"}
          @click=${() => choose(option.value)}
        >
          ${option.glyph ?? nothing}<span>${option.label}</span>
        </button>
      `,
    )}
  </div>
`;
