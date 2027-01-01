import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { Check, ChevronRight, Clock3, TriangleAlert, X } from "lucide";
import { animateDetailsToggle } from "./details-motion";
import { icon } from "./icons";
import type { ApprovalAnswer, PendingApproval } from "./core-bridge";
import {
  approvalAsk,
  approvalBatch,
  approvalCall,
  approvalHeading,
  approveLabel,
  argView,
  offeredScopes,
  type ApprovalCall,
  type ArgField,
  type ArgNode,
  type ArgView,
  type GrantScope,
} from "./approval-call";

const SCOPE_LABEL: Record<GrantScope, string> = { once: "Once", session: "This session", always: "Always" };

function grantNote(a: PendingApproval, scope: GrantScope, count: number): TemplateResult {
  if (scope === "once") return count > 1 ? html`Only these exact requests.` : html`Only this exact request.`;
  if (a.requestId.startsWith("keychain:")) return html`Stays available here until you revoke it in Keychain.`;
  if (scope === "session") return html`<b>${a.grantCovers}</b> won't ask again in this session.`;
  return html`<b>${a.grantCovers}</b> won't ask again in any session.
    ${a.grantCaution ? html`<span class="ac-caution">${a.grantCaution}</span>` : nothing} Revoke in Settings.`;
}

export interface ApprovalCardOptions {
  viewOnly: boolean;
  docked: boolean;
  typing: boolean;
  busy: boolean;
  scope: GrantScope;
  setScope: (scope: GrantScope) => void;
  decide: (decision: ApprovalAnswer) => void;
  approveAll: () => void;
  declineAll: () => void;
}

function nodeView(node: ArgNode): TemplateResult {
  switch (node.kind) {
    case "scalar":
      return html`<span class="ac-value ${node.literal ? "literal" : ""}" dir="auto">${node.text}</span>`;
    case "text":
      return html`<div class="ac-text" dir="auto" tabindex="0">${node.text}</div>`;
    case "record":
      return node.inline
        ? html`<div class="ac-inline-record">${inlineView(node.view)}</div>`
        : html`<div class="ac-record">${argsView(node.view)}</div>`;
    case "list":
      return html`<ol class="ac-list">
        ${node.items.map((item) => html`<li>${nodeView(item)}</li>`)}
      </ol>`;
  }
}

function fieldLabel(f: ArgField): TemplateResult {
  return html`<dt title=${f.full}>
    ${f.path.map((seg) => html`<span class="ac-path">${seg}</span>`)}<span>${f.label}</span>
  </dt>`;
}

function argsView(view: ArgView): TemplateResult | typeof nothing {
  if (!view.fields.length && !view.empty.length) return nothing;
  return html`${
    view.fields.length
      ? html`<dl class="ac-fields">
          ${view.fields.map(
            (f) =>
              html`<div class="ac-row ac-k-${f.node.kind}">
                ${fieldLabel(f)}
                <dd>${nodeView(f.node)}</dd>
              </div>`,
          )}
        </dl>`
      : nothing
  }
  ${view.empty.length ? html`<div class="ac-empty">Sent empty: ${view.empty.join(", ")}</div>` : nothing}`;
}

function inlineView(view: ArgView): TemplateResult {
  return html`${view.fields.map(
    (f) =>
      html`<span class="ac-pair"
        ><span class="ac-pair-key" title=${f.full}>${[...f.path, f.label].join(" ")}</span> ${nodeView(f.node)}</span
      >`,
  )}`;
}

function toolLine(call: ApprovalCall | null): TemplateResult | typeof nothing {
  if (!call) return nothing;
  return html`<span class="ac-tool" title=${call.via ? `${call.via} / ${call.tool}` : call.tool}
    >${call.via ? html`${call.via}<span class="ac-sep">/</span>` : nothing}${call.tool}</span
  >`;
}

function commandBody(a: PendingApproval): TemplateResult {
  const showMatch = a.matched && !a.command.includes(a.matched);
  return html`<pre class="ac-command">${a.command}</pre>
    ${showMatch ? html`<div class="ac-note">Matched <code>${a.matched}</code></div>` : nothing}`;
}

function approvalBody(a: PendingApproval): TemplateResult {
  const call = approvalCall(a);
  if (call) return html`${argsView(argView(call.args))}`;
  const reason = a.reason;
  return html`${commandBody(a)}
  ${reason ? html`<div class="ac-note">${reason.charAt(0).toUpperCase() + reason.slice(1)}.</div>` : nothing}`;
}

function grantChoice(approvals: PendingApproval[], o: ApprovalCardOptions): TemplateResult | typeof nothing {
  const scopes = offeredScopes(approvals);
  if (o.viewOnly || scopes.length < 2) return nothing;
  return html`<div class="ac-grant">
    <div class="settings-choice" role="radiogroup" aria-label="How long this approval lasts">
      ${scopes.map(
        (scope) =>
          html`<button
            type="button"
            role="radio"
            class="settings-choice-option ${o.scope === scope ? "selected" : ""}"
            aria-checked=${o.scope === scope ? "true" : "false"}
            ?disabled=${o.busy || o.typing}
            @click=${() => o.setScope(scope)}
          >
            ${scope === "always" && approvals[0]!.grantCaution ? html`<span class="ac-caution">${icon(TriangleAlert, 12)}</span>` : nothing}
            ${SCOPE_LABEL[scope]}
          </button>`,
      )}
    </div>
    <span class="ac-grant-note" aria-live="polite">${grantNote(approvals[0]!, o.scope, approvals.length)}</span>
  </div>`;
}

function footer(count: number, o: ApprovalCardOptions): TemplateResult | typeof nothing {
  if (o.docked || o.viewOnly) return nothing;
  return html`<div class="ac-actions">
    <button type="button" class="ac-approve" ?disabled=${o.busy} @click=${o.approveAll}>
      ${approveLabel(count, o.scope)}
    </button>
  </div>`;
}

const askers = (approvals: PendingApproval[]): Set<string | undefined> =>
  new Set(approvals.map((a) => a.subagent && a.sessionId));

function eyebrow(approvals: PendingApproval[]): TemplateResult | string {
  const count = approvals.length;
  const asker = approvals[0]!.subagent;
  if (asker && askers(approvals).size === 1)
    return html`<span class="ac-asker" dir="auto">${asker}</span> ${
        count > 1 ? `needs your approval for ${count} calls` : "needs your approval"
      }`;
  return count > 1 ? `${count} calls need your approval` : "Needs your approval";
}

function card(
  o: ApprovalCardOptions,
  cls: string,
  approvals: PendingApproval[],
  tool: ApprovalCall | null,
  body: unknown,
) {
  const n = approvals.length;
  const escape = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || e.defaultPrevented || o.busy || o.viewOnly) return;
    e.preventDefault();
    o.declineAll();
  };
  return html`<section
    class="ac-card ${cls} ${o.typing ? "declining" : ""}"
    role="group"
    aria-label="Approval"
    @keydown=${escape}
  >
    <header class="ac-head">
      <span class="ac-eyebrow">${eyebrow(approvals)}</span>
      ${toolLine(tool)}
      ${
        o.viewOnly
          ? nothing
          : html`<button
              type="button"
              class="ac-dismiss"
              aria-keyshortcuts="Escape"
              ?disabled=${o.busy}
              @click=${o.declineAll}
            >
              ${n > 1 ? "Decline all" : "Decline"}
            </button>`
      }
    </header>
    ${body} ${footer(n, o)}
  </section>`;
}

function singleCard(a: PendingApproval, o: ApprovalCardOptions): TemplateResult {
  const call = approvalCall(a);
  return card(
    o,
    "",
    [a],
    call,
    html`<h3 class="ac-title" dir="auto">${approvalHeading(a, call)}</h3>
      <div class="ac-body">${approvalBody(a)}</div>
      ${grantChoice([a], o)}`,
  );
}

function previewOf(view: ArgView): string {
  const texts = view.fields.flatMap((f) => (f.node.kind === "text" ? [f.node.text] : []));
  const scalars = view.fields.flatMap((f) => (f.node.kind === "scalar" && !f.node.literal ? [f.node.text] : []));
  const said = texts.length ? texts : scalars;
  const literals = view.fields.flatMap((f) => (f.node.kind === "scalar" ? [`${f.label}: ${f.node.text}`] : []));
  return (said.length ? said : literals).join(" · ");
}

interface Row {
  approval: PendingApproval;
  heading: string;
  preview: string;
  tool?: string;
}

function rowButton(row: Row, o: ApprovalCardOptions, approved: boolean): TemplateResult | typeof nothing {
  if (o.viewOnly) return nothing;
  const label = approved ? "Approve this one" : "Decline this one";
  const scope = approved ? { scope: "once" as const } : {};
  return html`<button
    type="button"
    class="ac-drop"
    aria-label=${label}
    title=${label}
    ?disabled=${o.busy}
    @click=${() => o.decide({ requestId: row.approval.requestId, approved, ...scope })}
  >
    ${icon(approved ? Check : X, 14)}
  </button>`;
}

function rowView(row: Row, i: number, o: ApprovalCardOptions, titled: boolean, asker?: string): TemplateResult {
  return html`<li class="ac-item ${titled ? "" : "ac-untitled"}">
    <details>
      <summary>
        <span class="ac-index">${i + 1}</span>${icon(ChevronRight, 14)}
        <span class="ac-summary">
          ${
            titled
              ? html`<span class="ac-summary-top"
                  ><span class="ac-item-title" dir="auto">${row.heading}</span
                  >${asker ? html`<span class="ac-asker" dir="auto">${asker}</span>` : nothing}${
                    row.tool ? html`<span class="ac-tool">${row.tool}</span>` : nothing
                  }</span
                >`
              : nothing
          }
          ${row.preview ? html`<span class="ac-preview" dir="auto">${row.preview}</span>` : nothing}
        </span>
      </summary>
      <div class="ac-item-body">${approvalBody(row.approval)}</div>
    </details>
    ${rowButton(row, o, true)} ${rowButton(row, o, false)}
  </li>`;
}

function rowsView(rows: Row[], o: ApprovalCardOptions, mixed: boolean): TemplateResult {
  const titled = mixed || new Set(rows.map((r) => r.heading)).size > 1 || rows.some((r) => !r.preview);
  return html`<ol class="ac-items">
    ${repeat(
      rows,
      (r) => r.approval.requestId,
      (r, i) => rowView(r, i, o, titled, mixed ? r.approval.subagent : undefined),
    )}
  </ol>`;
}

function batchCard(approvals: PendingApproval[], o: ApprovalCardOptions): TemplateResult {
  const batch = approvalBatch(approvals);
  const rows = approvals.map((a, i): Row => {
    const call = approvalCall(a);
    let preview = a.command;
    if (batch) preview = previewOf(batch.differing[i]!);
    else if (call) preview = previewOf(argView(call.args));
    return {
      approval: a,
      heading: approvalHeading(a, call),
      preview,
      ...(batch || !call ? {} : { tool: call.tool }),
    };
  });
  const mixed = askers(approvals).size > 1;
  const ask = approvalAsk(approvals[0]!);
  const common = !mixed && ask && approvals.every((a) => approvalAsk(a) === ask) ? ask : null;
  return card(
    o,
    "ac-batch",
    approvals,
    batch?.call ?? null,
    html`${common ? html`<h3 class="ac-title" dir="auto">${common}</h3>` : nothing}${rowsView(rows, o, mixed)}
    ${grantChoice(approvals, o)}`,
  );
}

export function approvalCard(approvals: PendingApproval[], o: ApprovalCardOptions): TemplateResult {
  return approvals.length === 1 ? singleCard(approvals[0]!, o) : batchCard(approvals, o);
}

export interface ApprovalReceipt {
  key: number;
  verdict: "approved" | "declined";
  scope?: GrantScope;
  text: string;
}

export function approvalReceipt(r: ApprovalReceipt): TemplateResult {
  return html`<div class="ac-receipt" data-verdict=${r.verdict} role="status">
    <span class="ac-receipt-mark" aria-hidden="true">${r.verdict === "approved" ? icon(Check, 10) : nothing}</span>
    <span class="ac-receipt-verdict">${r.verdict === "approved" ? APPROVED_LABEL[r.scope ?? "once"] : "Declined"}</span>
    <span class="ac-receipt-text" dir="auto">${r.text}</span>
  </div>`;
}

export interface ApprovalRecord {
  approved: boolean;
  command: string;
  requestId?: string;
  scope?: string;
  declined?: string;
  purpose?: string;
  summary?: string;
  grantCovers?: string;
  call?: { tool: string; input: Record<string, unknown> };
}

const APPROVED_LABEL: Record<string, string> = {
  once: "Approved",
  session: "Approved for this session",
  always: "Always approved",
};

export function approvalRecord(d: ApprovalRecord): TemplateResult {
  const a: PendingApproval = {
    requestId: d.requestId ?? "",
    command: d.command,
    ...(d.purpose ? { purpose: d.purpose } : {}),
    ...(d.summary ? { summary: d.summary } : {}),
    ...(d.call ? { call: d.call } : {}),
  };
  const call = approvalCall(a);
  const expired = d.declined === "expired";
  let verdict = expired ? "Expired" : "Declined";
  if (d.approved) verdict = APPROVED_LABEL[d.scope ?? "once"] ?? "Approved";
  const what = call || approvalAsk(a) ? approvalHeading(a, call) : d.command;
  let mark = X;
  if (d.approved) mark = Check;
  else if (expired) mark = Clock3;
  return html`<details class="tool-row tool-expandable approval-record ${d.approved ? "approved" : ""}">
    <summary class="tool-summary" @click=${animateDetailsToggle}>
      <span class="tool-icon">${icon(mark, 14)}</span>
      <span class="tool-label" title=${`${verdict}: ${what}`}
        >${verdict} <span class="tool-detail" dir="auto">${what}</span></span
      >
      <span class="activity-chevron">${icon(ChevronRight, 14)}</span>
    </summary>
    <div class="tool-disclosure approval-record-detail">
      ${call ? html`<div class="ac-note">${toolLine(call)}</div>` : nothing} ${approvalBody(a)}
      ${
        d.approved && d.grantCovers && d.scope !== "once"
          ? html`<div class="ac-note">
              Covers ${d.grantCovers} ${d.scope === "session" ? "in this session" : "in every session"}.
            </div>`
          : nothing
      }
    </div>
  </details>`;
}
