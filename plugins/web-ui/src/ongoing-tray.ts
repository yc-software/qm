import "./ongoing-tray.css";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  Binoculars,
  Bot,
  ChevronRight,
  Clock,
  SquareTerminal,
  Target,
  TriangleAlert,
  Users,
  type IconNode,
} from "lucide";
import { icon } from "./icons.ts";
import { tip } from "./tooltip.ts";

export type OngoingKind = "goal" | "subagent" | "swarm" | "job" | "watch" | "cron";

export const ONGOING_ICON: Record<OngoingKind, IconNode> = {
  goal: Target,
  subagent: Bot,
  swarm: Users,
  job: SquareTerminal,
  watch: Binoculars,
  cron: Clock,
};

export const ONGOING_FOLD = { subagent: 3, job: 1, watch: 1, cron: 1 } as const;

export interface OngoingRow {
  key: string;
  kind: OngoingKind;
  title: string;
  mono?: boolean;
  mark?: TemplateResult;
  bare?: boolean;
  detail?: string;
  alert?: string;
  status?: string;
  urgent?: boolean;
  tip?: string;
  href?: string;
  onClick?: () => void;
  open?: boolean;
  actions?: TemplateResult | typeof nothing;
  actionsPinned?: boolean;
  live?: boolean;
  below?: TemplateResult | typeof nothing;
  depth?: number;
}

export function ongoingTray(
  rows: readonly OngoingRow[],
  opts: { standalone?: boolean } = {},
): TemplateResult | typeof nothing {
  if (!rows.length) return nothing;
  return html`<section class="ongoing ${opts.standalone ? "standalone" : ""}" role="list" aria-label="Ongoing work">
    ${repeat(rows, (row) => row.key, ongoingRow)}
  </section>`;
}

export function ongoingChildren(rows: readonly OngoingRow[], label: string): TemplateResult {
  return html`<div class="ongoing-children" role="list" aria-label=${label}>
    ${repeat(rows, (row) => row.key, ongoingRow)}
  </div>`;
}

export function failedMark(): TemplateResult {
  return html`<span class="ongoing-alert">${icon(TriangleAlert, 14)}</span>`;
}

export function ongoingOutput(text: string): TemplateResult {
  return html`<div class="ongoing-output"><pre>${text}</pre></div>`;
}

export function ongoingNote(text: string): TemplateResult {
  return html`<div class="ongoing-note">${text}</div>`;
}

export function ongoingAction(
  label: string,
  onClick: () => void,
  opts: { disabled?: boolean; title?: string } = {},
): TemplateResult {
  return html`<button
    type="button"
    class="ongoing-action"
    title=${opts.title ?? nothing}
    ?disabled=${opts.disabled ?? false}
    @click=${onClick}
  >
    ${label}
  </button>`;
}

export function ongoingIconAction(
  node: IconNode,
  label: string,
  onClick: () => void,
  opts: { disabled?: boolean } = {},
): TemplateResult {
  return html`<button
    type="button"
    class="ongoing-action icon-only"
    aria-label=${label}
    ${tip(label)}
    ?disabled=${opts.disabled ?? false}
    @click=${onClick}
  >
    ${icon(node, 13)}
  </button>`;
}

function ongoingRow(row: OngoingRow): TemplateResult {
  const disclosure = row.open !== undefined;
  const content = html`${row.bare ? nothing : html`<span class="ongoing-mark">${row.mark ?? icon(ONGOING_ICON[row.kind], 14)}</span>`}
    <span class="ongoing-title ${row.mono ? "mono" : ""}" dir="auto">${row.title}</span>
    ${row.detail ? html`<span class="ongoing-detail" dir="auto">${row.detail}</span>` : nothing}
    ${disclosure ? html`<span class="ongoing-caret">${icon(ChevronRight, 14)}</span>` : nothing}
    ${
      row.alert || row.status
        ? html`<span class="ongoing-status"
            >${row.alert ? html`<span class="ongoing-alert">${row.alert}</span>` : nothing}${
              row.alert && row.status ? " · " : nothing
            }${row.status ?? nothing}</span
          >`
        : nothing
    }`;
  const hint = row.tip ? tip(row.tip) : nothing;
  let main: TemplateResult;
  if (row.href) main = html`<a class="ongoing-main" href=${row.href} ${hint}>${content}</a>`;
  else if (row.onClick)
    main = html`<button
      type="button"
      class="ongoing-main"
      aria-expanded=${disclosure ? String(row.open) : nothing}
      ${hint}
      @click=${row.onClick}
    >
      ${content}
    </button>`;
  else main = html`<div class="ongoing-main" ${hint}>${content}</div>`;
  const hasActions = Boolean(row.actions && row.actions !== nothing);
  const classes = [
    "ongoing-row",
    `kind-${row.kind}`,
    row.bare ? "bare" : "",
    row.urgent ? "urgent" : "",
    row.open ? "open" : "",
    hasActions && (row.href || row.onClick) && !row.actionsPinned ? "swap-actions" : "",
  ];
  return html`<div
    class=${classes.filter(Boolean).join(" ")}
    role="listitem"
    aria-live=${row.live ? "polite" : nothing}
    style=${`--ongoing-depth:${row.depth ?? 0}`}
  >
    <div class="ongoing-head">
      ${main} ${hasActions ? html`<span class="ongoing-actions">${row.actions}</span>` : nothing}
    </div>
    ${row.below ?? nothing}
  </div>`;
}
