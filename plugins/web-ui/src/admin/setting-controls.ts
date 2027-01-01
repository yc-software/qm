import { ifDefined } from "lit/directives/if-defined.js";
import { html, nothing, render } from "lit";
import { switchTrack } from "../switch.ts";
import { classMap } from "lit/directives/class-map.js";
import type { SettingState } from "./setting-state.ts";
import { settingsSection } from "../settings-layout.ts";

export const cardClass = (s: SettingState, kind: string, extra: Record<string, boolean> = {}) =>
  classMap({ card: true, [kind]: true, hidden: !s.available, dirty: s.dirty, ...extra });

export function saveButton(s: SettingState, label = "Apply", disabled = false) {
  return html`<button
    class=${classMap({ btn: true, primary: true, dirty: s.dirty })}
    data-save=${s.key}
    @click=${() => s.save()}
    ?disabled=${!s.dirty || s.saving || disabled}
  >
    ${label}
  </button>`;
}

export function settingStatus(s: Pick<SettingState, "message" | "tone"> & { key?: string }, id = "st-" + s.key) {
  return html`<span class=${classMap({ status: true, [s.tone]: !!s.tone })} id=${id}>${s.message}</span>`;
}

export function saveFooter(s: SettingState, label = "Apply", disabled = false) {
  return html`<div class="foot">${saveButton(s, label, disabled)}${settingStatus(s)}</div>`;
}

export function choiceGroup(
  options: {
    name: string;
    value: string;
    onChange: (event: Event) => void;
    choiceFor?: string;
    checkboxFor?: string;
  },
  choices: [value: string, title: string, description: string][],
) {
  return html`<div class="choice-stack">
    ${choices.map(
      ([value, title, description]) =>
        html`<label class="posture-choice"
          ><input
            type="radio"
            name=${options.name}
            value=${value}
            data-choice-for=${ifDefined(options.choiceFor)}
            data-checkbox-for=${ifDefined(options.checkboxFor)}
            .checked=${options.value === value}
            @change=${options.onChange}
          /><span><strong>${title}</strong><small>${description}</small></span></label
        >`,
    )}
  </div>`;
}

type FieldOptions = {
  type?: string;
  placeholder?: string;
  auto?: string;
  cls?: unknown;
  flex?: boolean;
  disabled?: boolean;
  hidden?: boolean;
  helpId?: string;
};
export function formField(
  label: string,
  help: unknown,
  id: string,
  value: string,
  set: (value: string) => void,
  o: FieldOptions = {},
) {
  return html`<label class=${classMap({ "form-field": true, hidden: !!o.hidden })}
    ><span class="form-label">${label}</span
    ><input
      type=${o.type || "text"}
      id=${id}
      .value=${value}
      @input=${(e: Event) => set((e.target as HTMLInputElement).value)}
      ?disabled=${!!o.disabled}
      placeholder=${o.placeholder ?? ""}
      autocomplete=${o.auto ?? "off"}
    />${help ? html`<span class="form-help" id=${ifDefined(o.helpId)}>${help}</span>` : nothing}</label
  >`;
}

export function switchField(id: string, label: string, help: string, on: boolean, set: (on: boolean) => void) {
  return html`<label class="switch-row setting-toggle"
    ><span class="switch-text"><span>${label}</span>${help ? html`<small>${help}</small>` : nothing}</span
    ><input
      type="checkbox"
      role="switch"
      id=${id}
      .checked=${on}
      @change=${(e: Event) => set((e.target as HTMLInputElement).checked)}
    />${switchTrack(on)}</label
  >`;
}

export function textField(
  label: string,
  hint: string | number,
  id: string,
  value: string,
  set: (value: string) => void,
  o: FieldOptions = {},
) {
  return html`<label
    style=${"display: block; margin-bottom: 8px" + (o.flex ? "; flex: 1" : "")}
    class=${ifDefined(o.cls)}
    >${label}${typeof hint === "string" ? html` <span class="hint">${hint}</span>` : "\n" + " ".repeat(hint)}<input
      type=${o.type || "text"}
      id=${id}
      .value=${value}
      @input=${(e: Event) => set((e.target as HTMLInputElement).value)}
      ?disabled=${!!o.disabled}
      placeholder=${ifDefined(o.placeholder)}
      autocomplete=${ifDefined(o.auto)}
      style="width: 100%"
  /></label>`;
}

export function toggleField(
  label: string,
  indent: number,
  checked: boolean,
  set: (on: boolean) => void,
  o: { id?: string; name?: string; value?: string; cls?: unknown } = {},
) {
  return html`<label
    class=${ifDefined(o.cls)}
    style=${`display: flex; align-items: center; gap: ${o.value ? "8px" : "10px"}; cursor: pointer; margin-bottom: ${o.value ? "6px" : "10px"}`}
    ><input
      type=${o.value ? "radio" : "checkbox"}
      name=${ifDefined(o.name)}
      value=${ifDefined(o.value)}
      id=${ifDefined(o.id)}
      .checked=${checked}
      @change=${(e: Event) => set((e.target as HTMLInputElement).checked)}
      style="width: auto"
    />${"\n" + " ".repeat(indent) + label}</label
  >`;
}

export interface Review {
  title: string;
  subtitle: string;
  facts: [string, string][];
  warning: string;
  confirmLabel: string;
  danger?: boolean;
}

export function reviewChange(r: Review): Promise<boolean> {
  const dialog = Object.assign(document.createElement("dialog"), {
    className: "review-dialog",
    id: "governance-review",
  });
  document.getElementById("governance-review")?.dispatchEvent(new Event("cancel"));
  (document.getElementById("app-view") ?? document.body).append(dialog);
  return new Promise((resolve) => {
    const done = (confirmed: boolean) => {
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(confirmed);
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      done(false);
    });
    render(
      html`<div class="review-dialog-head">
          <p class="governance-eyebrow">Review change</p>
          <h2 id="governance-review-title">${r.title}</h2>
          <p id="governance-review-subtitle">${r.subtitle}</p>
        </div>
        <div class="review-dialog-body">
          <dl class="review-dialog-facts">
            ${r.facts.map(
              ([k, v]) =>
                html`<dt>${k}</dt>
                  <dd>${v}</dd>`,
            )}
          </dl>
          <p class="review-dialog-warning admin-notice">${r.warning}</p>
        </div>
        <div class="review-dialog-foot">
          <button class="btn" type="button" id="governance-review-cancel" @click=${() => done(false)}>Cancel</button
          ><button
            type="button"
            class=${classMap({ btn: true, "review-dialog-confirm": true, danger: !!r.danger })}
            id="governance-review-confirm"
            @click=${() => done(true)}
          >
            ${r.confirmLabel}
          </button>
        </div>`,
      dialog,
    );
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>("#governance-review-cancel")!.focus();
  });
}

export function inputRow(o: {
  id: string;
  title: string;
  note: unknown;
  value: string;
  set: (value: string) => void;
  type?: string;
  width?: string;
  maxLength?: number;
  placeholder?: string;
  plain?: boolean;
}) {
  return html`<div class="settings-row">
    <div class="settings-row-copy">
      <label class="settings-row-title" for=${o.id}>${o.title}</label>
      <div class="settings-row-note">${o.note}</div>
    </div>
    <input
      type=${o.type ?? "text"}
      id=${o.id}
      style=${`width: ${o.width ?? "300px"}; max-width: 100%`}
      maxlength=${ifDefined(o.maxLength)}
      placeholder=${ifDefined(o.placeholder)}
      autocapitalize=${ifDefined(o.plain ? "off" : undefined)}
      spellcheck=${ifDefined(o.plain ? "false" : undefined)}
      .value=${o.value}
      @input=${(e: Event) => o.set((e.target as HTMLInputElement).value)}
    />
  </div>`;
}

export function savedSection(
  title: string,
  id: string,
  note: string,
  settings: SettingState[],
  labels: Record<string, string>,
  body: unknown,
) {
  const shown = settings.filter((s) => s.available);
  if (!shown.length) return nothing;
  const dirty = shown.filter((s) => s.dirty);
  const saving = shown.some((s) => s.saving);
  const failed = shown.filter((s) => s.tone === "err");
  const status = failed.length
    ? { tone: "err", message: failed.map((s) => `${labels[s.key]}: ${s.message}`).join(" · ") }
    : (shown.find((s) => s.saving) ?? shown.find((s) => s.message));
  return settingsSection(title, body, {
    id,
    note: status?.message
      ? html`<span class=${classMap({ status: true, [status.tone || "idle"]: true })} role="status"
          >${status.message}</span
        >`
      : note,
    action: html`<button
      type="button"
      class="btn primary settings-section-save"
      data-save=${id}
      ?disabled=${saving || !dirty.length}
      @click=${() => Promise.all(dirty.map((s) => s.save()))}
    >
      Save
    </button>`,
  });
}
