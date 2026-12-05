import { html, nothing, type TemplateResult } from "lit";
import "./triggers.css";
import { Check, Copy } from "lucide";
import { icon } from "./icons";
import { switchTrack } from "./switch";
import { copyText } from "./ui";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { tip } from "./tooltip";

export type TriggerKind = "crons" | "webhooks";

const TRIGGER_TABS: Array<{ view: TriggerKind; label: string }> = [
  { view: "crons", label: "Scheduled" },
  { view: "webhooks", label: "Webhooks" },
];

export function triggerTabs(active: TriggerKind, go: (view: TriggerKind) => void): TemplateResult {
  return html`<nav class="trigger-tabs" aria-label="Automations">
    ${TRIGGER_TABS.map((tab) =>
      tab.view === active
        ? html`<h1 class="pane-title trigger-tab" aria-current="page">${tab.label}</h1>`
        : html`<a
            class="pane-title trigger-tab"
            href=${deepLinkPath(UI_BASE, tab.view, null)}
            @click=${(event: MouseEvent) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              go(tab.view);
            }}
            >${tab.label}</a
          >`,
    )}
  </nav>`;
}

export function triggerSwitch(opts: {
  on: boolean;
  label: string;
  hint: string;
  showState?: boolean;
  toggle: () => void;
}): TemplateResult {
  return html`<button
    class="trigger-switch"
    type="button"
    role="switch"
    aria-checked=${opts.on ? "true" : "false"}
    aria-label=${opts.label}
    ${tip(opts.hint)}
    @click=${(event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      opts.toggle();
    }}
  >
    ${switchTrack(opts.on)}${opts.showState ? html`<span>${opts.on ? "On" : "Off"}</span>` : nothing}
  </button>`;
}

function requireText(field: HTMLInputElement | HTMLTextAreaElement, message: string): void {
  field.setCustomValidity(message);
  field.reportValidity();
  field.addEventListener("input", () => field.setCustomValidity(""), { once: true });
}

export function triggerTitle(opts: {
  title: string;
  editing: boolean;
  editable: boolean;
  start: () => void;
  save: (title: string) => void;
  cancel: () => void;
}): TemplateResult {
  if (!opts.editable) return html`<h2 class="trigger-title" dir="auto">${opts.title}</h2>`;
  if (!opts.editing)
    return html`<h2 class="trigger-title" dir="auto">
      <button class="trigger-title-button" type="button" ${tip("Rename")} @click=${opts.start}>${opts.title}</button>
    </h2>`;
  return html`<form
    class="trigger-title-form"
    @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      const input = (event.currentTarget as HTMLFormElement).elements.namedItem("title") as HTMLInputElement;
      if (input.value.trim()) opts.save(input.value.trim());
      else requireText(input, "Give it a name.");
    }}
    @keydown=${(event: KeyboardEvent) => event.key === "Escape" && opts.cancel()}
  >
    <input name="title" maxlength="80" aria-label="Title" data-autofocus="title" .value=${opts.title} />
    <button class="btn" type="button" @click=${opts.cancel}>Cancel</button>
    <button class="btn primary" type="submit">Save</button>
  </form>`;
}

export function triggerSection(
  title: string,
  body: TemplateResult | typeof nothing,
  aside: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  return html`<section class="trigger-section">
    <div class="trigger-section-head">
      <h3>${title}</h3>
      ${aside}
    </div>
    ${body}
  </section>`;
}

export function instructionsCard(opts: {
  label: string;
  text: string;
  editing: boolean;
  editable: boolean;
  aside?: TemplateResult | typeof nothing;
  start: () => void;
  save: (text: string) => void;
  cancel: () => void;
}): TemplateResult {
  if (opts.editing)
    return triggerSection(
      opts.label,
      html`<form
        class="trigger-card trigger-text-form"
        @submit=${(event: SubmitEvent) => {
          event.preventDefault();
          const field = (event.currentTarget as HTMLFormElement).elements.namedItem("task") as HTMLTextAreaElement;
          if (field.value.trim()) opts.save(field.value.trim());
          else requireText(field, "Say what should happen.");
        }}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === "Escape") opts.cancel();
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey))
            (event.currentTarget as HTMLFormElement).requestSubmit();
        }}
      >
        <textarea name="task" rows="9" aria-label=${opts.label} data-autofocus="task" .value=${opts.text}></textarea>
        <div class="trigger-card-actions">
          <button class="btn" type="button" @click=${opts.cancel}>Cancel</button>
          <button class="btn primary" type="submit">Save</button>
        </div>
      </form>`,
    );
  const text = html`<span class="trigger-text" dir="auto">${opts.text}</span>`;
  return triggerSection(
    opts.label,
    opts.editable
      ? html`<button class="trigger-card trigger-text-button" type="button" ${tip("Edit")} @click=${opts.start}>
          ${text}
        </button>`
      : html`<div class="trigger-card">${text}</div>`,
    opts.aside ?? nothing,
  );
}

export function copyField(value: string, label: string, secret = false): TemplateResult {
  return html`<div class="trigger-copy">
    <code class=${secret ? "trigger-copy-value secret" : "trigger-copy-value"}>${value}</code>
    <button
      class="trigger-copy-button"
      type="button"
      aria-label=${`Copy ${label}`}
      ${tip(`Copy ${label}`)}
      @click=${(event: Event) => void copyText(value, event.currentTarget as HTMLButtonElement)}
    >
      <span class="trigger-copy-idle">${icon(Copy, 14)}</span><span class="trigger-copy-done">${icon(Check, 14)}</span>
    </button>
  </div>`;
}

export function factCard(facts: Array<[label: string, value: TemplateResult | string | typeof nothing]>) {
  return html`<dl class="trigger-card trigger-facts">
    ${facts
      .filter(([, value]) => value !== nothing && value !== "")
      .map(
        ([label, value]) =>
          html`<div>
            <dt>${label}</dt>
            <dd>${value}</dd>
          </div>`,
      )}
  </dl>`;
}
