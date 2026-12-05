import { html, nothing, type TemplateResult } from "lit";
import "./trigger-list.css";
import "./trigger-detail.css";
import "./webhooks.css";
import { live } from "lit/directives/live.js";
import { ExternalLink, KeyRound, Plus, Search, Signature, Webhook, type IconNode } from "lucide";
import { connectorLogo } from "./connector-logo";
import { clockLabel, dayLabel } from "./cron-format";
import { clipWords, isPersonalScope } from "./cron-model";
import { scopeChip, scopeFilterControl } from "./contexts";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { tip } from "./tooltip";
import {
  copyField,
  factCard,
  instructionsCard,
  triggerSection,
  triggerSwitch,
  triggerTabs,
  triggerTitle,
  type TriggerKind,
} from "./trigger-ui";
import { actionSnippet, brandName, relTime } from "./ui";

type WebhookScheme = "hmac-sha256" | "github" | "slack" | "stripe" | "linear" | "token" | "standard-webhooks";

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

export interface WebhookEventView {
  receivedAt: number;
  payload: string;
  sessionId?: string;
}

interface Sender {
  value: WebhookScheme;
  label: string;
  logo?: string;
  glyph: IconNode;
  secretFrom: "here" | "sender";
  setup: string;
  guidance: string;
}

const SENDERS: Sender[] = [
  {
    value: "github",
    label: "GitHub",
    logo: "github",
    glyph: Webhook,
    secretFrom: "here",
    setup: "You'll get a URL and a secret to paste into GitHub's webhook settings.",
    guidance: "Use this URL as the payload URL and the signing secret as GitHub's webhook secret.",
  },
  {
    value: "stripe",
    label: "Stripe",
    logo: "stripe",
    glyph: Webhook,
    secretFrom: "sender",
    setup:
      "Stripe shows the signing secret once the endpoint exists. Add it there with a placeholder URL, paste the secret here, then swap in the URL you get next.",
    guidance: "Use the endpoint signing secret shown by Stripe for this destination.",
  },
  {
    value: "linear",
    label: "Linear",
    logo: "linear",
    glyph: Webhook,
    secretFrom: "sender",
    setup:
      "Linear shows the signing secret while you create the webhook there. Paste it here, then give Linear the URL you get next.",
    guidance: "Use the webhook signing secret shown by Linear. Payloads older than one minute are rejected.",
  },
  {
    value: "slack",
    label: "Slack",
    logo: "slack",
    glyph: Webhook,
    secretFrom: "sender",
    setup: "Paste your Slack app's signing secret. You'll get the request URL next.",
    guidance: "Use the Slack app signing secret. Requests older than five minutes are rejected.",
  },
  {
    value: "standard-webhooks",
    label: "Standard Webhooks",
    glyph: Webhook,
    secretFrom: "sender",
    setup: "Paste the whsec_ signing secret from the sender. You'll get the URL next.",
    guidance: "Use the whsec_ signing secret from the sender. Requests older than five minutes are rejected.",
  },
  {
    value: "hmac-sha256",
    label: "Custom, signed",
    glyph: Signature,
    secretFrom: "here",
    setup: "For any sender that signs with HMAC-SHA256. You'll get a URL and a secret.",
    guidance: "HMAC-SHA256. Send the digest in X-Signature as hex or sha256=<hex>.",
  },
  {
    value: "token",
    label: "Custom, token",
    glyph: KeyRound,
    secretFrom: "here",
    setup: "For senders that can't sign. You'll get a URL and a token to send with each request.",
    guidance:
      "For senders that cannot sign. Send the secret as Authorization: Bearer <secret>, or add ?token=<secret> to the URL when the sender cannot set headers.",
  },
];

export function senderOf(scheme: string): Sender {
  return SENDERS.find((sender) => sender.value === scheme) ?? { ...SENDERS[5]!, label: scheme };
}

function senderMark(sender: Sender): TemplateResult {
  return html`<span class="webhook-mark" data-sender=${sender.value}
    >${sender.logo ? connectorLogo(sender.logo) : icon(sender.glyph, 18)}</span
  >`;
}

function webhookTitle(w: Pick<WebhookView, "title" | "action">): string {
  return w.title?.trim() || actionSnippet(w.action);
}

interface WebhookIndexModel {
  webhooks: WebhookView[];
  total: number;
  search: string;
  scope: string | null;
  loading: boolean;
  loadError: string;
  notice: string;
}

export interface WebhookIndexHooks {
  href: (w: WebhookView) => string;
  open: (w: WebhookView, event: MouseEvent) => void;
  go: (view: TriggerKind) => void;
  search: (value: string) => void;
  scope: (scope: string | null) => void;
  toggle: (w: WebhookView) => void;
  create: () => void;
}

function webhookRow(w: WebhookView, hooks: WebhookIndexHooks): TemplateResult {
  const sender = senderOf(w.verification.scheme);
  const snippet = w.title?.trim() ? clipWords(w.action, 120) : "";
  return html`<div class="cron-row webhook-row" data-state=${w.enabled ? "on" : "paused"}>
    <a class="cron-row-main" href=${hooks.href(w)} @click=${(event: MouseEvent) => hooks.open(w, event)}>
      <span class="cron-row-when webhook-row-sender"
        >${senderMark(sender)}<span class="cron-row-sub">${sender.label}</span></span
      >
      <span class="cron-row-what">
        <span class="cron-row-title"
          ><span dir="auto">${webhookTitle(w)}</span>${
            w.lastError ? html`<span class="cron-flag" ${tip(w.lastError)}>Last delivery failed</span>` : nothing
          }</span
        >
        <span class="cron-row-snippet"
          >${isPersonalScope(w) ? nothing : scopeChip(w.ownerScopeId)}${
            snippet ? html`<span dir="auto">${snippet}</span>` : nothing
          }</span
        >
      </span>
      <span class="cron-row-next">${w.lastFiredAt ? relTime(w.lastFiredAt) : "No events yet"}</span>
    </a>
    <span class="cron-row-tail"
      >${triggerSwitch({
        on: w.enabled,
        label: `${webhookTitle(w)}: ${w.enabled ? "listening" : "off"}`,
        hint: w.enabled ? "Stop listening" : "Start listening",
        toggle: () => hooks.toggle(w),
      })}</span
    >
  </div>`;
}

function webhookGroup(label: string, rows: WebhookView[], hooks: WebhookIndexHooks): TemplateResult | typeof nothing {
  if (!rows.length) return nothing;
  return html`<section class="cron-group" aria-label=${label}>
    <h2 class="cron-group-label">${label}<span>${rows.length}</span></h2>
    <div class="cron-rows">${rows.map((w) => webhookRow(w, hooks))}</div>
  </section>`;
}

function webhookEmpty(model: WebhookIndexModel, hooks: WebhookIndexHooks): TemplateResult {
  if (model.loadError) return html`<div class="empty compact">${model.loadError}</div>`;
  if (model.loading)
    return html`<div class="cron-rows cron-skeleton" aria-label="Loading webhooks">
      ${[0, 1, 2].map(() => html`<div class="cron-row"><span></span><span></span><span></span></div>`)}
    </div>`;
  if (model.total) return html`<div class="empty compact">No webhooks match.</div>`;
  return html`<div class="cron-blank">
    <span class="webhook-blank-mark">${icon(Webhook, 30)}</span>
    <h2>Nothing is knocking yet</h2>
    <p>Give another service a URL to call, and tell ${brandName()} what to do each time it does.</p>
    <button class="btn primary" type="button" @click=${hooks.create}>${icon(Plus, 15)}<span>New webhook</span></button>
  </div>`;
}

export function webhookIndexTpl(model: WebhookIndexModel, hooks: WebhookIndexHooks): TemplateResult {
  const byRecent = (a: WebhookView, b: WebhookView) => (b.lastFiredAt ?? b.createdAt) - (a.lastFiredAt ?? a.createdAt);
  const sorted = [...model.webhooks].sort(byRecent);
  return html`<div class="trigger-page webhook-index">
    <div class="trigger-page-head">
      ${triggerTabs("webhooks", hooks.go)}
      <span class="trigger-page-actions">
        ${model.total ? scopeFilterControl(model.scope, hooks.scope) : nothing}
        ${
          model.total
            ? html`<button class="btn primary" type="button" @click=${hooks.create}>
                ${icon(Plus, 15)}<span>New webhook</span>
              </button>`
            : nothing
        }
      </span>
    </div>
    ${model.notice ? html`<div class="action-notice">${model.notice}</div>` : nothing}
    ${
      model.total
        ? html`<label class="list-search trigger-search">
            ${icon(Search, 16)}
            <input
              type="search"
              aria-label="Search webhooks"
              placeholder="Search webhooks"
              .value=${live(model.search)}
              @input=${(event: Event) => hooks.search((event.currentTarget as HTMLInputElement).value)}
            />
          </label>`
        : nothing
    }
    ${
      sorted.length
        ? html`${webhookGroup(
            "Listening",
            sorted.filter((w) => w.enabled),
            hooks,
          )}
          ${webhookGroup(
            "Off",
            sorted.filter((w) => !w.enabled),
            hooks,
          )}`
        : webhookEmpty(model, hooks)
    }
  </div>`;
}

interface WebhookDetailModel {
  now: number;
  webhook: WebhookView;
  events: WebhookEventView[] | null;
  eventsError: string;
  notice: string;
  edit: "title" | "task" | null;
  freshSecret: string | null;
}

export interface WebhookDetailHooks {
  back: () => void;
  edit: (field: "title" | "task" | null) => void;
  save: (patch: { title?: string; action?: string }) => void;
  toggle: () => void;
  create: () => void;
  retryEvents: () => void;
  dismissSecret: () => void;
}

function parsedPayload(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

function payloadDigest(payload: string): string {
  const parsed = parsedPayload(payload);
  const scalars =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.entries(parsed).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
      : [];
  if (!scalars.length) return payload.trim().slice(0, 160);
  return scalars
    .slice(0, 4)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(" · ");
}

function prettyPayload(payload: string): string {
  const parsed = parsedPayload(payload);
  return parsed === undefined ? payload : JSON.stringify(parsed, null, 2);
}

const STRIP_DAYS = 14;
const FEED_FOLD = 6;

function eventStrip(events: WebhookEventView[], now: number): TemplateResult {
  const today = new Date(now);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (STRIP_DAYS - 1)).getTime();
  const days = Array.from({ length: STRIP_DAYS }, (_, i) => {
    const from = new Date(start);
    from.setDate(from.getDate() + i);
    const until = new Date(from);
    until.setDate(until.getDate() + 1);
    const count = events.filter((e) => e.receivedAt >= from.getTime() && e.receivedAt < until.getTime()).length;
    return { at: from.getTime(), count };
  });
  const most = Math.max(1, ...days.map((day) => day.count));
  return html`<div class="run-strip-wrap">
    <div class="run-strip event-strip" role="img" aria-label=${`Events over the last ${STRIP_DAYS} days`}>
      ${days.map(
        (day) =>
          html`<span
            class="run-bar"
            data-tone=${day.count ? "ok" : "none"}
            style=${day.count ? `height:${(16 + (day.count / most) * 84).toFixed(1)}%` : ""}
            ${tip(`${dayLabel(day.at, now)} · ${day.count === 1 ? "1 event" : `${day.count} events`}`)}
          ></span>`,
      )}
    </div>
    <div class="run-strip-caption"><span>Events per day · last ${STRIP_DAYS} days</span></div>
  </div>`;
}

function eventItem(event: WebhookEventView, now: number): TemplateResult {
  return html`<li class="run" data-tone="ok">
    <span class="run-dot" aria-hidden="true"></span>
    <details class="event">
      <summary>
        <span class="run-head">
          <time class="run-when" datetime=${new Date(event.receivedAt).toISOString()}
            >${dayLabel(event.receivedAt, now)} ${clockLabel(event.receivedAt)}</time
          >
          ${
            event.sessionId
              ? html`<a class="run-open" href=${deepLinkPath(UI_BASE, "chats", event.sessionId)}
                  >Open${icon(ExternalLink, 12)}</a
                >`
              : nothing
          }
        </span>
        <span class="run-body event-digest">${payloadDigest(event.payload)}</span>
      </summary>
      <pre class="event-payload">${prettyPayload(event.payload)}</pre>
    </details>
  </li>`;
}

function eventsSection(model: WebhookDetailModel, hooks: WebhookDetailHooks): TemplateResult {
  if (model.eventsError)
    return triggerSection(
      "Events",
      html`<div class="trigger-banner" role="alert">
        <span>${model.eventsError}</span><button class="btn" @click=${hooks.retryEvents}>Retry</button>
      </div>`,
    );
  if (!model.events) return triggerSection("Events", html`<div class="hint" role="status">Loading…</div>`);
  if (!model.events.length) return triggerSection("Events", html`<div class="hint">No events yet.</div>`);
  const events = [...model.events].sort((a, b) => b.receivedAt - a.receivedAt);
  return triggerSection(
    "Events",
    html`<div class="trigger-card run-card">
      ${eventStrip(events, model.now)}
      <ol class="run-list">
        ${events.slice(0, FEED_FOLD).map((event) => eventItem(event, model.now))}
      </ol>
      ${
        events.length > FEED_FOLD
          ? html`<details class="run-earlier">
              <summary>Show ${events.length - FEED_FOLD} earlier events</summary>
              <ol class="run-list">
                ${events.slice(FEED_FOLD).map((event) => eventItem(event, model.now))}
              </ol>
            </details>`
          : nothing
      }
    </div>`,
    html`<span class="trigger-section-note">Latest ${events.length} accepted</span>`,
  );
}

function connectCard(model: WebhookDetailModel, hooks: WebhookDetailHooks): TemplateResult | typeof nothing {
  if (!model.freshSecret) return nothing;
  const sender = senderOf(model.webhook.verification.scheme);
  return html`<section class="webhook-connect" aria-label="Finish connecting">
    <h3>Two things to paste into ${sender.logo ? sender.label : "your sender"}</h3>
    <ol>
      <li>
        <span>The URL to call</span>
        ${copyField(model.webhook.url, "URL")}
      </li>
      <li>
        <span>The secret <em>Shown once. Copy it now.</em></span>
        ${copyField(model.freshSecret, "secret", true)}
      </li>
    </ol>
    <p>${sender.guidance}</p>
    <button class="btn primary" type="button" @click=${hooks.dismissSecret}>Done</button>
  </section>`;
}

export function webhookDetailTpl(model: WebhookDetailModel, hooks: WebhookDetailHooks): TemplateResult {
  const w = model.webhook;
  const sender = senderOf(w.verification.scheme);
  return html`<div class="trigger-page trigger-detail webhook-detail">
    ${listBackLink("Webhooks", hooks.back)}
    <header class="trigger-head">
      ${triggerTitle({
        title: w.title?.trim() || "Webhook",
        editing: model.edit === "title",
        editable: true,
        start: () => hooks.edit("title"),
        save: (title) => hooks.save({ title }),
        cancel: () => hooks.edit(null),
      })}
      <div class="trigger-head-actions">
        ${triggerSwitch({
          on: w.enabled,
          label: "Webhook listening",
          hint: w.enabled ? "Stop listening" : "Start listening",
          showState: true,
          toggle: hooks.toggle,
        })}
        <button class="btn" type="button" @click=${hooks.create}>${icon(Plus, 15)}<span>New webhook</span></button>
      </div>
    </header>
    ${model.notice ? html`<div class="action-notice">${model.notice}</div>` : nothing} ${connectCard(model, hooks)}
    <div class="trigger-columns">
      <div class="trigger-next">
        ${triggerSection(
          "Endpoint",
          html`<div class="trigger-card cron-when">
            <div class="cron-status" data-state=${w.enabled ? "on" : "paused"}>
              <span class="cron-status-label">${w.enabled ? "Last event" : "Off · last event"}</span>
              <span class="cron-status-value">${w.lastFiredAt ? relTime(w.lastFiredAt) : "None yet"}</span>
              ${
                w.lastFiredAt
                  ? html`<span class="cron-status-at"
                      >${dayLabel(w.lastFiredAt, model.now)} at ${clockLabel(w.lastFiredAt)}</span
                    >`
                  : nothing
              }
            </div>
            ${copyField(w.url, "URL")}
            <div class="webhook-sender">
              ${senderMark(sender)}
              <span><strong>${sender.label}</strong><span>${sender.guidance}</span></span>
            </div>
          </div>`,
        )}
      </div>
      <div class="trigger-main">
        ${instructionsCard({
          label: "Instructions",
          text: w.action,
          editing: model.edit === "task",
          editable: true,
          start: () => hooks.edit("task"),
          save: (action) => hooks.save({ action }),
          cancel: () => hooks.edit(null),
        })}
        ${eventsSection(model, hooks)}
      </div>
      <div class="trigger-more">
        ${
          w.filters?.length
            ? triggerSection(
                "Only when",
                html`<ul class="webhook-filters">
                  ${w.filters.map(
                    (filter) =>
                      html`<li>
                        <code>${filter.path}</code><span>is</span>${filter.in.map(
                          (value, i) => html`${i ? html`<span>or</span>` : nothing}<code>${value}</code>`,
                        )}
                      </li>`,
                  )}
                </ul>`,
              )
            : nothing
        }
        ${triggerSection(
          "Details",
          factCard([
            ["Lives in", scopeChip(w.ownerScopeId)],
            ["Delivers to", w.destination ? `${w.destination.type} → ${w.destination.target}` : nothing],
            ["Created", new Date(w.createdAt).toLocaleDateString([], { dateStyle: "medium" })],
            ["Secret", "Shown once, at creation"],
            ["Last delivery", w.lastDeliveryId ? copyField(w.lastDeliveryId, "delivery ID") : nothing],
            ["Last error", w.lastError ? html`<span class="webhook-error">${w.lastError}</span>` : nothing],
          ]),
        )}
      </div>
    </div>
  </div>`;
}

export interface WebhookDraft {
  scheme: WebhookScheme;
  title: string;
  action: string;
  secret: string;
  ownSecret: boolean;
  filters: string;
  more: boolean;
  error: string;
}

interface WebhookFormHooks {
  back: () => void;
  change: (patch: Partial<WebhookDraft>) => void;
  submit: () => void;
}

export function webhookFormTpl(draft: WebhookDraft, hooks: WebhookFormHooks): TemplateResult {
  const sender = senderOf(draft.scheme);
  const pasted = sender.secretFrom === "sender";
  const text = (name: keyof WebhookDraft) => (event: Event) =>
    hooks.change({ [name]: (event.currentTarget as HTMLInputElement | HTMLTextAreaElement).value });
  return html`<form
    class="trigger-page webhook-form"
    @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      hooks.submit();
    }}
  >
    ${listBackLink("Webhooks", hooks.back)}
    <h2 class="trigger-title">New webhook</h2>
    <fieldset class="webhook-step">
      <legend>Who's calling?</legend>
      <div class="webhook-senders" role="radiogroup" aria-label="Sender">
        ${SENDERS.map(
          (option) =>
            html`<button
              type="button"
              role="radio"
              class="webhook-sender-tile"
              aria-checked=${option.value === draft.scheme ? "true" : "false"}
              @click=${() => hooks.change({ scheme: option.value })}
            >
              ${senderMark(option)}<span>${option.label}</span>
            </button>`,
        )}
      </div>
      ${pasted ? nothing : html`<p class="hint">${sender.setup}</p>`}
    </fieldset>
    <label class="webhook-step">
      <span class="webhook-step-label">What should ${brandName()} do each time?</span>
      <textarea
        name="action"
        rows="4"
        placeholder="When an issue is opened, triage it and post a one-paragraph summary."
        required
        .value=${live(draft.action)}
        @input=${text("action")}
      ></textarea>
    </label>
    ${
      pasted || draft.ownSecret
        ? html`<label class="webhook-step">
            <span class="webhook-step-label">${pasted ? `Signing secret from ${sender.label}` : "Your secret"}</span>
            ${pasted ? html`<span class="hint">${sender.setup}</span>` : nothing}
            <input
              type="text"
              name="secret"
              autocomplete="off"
              spellcheck="false"
              ?required=${pasted}
              .value=${live(draft.secret)}
              @input=${text("secret")}
            />
          </label>`
        : html`<button type="button" class="link-button webhook-more" @click=${() => hooks.change({ ownSecret: true })}>
            Use your own secret instead
          </button>`
    }
    ${
      draft.more
        ? html`<label class="webhook-step">
              <span class="webhook-step-label">Name <span class="hint">2-5 words naming what it's for</span></span>
              <input
                name="title"
                placeholder="GitHub issue triage"
                .value=${live(draft.title)}
                @input=${text("title")}
              />
            </label>
            <label class="webhook-step">
              <span class="webhook-step-label"
                >Only when <span class="hint">one per line as <code>path: value1, value2</code></span></span
              >
              <textarea
                name="filters"
                rows="2"
                placeholder="action: opened, reopened"
                .value=${live(draft.filters)}
                @input=${text("filters")}
              ></textarea>
            </label>`
        : html`<button type="button" class="link-button webhook-more" @click=${() => hooks.change({ more: true })}>
            Name it, or react to only some events
          </button>`
    }
    <p class="hint">
      Events run in your personal context. Afterwards, ask ${brandName()} to route notable results to a teammate or
      channel by name.
    </p>
    <div class="form-error" role="alert">${draft.error}</div>
    <div class="trigger-card-actions"><button class="btn primary" type="submit">Create webhook</button></div>
  </form>`;
}
