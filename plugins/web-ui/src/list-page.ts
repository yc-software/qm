import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { ArrowLeft, Plus, Search } from "lucide";
import { icon } from "./icons";
import { scopeFilterControl } from "./contexts";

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

export interface Starter {
  icon: string;
  title: string;
  detail: string;
  run: () => void;
}

export interface Starters {
  heading: string;
  items: Starter[];
}

export function startersTpl(starters: Starters): TemplateResult {
  return html`<section class="starters" aria-label=${starters.heading}>
    <h2>${starters.heading}</h2>
    <div class="starter-grid">
      ${starters.items.map(
        (starter) =>
          html`<button class="starter" type="button" @click=${starter.run}>
            <span class="starter-icon" aria-hidden="true">${starter.icon}</span>
            <span class="starter-title">${starter.title}</span>
            <span class="starter-detail">${starter.detail}</span>
          </button>`,
      )}
    </div>
  </section>`;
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
  starters?: Starters;
}

function listBodyTpl(o: ListPageOpts): TemplateResult {
  const groups = (o.groups ?? []).filter((group) => group.rows.length);
  const starters = o.starters ? startersTpl(o.starters) : nothing;
  if (groups.length)
    return html`${o.rows.length ? listRowsTpl(o.rows) : nothing}${listGroupsTpl(
      groups.map((group) => ({ label: group.label, heading: group.heading, body: listRowsTpl(group.rows) })),
    )}${starters}`;
  if (o.rows.length) return html`${listRowsTpl(o.rows)}${starters}`;
  return o.starters ? html`${starters}` : html`<div class="empty compact">${o.empty}</div>`;
}

export type ListPageHeadOpts = Pick<
  ListPageOpts,
  "title" | "subtitle" | "scope" | "onScope" | "action" | "controls" | "search"
>;

export function listPageHeadTpl(o: ListPageHeadOpts): TemplateResult {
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
  `;
}

export function listPageTpl(o: ListPageOpts): TemplateResult {
  return html`${listPageHeadTpl(o)} ${o.filters ?? nothing} ${listBodyTpl(o)}`;
}
