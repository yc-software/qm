import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { ArrowLeft, Plus, Search } from "lucide";
import { icon } from "./icons";
import { scopeFilterControl } from "./contexts";
import { fieldSelect } from "./ui";

export function listBackLink(label: string, onBack: () => void): TemplateResult {
  return html`<button class="context-back" type="button" @click=${onBack}>
    ${icon(ArrowLeft, 15)}<span>${label}</span>
  </button>`;
}

export const listDivider = html`<div class="list-divider" role="presentation"></div>`;

export function listRowsTpl(rows: TemplateResult[], className = ""): TemplateResult {
  return html`<div class="list-rows ${className}">${rows.flatMap((row, i) => (i ? [listDivider, row] : row))}</div>`;
}

interface ListGroup {
  label: string;
  heading?: TemplateResult;
  body: TemplateResult;
}

export function listGroupsTpl(groups: ListGroup[]): TemplateResult {
  return html`<div class="list-groups">
    ${groups.map(
      (group) =>
        html`<section class="list-group" aria-label=${group.label}>
          <h2>${group.heading ?? group.label}</h2>
          ${group.body}
        </section>`,
    )}
  </div>`;
}

export interface ListPageOpts {
  title: string;
  subtitle?: string;
  scope?: string | null;
  onScope?: (scopeId: string | null) => void;
  action?: { label: string; onClick: () => void };
  controls?: TemplateResult;
  search?: { value: string; placeholder: string; onInput: (value: string) => void };
  filters?: TemplateResult;
  rows: TemplateResult[];
  groups?: Array<{ label: string; heading?: TemplateResult; rows: TemplateResult[] }>;
  empty: string | TemplateResult;
}

function listBodyTpl(o: ListPageOpts): TemplateResult {
  const groups = (o.groups ?? []).filter((group) => group.rows.length);
  if (groups.length)
    return html`${o.rows.length ? listRowsTpl(o.rows) : nothing}${listGroupsTpl(
      groups.map((group) => ({ label: group.label, heading: group.heading, body: listRowsTpl(group.rows) })),
    )}`;
  return o.rows.length ? listRowsTpl(o.rows) : html`<div class="empty compact">${o.empty}</div>`;
}

export function listPageTpl(o: ListPageOpts): TemplateResult {
  return html`
    <div class="list-page-head">
      <div>
        <h1 class="pane-title">${o.title}</h1>
        ${o.subtitle ? html`<div class="pane-subtitle">${o.subtitle}</div>` : nothing}
      </div>
      <div class="list-page-actions">
        ${o.controls ?? nothing} ${o.onScope ? scopeFilterControl(o.scope ?? null, o.onScope) : nothing}
        ${
          o.action
            ? html`<button class="btn primary list-page-action" type="button" @click=${o.action.onClick}>
                ${icon(Plus, 15)}<span>${o.action.label}</span>
              </button>`
            : nothing
        }
      </div>
      ${
        o.search
          ? html`<label class="list-search">
              ${icon(Search, 16)}
              <input
                type="search"
                aria-label=${o.search.placeholder.replace(/…$/, "")}
                placeholder=${o.search.placeholder}
                .value=${live(o.search.value)}
                @input=${(e: Event) => o.search!.onInput((e.currentTarget as HTMLInputElement).value)}
              />
            </label>`
          : nothing
      }
    </div>
    ${o.filters ?? nothing} ${listBodyTpl(o)}
  `;
}

export function listSelect(
  label: string,
  value: string,
  options: Array<[string, string]>,
  onChange: (value: string) => void,
): TemplateResult {
  return html`<label class="list-select"
    ><span>${label}</span>${fieldSelect({
      compact: true,
      value,
      onChange,
      options: options.map(([v, text]) => html`<option value=${v} ?selected=${v === value}>${text}</option>`),
    })}</label
  >`;
}
