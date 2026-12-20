import { html, nothing, render, type TemplateResult } from "lit";
import { Check, ChevronDown, Pencil, Plus } from "lucide";
import { live } from "lit/directives/live.js";
import { api } from "./core-fetch";
import { errMessage } from "../../chassis/src/errors";
import { actionSnippet, closeFormMenus, copyText, relTime, setFormMenuValue, toggleFormMenu } from "./ui";
import { icon } from "./icons";
import { listBackLink, listPageTpl } from "./list-page";
import { draftIdea, ideasFor } from "./tab-starters";
import { aboutTab } from "./browse";
import { ensureContexts, scopeChip } from "./contexts";
import { appState } from "./shell";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { tip } from "./tooltip";

export interface WebhookView {
  id: string;
  ownerScopeId: string;
  owner: string;
  title?: string;
  action: string;
  verification: { scheme: string; secret?: string };
  filters?: Array<{ path: string; in: string[] }>;
  destination?: { type: string; target: string } | null;
  enabled: boolean;
  createdAt: number;
  lastFiredAt?: number;
  lastDeliveryId?: string;
  lastError?: string;
  url: string;
}

type WebhookScheme = "hmac-sha256" | "github" | "slack" | "stripe" | "linear" | "token" | "standard-webhooks";

const WEBHOOK_SCHEMES: Array<{ value: WebhookScheme; label: string; guidance: string }> = [
  {
    value: "hmac-sha256",
    label: "Generic HMAC-SHA256",
    guidance: "Send the digest in X-Signature as hex or sha256=<hex>.",
  },
  {
    value: "github",
    label: "GitHub",
    guidance: "Use this URL as the payload URL and the signing secret as GitHub's webhook secret.",
  },
  {
    value: "slack",
    label: "Slack",
    guidance: "Use the Slack app signing secret. Requests older than five minutes are rejected.",
  },
  {
    value: "stripe",
    label: "Stripe",
    guidance: "Use the endpoint signing secret shown by Stripe for this destination.",
  },
  {
    value: "linear",
    label: "Linear",
    guidance: "Use the webhook signing secret shown by Linear. Payloads older than one minute are rejected.",
  },
  {
    value: "token",
    label: "Token (no signature)",
    guidance:
      "For senders that cannot sign. Send the secret as Authorization: Bearer <secret>, or add ?token=<secret> to the URL when the sender cannot set headers.",
  },
  {
    value: "standard-webhooks",
    label: "Standard Webhooks",
    guidance: "Use the whsec_ signing secret from the sender. Requests older than five minutes are rejected.",
  },
];

let webhookList: WebhookView[] = [];
let webhooksScope: string | null = null;
let webhooksPageHost: HTMLElement | null = null;
let webhooksLoading = false;
let webhooksNotice = "";
let webhooksSearch = "";
let webhookRefreshSeq = 0;
let pendingWebhookId: string | null = null;
let webhooksNoticeSticky = "";

export function resetActiveWebhook(): void {
  webhooksScope = null;
}

export function openWebhookById(id: string): void {
  pendingWebhookId = id;
}

function syncWebhookUrl(webhookId: string | null, push = false): void {
  if (appState.currentView !== "webhooks") return;
  const next = deepLinkPath(UI_BASE, "webhooks", null, null, webhookId);
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

export function routeWebhooksHistory(webhookId: string | null): void {
  if (appState.currentView !== "webhooks") return;
  const webhook = webhookId ? webhookList.find((w) => w.id === webhookId) : undefined;
  if (webhook) openWebhook(webhook);
  else drawWebhooksPage();
}

async function refreshWebhooks(opts: { showLoading?: boolean } = {}): Promise<boolean> {
  const seq = ++webhookRefreshSeq;
  if (opts.showLoading) {
    webhooksLoading = true;
    webhooksNotice = "";
  }
  try {
    const r = await api<{ webhooks: WebhookView[] }>("/api/webhooks");
    if (seq !== webhookRefreshSeq) return false;
    webhookList = r.webhooks ?? [];
    webhooksNotice = "";
    return true;
  } catch (e) {
    if (seq !== webhookRefreshSeq) return false;
    webhooksNotice = errMessage(e, "Failed to load webhooks.");
    return false;
  } finally {
    if (seq === webhookRefreshSeq) webhooksLoading = false;
  }
}

export async function renderWebhooksPage(): Promise<void> {
  if (appState.currentView !== "webhooks") return;
  await ensureContexts();
  drawWebhooksPage();
  const loaded = await refreshWebhooks({ showLoading: webhookList.length === 0 });
  const wanted = pendingWebhookId;
  pendingWebhookId = null;
  if (appState.currentView !== "webhooks") return;
  if (!loaded) return drawWebhooksPage();
  const webhook = wanted ? webhookList.find((w) => w.id === wanted) : undefined;
  if (wanted && !webhook) {
    webhooksNoticeSticky = "That webhook wasn't found, or you don't have access to it.";
  }
  if (webhook) openWebhook(webhook);
  else drawWebhooksPage();
}

function drawWebhooksPage(): void {
  if (appState.currentView !== "webhooks" || !appState.mainEl) return;
  syncWebhookUrl(null);
  if (!webhooksPageHost || webhooksPageHost.parentElement !== appState.mainEl) {
    webhooksPageHost = document.createElement("div");
    webhooksPageHost.className = "pane webhooks-page";
    appState.mainEl.replaceChildren(webhooksPageHost);
  }
  const rows = [...webhookList]
    .filter((w) => (webhooksScope ? w.ownerScopeId === webhooksScope : true))
    .filter(
      (w) =>
        !webhooksSearch.trim() ||
        `${w.title ?? ""} ${w.action} ${w.verification.scheme}`
          .toLowerCase()
          .includes(webhooksSearch.trim().toLowerCase()),
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((w) => webhookPageRow(w));
  const nothingYet = "No webhooks yet.";
  let empty = nothingYet;
  if (webhooksNotice) empty = webhooksNotice;
  else if (webhooksLoading && webhookList.length === 0) empty = "Loading webhooks…";
  else if (webhooksScope) empty = "No webhooks in this context.";
  const noticeRow = webhooksNoticeSticky ? [html`<div class="action-notice">${webhooksNoticeSticky}</div>`] : [];
  webhooksNoticeSticky = "";
  render(
    listPageTpl({
      title: "Webhooks",
      subtitle: aboutTab("webhooks"),
      scope: webhooksScope,
      onScope: (s) => {
        webhooksScope = s;
        drawWebhooksPage();
      },
      action: { label: "New webhook", onClick: showNewWebhook },
      search: {
        value: webhooksSearch,
        placeholder: "Search webhooks",
        onInput: (value) => {
          webhooksSearch = value;
          drawWebhooksPage();
        },
      },
      rows: [...noticeRow, ...rows],
      empty,
      starters:
        !webhookList.length && empty === nothingYet
          ? { heading: "Suggested webhooks", ideas: ideasFor("webhooks"), run: draftIdea }
          : undefined,
    }),
    webhooksPageHost,
  );
}

function webhookPageRow(w: WebhookView): TemplateResult {
  let lastRun = "never fired";
  if (w.lastError) lastRun = "error";
  else if (w.lastFiredAt) lastRun = relTime(w.lastFiredAt);
  return html`
    <a
      class="list-row"
      href=${deepLinkPath(UI_BASE, "webhooks", null, null, w.id)}
      @click=${(event: MouseEvent) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        openWebhook(w, { push: true });
      }}
    >
      <span class="list-row-title" dir="auto">${w.title?.trim() || actionSnippet(w.action)}</span>
      <span class="list-row-meta">
        ${scopeChip(w.ownerScopeId)}
        <span class="badge">${w.verification.scheme}</span>
        <span class="badge">${w.enabled ? "enabled" : "disabled"}</span>
        <span class="list-row-date">${lastRun}</span>
      </span>
    </a>
  `;
}

function copyRow(text: string) {
  return html`
    <div class="copyrow">
      <code class="mono">${text}</code>
      <button class="btn" @click=${(e: Event) => void copyText(text, e.currentTarget as HTMLButtonElement)}>
        <span>Copy</span>
      </button>
    </div>
  `;
}

function webhookTitleTpl(w: WebhookView, editing: boolean): TemplateResult {
  const title = w.title?.trim() || "Webhook";
  if (editing)
    return html`<form
      class="cron-title-form"
      @submit=${(e: SubmitEvent) => void saveWebhookTitle(e, w)}
      @keydown=${(e: KeyboardEvent) => e.key === "Escape" && openWebhook(w)}
    >
      <input name="title" aria-label="Title" .value=${live(w.title ?? "")} required />
      <button class="btn" type="button" @click=${() => openWebhook(w)}>Cancel</button>
      <button class="btn primary" type="submit">Save</button>
    </form>`;
  return html`<h2 class="cron-title" dir="auto">
    <button
      class="cron-title-button"
      type="button"
      ${tip("Rename")}
      @click=${() => openWebhook(w, { editing: "title" })}
    >
      <span>${title}</span>${icon(Pencil, 14)}
    </button>
  </h2>`;
}

async function saveWebhookTitle(event: SubmitEvent, w: WebhookView): Promise<void> {
  event.preventDefault();
  const control = (event.currentTarget as HTMLFormElement).elements.namedItem("title") as HTMLInputElement;
  const title = control.value.trim();
  if (!title) return control.focus();
  await saveWebhookPatch(w, { title }, "Couldn't rename webhook.");
}

async function saveWebhookPatch(w: WebhookView, patch: Record<string, unknown>, failure: string): Promise<void> {
  let notice = "";
  try {
    await api(`/api/webhooks/${encodeURIComponent(w.id)}/update`, { method: "POST", body: JSON.stringify(patch) });
  } catch (e) {
    notice = errMessage(e, failure);
  }
  await refreshWebhooks();
  if (notice) webhooksNotice = notice;
  openWebhook(webhookList.find((x) => x.id === w.id) ?? w);
}

type WebhookEditField = "title" | "action" | "filters";

function plainFilterText(s: string, forbidden: string[]): boolean {
  return s !== "" && s === s.trim() && !s.startsWith("{") && !forbidden.some((c) => s.includes(c));
}

function formatWebhookFilters(filters: WebhookView["filters"]): string {
  return (filters ?? [])
    .map((f) =>
      plainFilterText(f.path, [":", "\n"]) && f.in.every((v) => plainFilterText(v, [",", "\n"]))
        ? `${f.path}: ${f.in.join(", ")}`
        : JSON.stringify({ path: f.path, in: f.in }),
    )
    .join("\n");
}

async function saveWebhookField(event: SubmitEvent, w: WebhookView, field: "action" | "filters"): Promise<void> {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const control = form.elements.namedItem(field) as HTMLTextAreaElement;
  const errSlot = form.querySelector(".form-error");
  if (field === "action") {
    const action = control.value.trim();
    if (!action) return control.focus();
    return saveWebhookPatch(w, { action }, "Couldn't save the action.");
  }
  let filters: Array<{ path: string; in: string[] }>;
  try {
    filters = parseWebhookFilters(control.value);
  } catch (err) {
    if (errSlot) errSlot.textContent = errMessage(err, "Invalid filters.");
    return;
  }
  await saveWebhookPatch(w, { filters }, "Couldn't save the filters.");
}

function webhookEditableField(w: WebhookView, field: "action" | "filters", editing: boolean): TemplateResult {
  const label = field === "action" ? "Action" : "Filters";
  const text = field === "action" ? w.action : formatWebhookFilters(w.filters);
  if (editing)
    return html`<div class="field">
      <label
        >${label}${field === "filters" ? html` <span class="hint">(one per line as <code>path: value1, value2</code>)</span>` : nothing}</label
      >
      <form
        class="cron-card cron-task-form"
        @submit=${(e: SubmitEvent) => void saveWebhookField(e, w, field)}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === "Escape") openWebhook(w);
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.currentTarget as HTMLFormElement).requestSubmit();
        }}
      >
        <textarea
          name=${field}
          rows=${field === "action" ? 6 : 2}
          aria-label=${label}
          placeholder=${field === "filters" ? "action: opened, reopened" : ""}
          .value=${text}
        ></textarea>
        <div class="form-error"></div>
        <div class="cron-card-actions">
          <button class="btn" type="button" @click=${() => openWebhook(w)}>Cancel</button>
          <button class="btn primary" type="submit">Save</button>
        </div>
      </form>
    </div>`;
  return html`<div class="field">
    <div class="field-head">
      <label>${label}</label>
      <button class="link-button" type="button" @click=${() => openWebhook(w, { editing: field })}>Edit</button>
    </div>
    <div class="value pre" dir="auto">${text || "None — every event fires."}</div>
  </div>`;
}

function openWebhook(w: WebhookView, opts: { push?: boolean; editing?: WebhookEditField } = {}): void {
  if (!appState.mainEl) return;
  const editingTitle = opts.editing === "title";
  syncWebhookUrl(w.id, opts.push);
  const eventsHost = document.createElement("section");
  const notice = webhooksNotice || webhooksNoticeSticky;
  webhooksNotice = "";
  webhooksNoticeSticky = "";
  const host = document.createElement("div");
  host.className = "resource-pane";
  render(
    html`
      <div class="resource-detail">
        ${listBackLink("Webhooks", drawWebhooksPage)}
        <div class="resource-heading">
          ${webhookTitleTpl(w, editingTitle)}
          <button class="btn" @click=${showNewWebhook}>${icon(Plus, 15)}<span>New webhook</span></button>
        </div>
        ${notice ? html`<div class="action-notice">${notice}</div>` : nothing}
        <div class="field">
          <label>Context</label>
          <div class="value">${scopeChip(w.ownerScopeId)}</div>
        </div>
        ${webhookEditableField(w, "action", opts.editing === "action")}
        <div class="field">
          <label>Verification</label>
          <div class="value">${w.verification.scheme}</div>
        </div>
        <div class="field">
          <label>Status</label>
          <div class="value">${w.enabled ? "Enabled" : "Disabled"}</div>
        </div>
        <div class="field">
          <label>Inbound URL</label>
          ${copyRow(w.url)}
          <div class="hint">Configure your sender (GitHub / Stripe / Slack / …) to POST events here.</div>
        </div>
        ${webhookEditableField(w, "filters", opts.editing === "filters")}
        ${
          w.destination
            ? html`<div class="field">
                <label>Destination</label>
                <div class="value">${w.destination.type} → ${w.destination.target}</div>
              </div>`
            : ""
        }
        <div class="field">
          <label>Last fired</label>
          <div class="value">${w.lastFiredAt ? new Date(w.lastFiredAt).toLocaleString() : "Never"}</div>
        </div>
        ${
          w.lastDeliveryId
            ? html`<div class="field">
                <label>Last delivery ID</label>
                <div class="value mono">${w.lastDeliveryId}</div>
              </div>`
            : nothing
        }
        ${
          w.lastError
            ? html`<div class="field">
                <label>Last error</label>
                <div class="value" style="color:var(--destructive,#c00)">${w.lastError}</div>
              </div>`
            : ""
        }
        ${eventsHost}
        <div class="actions">
          ${
            w.enabled
              ? html`<button class="btn danger" @click=${() => void setWebhookEnabled(w.id, false)}>Disable</button>`
              : html`<button class="btn" @click=${() => void setWebhookEnabled(w.id, true)}>Re-enable</button>`
          }
        </div>
      </div>
    `,
    host,
  );
  appState.mainEl.replaceChildren(host);
  if (editingTitle) host.querySelector<HTMLInputElement>('.cron-title-form input[name="title"]')?.focus();
  else if (opts.editing) host.querySelector<HTMLTextAreaElement>(`textarea[name="${opts.editing}"]`)?.focus();
  void loadWebhookEvents(w.id, eventsHost);
}

interface WebhookEventView {
  receivedAt: number;
  payload: string;
  sessionId?: string;
}

async function loadWebhookEvents(id: string, host: HTMLElement): Promise<void> {
  render(
    html`<h3>Message history</h3>
      <p class="hint" role="status">Loading messages…</p>`,
    host,
  );
  try {
    const { events } = await api<{ events: WebhookEventView[] }>(`/api/webhooks/${encodeURIComponent(id)}/events`);
    if (!host.isConnected) return;
    render(
      html`
        <h3>Message history</h3>
        <p class="hint">
          Latest 50 accepted events. Payloads show what was passed to the agent, capped at 16,000 characters. Earlier
          events are not backfilled.
        </p>
        ${
          events.length
            ? events.map(
                (event) => html`
                  <details class="code-card">
                    <summary class="tool-payload-label">
                      <time datetime=${new Date(event.receivedAt).toISOString()}
                        >${new Date(event.receivedAt).toLocaleString()}</time
                      >
                    </summary>
                    <pre class="tool-payload-body">${event.payload}</pre>
                    <div class="code-card-foot">
                      ${event.sessionId ? html`<a class="btn" href=${deepLinkPath(UI_BASE, "chats", event.sessionId)}>Open session</a>` : html`<span class="hint">No session available.</span>`}
                    </div>
                  </details>
                `,
              )
            : html`<p class="hint">No messages recorded yet.</p>`
        }
      `,
      host,
    );
  } catch (error) {
    if (!host.isConnected) return;
    render(
      html`<h3>Message history</h3>
        <p role="alert">${errMessage(error, "Couldn't load messages.")}</p>
        <button class="btn" @click=${() => void loadWebhookEvents(id, host)}>Retry</button>`,
      host,
    );
  }
}

async function setWebhookEnabled(id: string, enabled: boolean): Promise<void> {
  let notice: string;
  try {
    await api(`/api/webhooks/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`, { method: "POST" });
    notice = enabled ? "Webhook re-enabled." : "Webhook disabled.";
  } catch (e) {
    notice = errMessage(e, enabled ? "Couldn't re-enable webhook." : "Couldn't disable webhook.");
  }
  await refreshWebhooks();
  webhooksNotice = notice;
  const w = webhookList.find((x) => x.id === id);
  if (w) openWebhook(w);
  else drawWebhooksPage();
}

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

function webhookForm() {
  return html`
    <form class="resource-form" @submit=${onCreateWebhook}>
      ${listBackLink("Webhooks", drawWebhooksPage)}
      <h2>New webhook</h2>
      <label
        >Title <span class="hint">(2-5 words naming what it's for)</span>
        <input name="title" placeholder="GitHub issue triage" />
      </label>
      <label
        >Action <span class="hint">(what the agent should do for each event)</span>
        <textarea
          name="action"
          rows="4"
          placeholder="When a GitHub issue is opened, triage it and post a one-paragraph summary."
          required
        ></textarea>
      </label>
      <label>
        Verification scheme
        <div class="menu-control form-menu-control scheme-control">
          <input type="hidden" name="scheme" value="hmac-sha256" />
          <button class="menu-button" type="button" aria-haspopup="menu" aria-expanded="false" @click=${toggleFormMenu}>
            <span class="menu-label">hmac-sha256</span>
            ${icon(ChevronDown, 14)}
          </button>
          <div class="menu-popover" role="menu" hidden>
            <div class="menu-title">Verification</div>
            ${WEBHOOK_SCHEMES.map(
              (scheme) => html`
                <button
                  class="menu-option ${scheme.value === "hmac-sha256" ? "active" : ""}"
                  type="button"
                  data-value=${scheme.value}
                  role="menuitemradio"
                  aria-checked=${scheme.value === "hmac-sha256" ? "true" : "false"}
                  @click=${(e: Event) => selectWebhookScheme(e, scheme.value)}
                >
                  <span>${scheme.label}</span>
                  ${scheme.value === "hmac-sha256" ? icon(Check, 15) : nothing}
                </button>
              `,
            )}
          </div>
        </div>
        <span class="hint webhook-scheme-guidance">${WEBHOOK_SCHEMES[0]!.guidance}</span>
      </label>
      <label
        >Secret <span class="hint">(leave blank to auto-generate)</span>
        <div class="copyrow">
          <input type="text" name="secret" placeholder="auto-generated if blank" />
          <button type="button" class="btn" @click=${fillGeneratedSecret}>Generate</button>
        </div>
      </label>
      <label
        >Filters <span class="hint">(optional; one per line as <code>path: value1, value2</code>)</span>
        <textarea name="filters" rows="2" placeholder="action: opened, reopened"></textarea>
      </label>
      <p class="hint">
        The event runs in your personal context. After creation, ask the agent to route notable results to a teammate or
        channel by name.
      </p>
      <div class="form-error"></div>
      <div class="actions"><button class="btn primary" type="submit">Create webhook</button></div>
    </form>
  `;
}

function showNewWebhook(): void {
  if (!appState.mainEl) return;
  const host = document.createElement("div");
  host.className = "resource-pane";
  render(webhookForm(), host);
  appState.mainEl.replaceChildren(host);
}

function selectWebhookScheme(e: Event, scheme: WebhookScheme): void {
  e.stopPropagation();
  const control = (e.currentTarget as HTMLElement).closest(".scheme-control") as HTMLElement | null;
  const form = control?.closest("form");
  setFormMenuValue(control, scheme, WEBHOOK_SCHEMES.find((s) => s.value === scheme)?.label ?? scheme);
  applyWebhookScheme(form, scheme);
  closeFormMenus();
}

function applyWebhookScheme(form: Element | null | undefined, scheme: string): void {
  const guidance = form?.querySelector(".webhook-scheme-guidance");
  if (guidance) guidance.textContent = WEBHOOK_SCHEMES.find((candidate) => candidate.value === scheme)?.guidance ?? "";
}

function fillGeneratedSecret(e: Event): void {
  const form = (e.currentTarget as HTMLElement).closest("form");
  const secret = form?.querySelector('input[name="secret"]') as HTMLInputElement | null;
  if (secret && !secret.disabled) secret.value = randomHex(32);
}

function parseWebhookFilters(text: string): Array<{ path: string; in: string[] }> {
  const out: Array<{ path: string; in: string[] }> = [];
  for (const line of text.split("\n")) {
    const idx = line.indexOf(":");
    if (!line.trim()) continue;
    if (line.trim().startsWith("{")) {
      out.push(parseJsonFilter(line));
      continue;
    }
    if (idx < 1) throw new Error(`Invalid filter: "${line}". Use path: value1, value2.`);
    const path = line.slice(0, idx).trim();
    const values = line
      .slice(idx + 1)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!path || values.length === 0) throw new Error(`Invalid filter: "${line}". Both path and value are required.`);
    out.push({ path, in: values });
  }
  return out;
}

function parseJsonFilter(line: string): { path: string; in: string[] } {
  let f: { path?: unknown; in?: unknown };
  try {
    f = JSON.parse(line) as typeof f;
  } catch (err) {
    throw new Error(`Invalid filter: "${line}". ${errMessage(err, "Not valid JSON.")}`, { cause: err });
  }
  const values = f.in;
  if (typeof f.path !== "string" || !f.path || !Array.isArray(values) || values.length === 0)
    throw new Error(`Invalid filter: "${line}". Use {"path": "…", "in": ["…"]}.`);
  if (!values.every((v): v is string => typeof v === "string"))
    throw new Error(`Invalid filter: "${line}". Values must be strings.`);
  return { path: f.path, in: values };
}

async function onCreateWebhook(e: Event): Promise<void> {
  e.preventDefault();
  const form = e.currentTarget as HTMLFormElement;
  const errSlot = form.querySelector(".form-error") as HTMLElement | null;
  const field = (n: string) =>
    (form.querySelector(`[name="${n}"]`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value ??
    "";
  const action = field("action").trim();
  const scheme = field("scheme") || "hmac-sha256";
  const secret = field("secret").trim();
  let filters: Array<{ path: string; in: string[] }>;
  if (errSlot) errSlot.textContent = "";
  if (!action) {
    if (errSlot) errSlot.textContent = "An action is required.";
    return;
  }
  try {
    filters = parseWebhookFilters(field("filters"));
  } catch (err) {
    if (errSlot) errSlot.textContent = errMessage(err, "Invalid filters.");
    return;
  }
  const title = field("title").trim();
  const payload: Record<string, unknown> = {
    ...(title ? { title } : {}),
    action,
    verification: { scheme, ...(secret ? { secret } : {}) },
  };
  if (filters.length) payload.filters = filters;
  try {
    const r = await api<{ webhook: WebhookView; url: string }>("/api/webhooks", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    await refreshWebhooks();
    showWebhookCreated(r.webhook, r.url);
  } catch (err) {
    if (errSlot) errSlot.textContent = errMessage(err, "create failed");
  }
}

function showWebhookCreated(w: WebhookView, url: string): void {
  if (!appState.mainEl) return;
  const host = document.createElement("div");
  host.className = "resource-pane";
  const secret = w.verification.secret;
  render(
    html`
      <div class="resource-detail">
        ${listBackLink("Webhooks", drawWebhooksPage)}
        <h2>Webhook created ✓</h2>
        <div class="warn">Copy the secret now. It won't be shown again.</div>
        <div class="field">
          <label>Inbound URL</label>
          ${copyRow(url)}
          <div class="hint">Point your sender at this URL.</div>
        </div>
        ${
          secret && secret !== "***"
            ? html`<div class="field">
                <label>Secret</label>
                ${copyRow(secret)}
                <div class="hint">${WEBHOOK_SCHEMES.find((s) => s.value === w.verification.scheme)?.guidance}</div>
              </div>`
            : html`<div class="field">
                <div class="hint">No signing secret for scheme <code>${w.verification.scheme}</code>.</div>
              </div>`
        }
        <div class="actions">
          <button class="btn" @click=${() => openWebhook(webhookList.find((x) => x.id === w.id) ?? w)}>Done</button>
        </div>
      </div>
    `,
    host,
  );
  appState.mainEl.replaceChildren(host);
}
