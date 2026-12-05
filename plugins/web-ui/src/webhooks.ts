import { render } from "lit";
import { api } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { ensureContexts } from "./contexts";
import { appState, switchView } from "./shell";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import {
  senderOf,
  webhookDetailTpl,
  webhookFormTpl,
  webhookIndexTpl,
  type WebhookDetailHooks,
  type WebhookDraft,
  type WebhookEventView,
  type WebhookIndexHooks,
  type WebhookView,
} from "./webhook-views";

let webhookList: WebhookView[] = [];
let webhooksScope: string | null = null;
let pageHost: HTMLElement | null = null;
let loading = false;
let loadError = "";
let notice = "";
let search = "";
let refreshSeq = 0;
let pendingWebhookId: string | null = null;
let activeId: string | null = null;
let edit: "title" | "task" | null = null;
let draft: WebhookDraft | null = null;
let fresh: { id: string; secret: string } | null = null;
let indexScroll = 0;
const events = new Map<string, WebhookEventView[] | Error>();

export function resetActiveWebhook(): void {
  webhooksScope = null;
  activeId = null;
  edit = null;
  draft = null;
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
  else showIndex();
}

async function refreshWebhooks(opts: { showLoading?: boolean } = {}): Promise<boolean> {
  const seq = ++refreshSeq;
  if (opts.showLoading) {
    loading = true;
    loadError = "";
  }
  try {
    const r = await api<{ webhooks: WebhookView[] }>("/api/webhooks");
    if (seq !== refreshSeq) return false;
    webhookList = r.webhooks ?? [];
    loadError = "";
    return true;
  } catch (e) {
    if (seq !== refreshSeq) return false;
    loadError = errMessage(e, "Failed to load webhooks.");
    return false;
  } finally {
    if (seq === refreshSeq) loading = false;
  }
}

export async function renderWebhooksPage(): Promise<void> {
  if (appState.currentView !== "webhooks") return;
  await ensureContexts();
  showIndex();
  const loaded = await refreshWebhooks({ showLoading: webhookList.length === 0 });
  const wanted = pendingWebhookId;
  pendingWebhookId = null;
  if (appState.currentView !== "webhooks") return;
  if (!loaded) return showIndex();
  const webhook = wanted ? webhookList.find((w) => w.id === wanted) : undefined;
  if (wanted && !webhook) notice = "That webhook wasn't found, or you don't have access to it.";
  if (webhook) openWebhook(webhook);
  else showIndex();
}

function host(): HTMLElement | null {
  if (appState.currentView !== "webhooks" || !appState.mainEl) return null;
  if (!pageHost || pageHost.parentElement !== appState.mainEl) {
    pageHost = document.createElement("div");
    pageHost.className = "pane webhooks-page";
    appState.mainEl.replaceChildren(pageHost);
  }
  return pageHost;
}

const indexHooks: WebhookIndexHooks = {
  href: (w) => deepLinkPath(UI_BASE, "webhooks", null, null, w.id),
  open: (w, event) => {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    openWebhook(w, { push: true });
  },
  go: (view) => switchView(view),
  search: (value) => {
    search = value;
    drawIndex();
  },
  scope: (scope) => {
    webhooksScope = scope;
    drawIndex();
  },
  toggle: (w) => void setWebhookEnabled(w.id, !w.enabled),
  create: showNewWebhook,
};

function showIndex(): void {
  const restore = activeId !== null || draft !== null;
  if (restore) notice = "";
  activeId = null;
  edit = null;
  draft = null;
  drawIndex();
  if (restore && pageHost) pageHost.scrollTop = indexScroll;
}

function drawIndex(): void {
  const root = host();
  if (!root) return;
  syncWebhookUrl(null);
  const needle = search.trim().toLowerCase();
  const webhooks = webhookList
    .filter((w) => (webhooksScope ? w.ownerScopeId === webhooksScope : true))
    .filter(
      (w) =>
        !needle ||
        `${w.title ?? ""} ${w.action} ${senderOf(w.verification.scheme).label} ${w.verification.scheme}`
          .toLowerCase()
          .includes(needle),
    );
  render(
    webhookIndexTpl(
      { webhooks, total: webhookList.length, search, scope: webhooksScope, loading, loadError, notice },
      indexHooks,
    ),
    root,
  );
}

function leaveIndex(): void {
  if (activeId === null && draft === null && pageHost) indexScroll = pageHost.scrollTop;
}

function openWebhook(w: WebhookView, opts: { push?: boolean } = {}): void {
  const switching = activeId !== w.id;
  if (switching) {
    leaveIndex();
    edit = null;
    notice = "";
  }
  draft = null;
  activeId = w.id;
  syncWebhookUrl(w.id, opts.push);
  drawDetail(w);
  if (switching && pageHost) pageHost.scrollTop = 0;
  if (switching || !events.has(w.id)) void loadWebhookEvents(w.id);
}

const EDIT_OPENERS = { title: ".trigger-title-button", task: ".trigger-text-button" };

function detailHooks(w: WebhookView): WebhookDetailHooks {
  return {
    back: showIndex,
    edit: (field) => {
      const closed = edit;
      edit = field;
      drawDetail(w);
      const target = field ? `[data-autofocus="${field}"]` : EDIT_OPENERS[closed ?? "title"];
      queueMicrotask(() => pageHost?.querySelector<HTMLElement>(target)?.focus());
    },
    save: (patch) => void updateWebhook(w, patch),
    toggle: () => void setWebhookEnabled(w.id, !w.enabled),
    create: showNewWebhook,
    retryEvents: () => void loadWebhookEvents(w.id),
    dismissSecret: () => {
      fresh = null;
      drawDetail(w);
    },
  };
}

function drawDetail(w: WebhookView): void {
  const root = host();
  if (!root) return;
  const loaded = events.get(w.id);
  render(
    webhookDetailTpl(
      {
        now: Date.now(),
        webhook: w,
        events: Array.isArray(loaded) ? loaded : null,
        eventsError: loaded instanceof Error ? errMessage(loaded, "Couldn't load events.") : "",
        notice,
        edit,
        freshSecret: fresh?.id === w.id ? fresh.secret : null,
      },
      detailHooks(w),
    ),
    root,
  );
}

function redrawActive(id: string): void {
  if (activeId !== id || appState.currentView !== "webhooks") return;
  const w = webhookList.find((x) => x.id === id);
  if (w) drawDetail(w);
  else showIndex();
}

async function loadWebhookEvents(id: string): Promise<void> {
  events.delete(id);
  redrawActive(id);
  try {
    const r = await api<{ events: WebhookEventView[] }>(`/api/webhooks/${encodeURIComponent(id)}/events`);
    events.set(id, r.events ?? []);
  } catch (error) {
    events.set(id, error instanceof Error ? error : new Error(String(error)));
  }
  redrawActive(id);
}

async function updateWebhook(w: WebhookView, patch: { title?: string; action?: string }): Promise<void> {
  notice = "";
  try {
    await api(`/api/webhooks/${encodeURIComponent(w.id)}/update`, { method: "POST", body: JSON.stringify(patch) });
    edit = null;
    queueMicrotask(() =>
      pageHost?.querySelector<HTMLElement>(EDIT_OPENERS[patch.title === undefined ? "task" : "title"])?.focus(),
    );
  } catch (e) {
    notice = errMessage(e, "Couldn't save the webhook.");
  }
  await refreshWebhooks();
  redrawActive(w.id);
}

async function setWebhookEnabled(id: string, enabled: boolean): Promise<void> {
  notice = "";
  try {
    await api(`/api/webhooks/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`, { method: "POST" });
  } catch (e) {
    notice = errMessage(e, enabled ? "Couldn't turn the webhook on." : "Couldn't turn the webhook off.");
  }
  await refreshWebhooks();
  if (appState.currentView !== "webhooks") return;
  if (activeId === id) redrawActive(id);
  else if (activeId === null && draft === null) drawIndex();
}

function showNewWebhook(): void {
  leaveIndex();
  notice = "";
  activeId = null;
  edit = null;
  draft = {
    scheme: "github",
    title: "",
    action: "",
    secret: "",
    ownSecret: false,
    filters: "",
    more: false,
    error: "",
  };
  syncWebhookUrl(null);
  drawForm();
  if (pageHost) pageHost.scrollTop = 0;
}

function drawForm(): void {
  const root = host();
  if (!root || !draft) return;
  render(
    webhookFormTpl(draft, {
      back: showIndex,
      change: (patch) => {
        if (!draft) return;
        draft = { ...draft, ...patch };
        drawForm();
      },
      submit: () => void createWebhook(),
    }),
    root,
  );
}

function parseWebhookFilters(text: string): Array<{ path: string; in: string[] }> {
  const out: Array<{ path: string; in: string[] }> = [];
  for (const line of text.split("\n")) {
    const idx = line.indexOf(":");
    if (!line.trim()) continue;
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

async function createWebhook(): Promise<void> {
  if (!draft) return;
  const current = draft;
  const fail = (error: string) => {
    if (draft !== current) return;
    draft = { ...current, error };
    drawForm();
  };
  const action = current.action.trim();
  if (!action) return fail("Say what should happen for each event.");
  let filters: Array<{ path: string; in: string[] }>;
  try {
    filters = parseWebhookFilters(current.filters);
  } catch (err) {
    return fail(errMessage(err, "Invalid filters."));
  }
  const pasted = senderOf(current.scheme).secretFrom === "sender" || current.ownSecret;
  const secret = pasted ? current.secret.trim() : "";
  const title = current.title.trim();
  try {
    const r = await api<{ webhook: WebhookView; url: string }>("/api/webhooks", {
      method: "POST",
      body: JSON.stringify({
        ...(title ? { title } : {}),
        action,
        verification: { scheme: current.scheme, ...(secret ? { secret } : {}) },
        ...(filters.length ? { filters } : {}),
      }),
    });
    const minted = r.webhook.verification.secret;
    fresh = minted && minted !== "***" ? { id: r.webhook.id, secret: minted } : null;
    await refreshWebhooks();
    if (appState.currentView !== "webhooks") return;
    openWebhook(webhookList.find((w) => w.id === r.webhook.id) ?? { ...r.webhook, url: r.url }, { push: true });
  } catch (err) {
    fail(errMessage(err, "create failed"));
  }
}
