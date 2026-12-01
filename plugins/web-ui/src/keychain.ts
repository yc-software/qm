import "./keychain.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { Check, CircleAlert, FileKey, KeyRound, TriangleAlert, Users } from "lucide";
import { api } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { icon } from "./icons";
import { connectorLogo } from "./connector-logo";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { appState } from "./shell";
import { scopedSession, scopedViewTopbar } from "./session-scope";
import { listBackLink, listGroupsTpl, listPageTpl, listRowsTpl } from "./list-page";
import { tip } from "./tooltip";
import { copyText } from "./ui";
import { navigationInFlight } from "./url-history";
import {
  connectorName,
  credentialKeys,
  hasPage,
  keychainAudiences,
  keychainItems,
  keychainMatches,
  KeychainOperations,
  type KeychainAccess,
  type KeychainCredential,
  type KeychainData,
  type KeychainItem,
  type KeychainProvider,
  type KeychainRequest,
} from "./keychain-state";

interface Confirmation {
  title: string;
  body: string;
  action: string;
  run: () => Promise<void>;
}

interface CredentialDraft {
  service: string;
  envKey: string;
  purpose: string;
  error: string;
  dropUrl: string;
  known: Set<string>;
}

let data: KeychainData | null = null;
let notice = "";
let toast = "";
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let query = "";
let openId: string | null = null;
let pendingId: string | null = null;
let connectResult: { provider: string; connected: boolean } | null = null;
let signInLink: { row: string; session: string } | null = null;
let flashId: string | null = null;
let confirmation: Confirmation | null = null;
let draft: CredentialDraft | null = null;
let pageHost: HTMLElement | null = null;
let indexScroll = 0;
const operations = new KeychainOperations();

export function resetKeychainState(): void {
  operations.reset();
  data = null;
  query = "";
  pendingId = null;
  connectResult = null;
  signInLink = null;
  toast = "";
  clearTimeout(toastTimer);
  resetActiveKeychainItem();
}

export function noteSignInLink(row: string | null, session: string | null): void {
  signInLink = row && session ? { row, session } : null;
}

export function resetActiveKeychainItem(): void {
  openId = null;
  flashId = null;
  notice = "";
  confirmation = null;
  draft = null;
}

export function openKeychainItemById(id: string): void {
  pendingId = id;
}

export function noteConnectorResult(provider: string, status: string): void {
  connectResult = { provider, connected: status === "connected" };
}

export function routeKeychainHistory(id: string | null): void {
  showItem(id, false);
}

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function showToast(text: string): void {
  toast = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast = "";
    draw();
  }, 4000);
}

function syncUrl(push = false): void {
  if (navigationInFlight()) return;
  const next = deepLinkPath(UI_BASE, "keychain", null, null, openId);
  if (`${location.pathname}${location.search}` === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

function rowOf(id: string | null): HTMLElement | undefined {
  return [...(pageHost?.querySelectorAll<HTMLElement>("[data-kc-item]") ?? [])].find(
    (row) => row.dataset.kcItem === id,
  );
}

function showItem(id: string | null, push: boolean): void {
  const from = openId;
  if (pageHost && !from) indexScroll = pageHost.scrollTop;
  openId = id;
  flashId = null;
  notice = "";
  if (push) syncUrl(true);
  draw();
  if (!pageHost) return;
  pageHost.scrollTop = id ? 0 : indexScroll;
  const target = id ? pageHost.querySelector<HTMLElement>(".context-back") : rowOf(from)?.querySelector("a");
  target?.focus({ preventScroll: true });
}

function itemLogo(item: KeychainItem): TemplateResult {
  if (item.account) return connectorLogo(item.id);
  return html`<span class="connector-logo kc-key"
    >${icon(item.credential?.kind === "file" ? FileKey : KeyRound, 16)}</span
  >`;
}

function itemWarning(item: KeychainItem): string {
  if (item.state === "reconnect") return "Reconnect needed";
  if (item.state === "expired" && item.credential?.expiresAt) return `Expired ${fmtDate(item.credential.expiresAt)}`;
  return "";
}

function requestCount(item: KeychainItem): string {
  if (!item.requests.length) return "";
  return item.requests.length === 1 ? "1 request" : `${item.requests.length} requests`;
}

function itemDetail(item: KeychainItem): TemplateResult {
  return html`${item.detail}${item.detail && item.code ? " · " : nothing}${
    item.code ? html`<code>${item.code}</code>` : nothing
  }`;
}

function itemRow(item: KeychainItem, q: string): TemplateResult {
  const warning = itemWarning(item);
  const audiences = keychainAudiences(item, q);
  const connect = (label: string, look: string) =>
    html`<span class="kc-row-action"
      >${item.requests.length ? html`<span class="kc-pending">${requestCount(item)}</span>` : nothing}<button
        class=${look}
        type="button"
        @click=${() => void startConnector(item.id)}
      >
        ${label}
      </button></span
    >`;
  let action: TemplateResult | typeof nothing = nothing;
  if (item.connectable && item.state === "available") action = connect("Connect", "btn compact");
  else if (item.connectable && item.state === "reconnect") action = connect("Reconnect", "btn primary compact");
  const body = html`
    ${itemLogo(item)}
    <span class="list-row-title" dir="auto">${item.name}</span>
    <span class="kc-row-detail" dir="auto">${itemDetail(item)}</span>
    <span class="list-row-meta kc-row-access">
      ${
        audiences.length
          ? html`${icon(Users, 13)}<bdi ${tip("Has access")}
                >${audiences.slice(0, 2).join(" · ")}${audiences.length > 2 ? ` +${audiences.length - 2}` : ""}</bdi
              >`
          : nothing
      }
    </span>
    ${
      action === nothing
        ? html`<span class="list-row-meta kc-row-status">
            ${warning ? html`<span class="kc-warning">${warning}</span>` : nothing}
            ${item.requests.length ? html`<span class="kc-pending">${requestCount(item)}</span>` : nothing}
            ${item.state === "connected" ? html`<span class="kc-connected">${icon(Check, 13)}Connected</span>` : nothing}
          </span>`
        : nothing
    }
  `;
  return html`<div
    class=${item.id === flashId ? "list-row kc-row kc-flash" : "list-row kc-row"}
    data-kc-item=${item.id}
  >
    ${
      !hasPage(item)
        ? html`<div class="kc-row-main">${body}</div>`
        : html`<a
            class="kc-row-main"
            href=${deepLinkPath(UI_BASE, "keychain", null, null, item.id)}
            @click=${(event: MouseEvent) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              showItem(item.id, true);
            }}
            >${body}</a
          >`
    }
    ${action}
  </div>`;
}

function noticeTpl(): TemplateResult {
  return html`<div class="action-notice kc-notice" role="alert">${icon(CircleAlert, 15)}<span>${notice}</span></div>`;
}

function indexTpl(items: KeychainItem[]): TemplateResult {
  const q = query.trim().toLowerCase();
  const shown = items.filter((item) => keychainMatches(item, q));
  const rows = (account: boolean) => shown.filter((item) => item.account === account).map((item) => itemRow(item, q));
  let empty = "Nothing in your keychain yet.";
  if (!data) empty = "Loading keychain…";
  else if (q) empty = "No matches.";
  return listPageTpl({
    title: "Keychain",
    action: { label: "Add credential", onClick: openDraft },
    search: items.length
      ? {
          value: query,
          placeholder: "Search keychain",
          onInput: (value) => {
            query = value;
            flashId = null;
            draw();
          },
        }
      : undefined,
    rows: notice ? [noticeTpl()] : [],
    groups: [
      { label: "Accounts", rows: rows(true) },
      { label: "Credentials", rows: rows(false) },
    ],
    empty,
  });
}

function terms(entry: KeychainAccess | KeychainRequest): string {
  const granted = "grantId" in entry;
  return [
    entry.once ? "One-time" : "",
    granted ? entry.via : "",
    entry.expiresAt ? `${granted ? "Expires" : "Request expires"} ${fmtDate(entry.expiresAt)}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function accessRow(entry: KeychainAccess | KeychainRequest): TemplateResult {
  const line = terms(entry);
  return html`<div class="kc-access">
    <bdi class="kc-access-who">${entry.audience}</bdi>
    <div class="kc-access-what">
      <span dir="auto">${entry.purpose}</span>
      ${line ? html`<span class="kc-access-terms">${line}</span>` : nothing}
    </div>
    ${
      "grantId" in entry
        ? html`<button
            class="kc-text-action danger"
            type="button"
            ?disabled=${operations.mutationInFlight}
            @click=${() => revokeAccess(entry)}
          >
            Revoke
          </button>`
        : nothing
    }
  </div>`;
}

function factRows(credential: KeychainCredential): TemplateResult[] {
  const keys = credentialKeys(credential);
  const handle = credential.credentialHandle;
  const facts: Array<[string, TemplateResult | string]> = [];
  if (handle)
    facts.push([
      "Handle",
      html`<code>${handle}</code
        ><button
          class="btn compact"
          type="button"
          @click=${(event: MouseEvent) => void copyText(handle, event.currentTarget as HTMLButtonElement)}
        >
          <span>Copy</span>
        </button>`,
    ]);
  if (keys.length) facts.push([keys.length > 1 ? "Variables" : "Variable", html`<code>${keys.join(", ")}</code>`]);
  if (credential.targets?.length) facts.push(["Files", html`<code>${credential.targets.join(", ")}</code>`]);
  if (credential.createdAt) facts.push(["Added", fmtDate(credential.createdAt)]);
  if (credential.expiresAt) facts.push(["Expires", fmtDate(credential.expiresAt)]);
  return facts.map(([label, value]) => html`<div class="kc-fact"><span>${label}</span><span>${value}</span></div>`);
}

function detailTpl(item: KeychainItem): TemplateResult {
  const warning = item.state === "reconnect" && item.refreshError ? `Refresh failed: ${item.refreshError}` : "";
  const groups = [
    { label: "Awaiting approval", rows: item.requests.map(accessRow) },
    {
      label: "Access",
      rows: item.access.length
        ? item.access.map(accessRow)
        : [html`<div class="kc-access kc-none">No access granted.</div>`],
    },
    { label: "Details", rows: item.credential ? factRows(item.credential) : [] },
  ].filter((group) => group.rows.length);
  return html`
    <div class="kc-detail">
      ${listBackLink("Keychain", () => showItem(null, true))}
      <header class="kc-detail-head">
        ${itemLogo(item)}
        <div class="kc-detail-title">
          <h1 class="pane-title" dir="auto">
            ${item.name}${itemWarning(item) ? html`<span class="kc-warning">${itemWarning(item)}</span>` : nothing}
          </h1>
          ${item.detail || item.code ? html`<div class="pane-subtitle" dir="auto">${itemDetail(item)}</div>` : nothing}
        </div>
        <div class="kc-detail-actions">
          ${
            item.connectable
              ? html`<button
                  class=${item.state === "connected" ? "btn" : "btn primary"}
                  type="button"
                  @click=${() => void startConnector(item.id)}
                >
                  ${item.state === "available" ? "Connect" : "Reconnect"}
                </button>`
              : nothing
          }
          ${
            item.state === "available"
              ? nothing
              : html`<button
                  class="btn danger"
                  type="button"
                  ?disabled=${operations.mutationInFlight}
                  @click=${() => removeItem(item)}
                >
                  ${item.account ? "Disconnect" : "Delete"}
                </button>`
          }
        </div>
      </header>
      ${notice ? noticeTpl() : nothing}
      ${
        warning
          ? html`<div class="action-notice kc-detail-warning" role="status">
              ${icon(TriangleAlert, 15)}<span>${warning}</span>
            </div>`
          : nothing
      }
    </div>
    ${listGroupsTpl(groups.map((group) => ({ label: group.label, body: listRowsTpl(group.rows) })))}
  `;
}

function closeDialog(): void {
  pageHost?.querySelector("dialog")?.close();
  confirmation = null;
  draft = null;
  draw();
}

function closeOnBackdrop(event: MouseEvent): void {
  const dialog = event.currentTarget as HTMLDialogElement;
  const box = dialog.getBoundingClientRect();
  const inside =
    event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
  if (event.target === dialog && !inside) dialog.close();
}

function confirmationTpl(pending: Confirmation): TemplateResult {
  return html`<dialog
    class="project-dialog"
    aria-labelledby="kc-dialog-title"
    @close=${closeDialog}
    @click=${closeOnBackdrop}
  >
    <div class="project-dialog-head">
      <div><h2 id="kc-dialog-title">${pending.title}</h2></div>
    </div>
    <p class="kc-dialog-body">${pending.body}</p>
    <div class="project-dialog-actions">
      <button class="btn" type="button" @click=${closeDialog}>Cancel</button>
      <button
        class="btn danger"
        type="button"
        ?disabled=${operations.mutationInFlight}
        @click=${() => void pending.run()}
      >
        ${pending.action}
      </button>
    </div>
  </dialog>`;
}

function draftField(
  label: TemplateResult | string,
  key: "service" | "envKey" | "purpose",
  placeholder: string,
  required: boolean,
): TemplateResult {
  const pending = draft!;
  return html`<label class="project-name-field">
    <span>${label}</span>
    <input
      name=${key}
      autocomplete="off"
      placeholder=${placeholder}
      ?required=${required}
      ?disabled=${operations.dropInFlight}
      .value=${pending[key]}
      @input=${(event: Event) => {
        pending[key] = (event.currentTarget as HTMLInputElement).value;
      }}
    />
  </label>`;
}

function draftTpl(pending: CredentialDraft): TemplateResult {
  return html`<dialog
    class="project-dialog"
    aria-labelledby="kc-dialog-title"
    @close=${closeDialog}
    @click=${closeOnBackdrop}
  >
    <form @submit=${(event: SubmitEvent) => void createDrop(event)}>
      <div class="project-dialog-head">
        <div><h2 id="kc-dialog-title">Add a credential</h2></div>
      </div>
      ${
        pending.dropUrl
          ? html`
              <p class="kc-dialog-body">
                Your one-time page is ready. Open it in a new tab and paste the secret there.
              </p>
              <div class="project-dialog-actions">
                <button class="btn" type="button" @click=${closeDialog}>Done</button>
                <a class="btn primary" href=${pending.dropUrl} target="_blank" rel="noopener noreferrer"
                  >Open the one-time page</a
                >
              </div>
            `
          : html`
              <p class="kc-dialog-body">You’ll paste the secret on an encrypted one-time page next.</p>
              ${draftField("Service", "service", "Stripe", true)}
              ${draftField(html`Environment variable <em>optional</em>`, "envKey", "STRIPE_API_KEY", false)}
              ${draftField("Purpose", "purpose", "What may the agent use this credential for?", true)}
              <div class="form-error" aria-live="polite">${pending.error}</div>
              <div class="project-dialog-actions">
                <button class="btn" type="button" ?disabled=${operations.dropInFlight} @click=${closeDialog}>
                  Cancel
                </button>
                <button class="btn primary" type="submit" ?disabled=${operations.dropInFlight}>
                  ${operations.dropInFlight ? "Preparing…" : "Continue"}
                </button>
              </div>
            `
      }
    </form>
  </dialog>`;
}

function draw(): void {
  if (appState.currentView !== "keychain" || !appState.mainEl) return;
  if (!pageHost || pageHost.parentElement !== appState.mainEl) {
    pageHost = document.createElement("div");
    appState.mainEl.replaceChildren(pageHost);
  }
  pageHost.className = scopedSession.active ? "pane keychain-page scoped-view" : "pane keychain-page";
  const items = data ? keychainItems(data) : [];
  const open = items.find((item) => item.id === openId && hasPage(item));
  if (data && !open) openId = null;
  syncUrl();
  let dialog: TemplateResult | typeof nothing = nothing;
  if (confirmation) dialog = confirmationTpl(confirmation);
  else if (draft) dialog = draftTpl(draft);
  render(
    html`${scopedViewTopbar("keychain", draw)} ${open ? detailTpl(open) : indexTpl(items)} ${dialog}
    ${toast ? html`<div class="action-toast" role="status">${icon(Check, 16)}<span>${toast}</span></div>` : nothing}`,
    pageHost,
  );
  const modal = pageHost.querySelector("dialog");
  if (modal && !modal.open) modal.showModal();
}

export async function renderKeychain(): Promise<void> {
  if (appState.currentView !== "keychain") return;
  const seq = appState.viewRenderSeq;
  const load = operations.beginLoad();
  draw();
  const [connectors, overview] = await Promise.allSettled([
    api<{ providers?: Record<string, KeychainProvider> }>("/api/connectors"),
    api<Partial<Omit<KeychainData, "providers">>>("/api/keychain/overview"),
  ]);
  if (seq !== appState.viewRenderSeq || !operations.isCurrentLoad(load) || appState.currentView !== "keychain") return;
  const next: KeychainData = data ?? {
    providers: {},
    credentials: [],
    connectorCredentials: [],
    grants: [],
    asks: [],
    scopeNames: {},
  };
  const failures: string[] = [];
  if (connectors.status === "fulfilled")
    next.providers = Object.fromEntries(
      Object.entries(connectors.value.providers ?? {}).filter(
        ([, provider]) => provider.available || provider.connected || provider.needsReconnect,
      ),
    );
  else failures.push(errMessage(connectors.reason, "Failed to load connectors."));
  if (overview.status === "fulfilled") {
    next.credentials = overview.value.credentials ?? [];
    next.connectorCredentials = overview.value.connectorCredentials ?? [];
    next.grants = overview.value.grants ?? [];
    next.asks = overview.value.asks ?? [];
    next.scopeNames = overview.value.scopeNames ?? {};
  } else failures.push(errMessage(overview.reason, "Failed to load stored keys."));
  data = next;
  if (failures.length) notice = [notice, ...failures].filter(Boolean).join(" ");
  else if (pendingId) {
    const wanted = keychainItems(next).find((item) => item.id === pendingId);
    if (!wanted) notice = "That keychain entry wasn't found.";
    else if (!hasPage(wanted)) flashId = wanted.id;
    else openId = wanted.id;
    pendingId = null;
  }
  if (connectResult) {
    const name = connectorName(connectResult.provider, next.providers[connectResult.provider]);
    if (connectResult.connected) {
      showToast(`${name} connected`);
      flashId = connectResult.provider;
    } else notice = [notice, `Couldn't connect ${name}.`].filter(Boolean).join(" ");
    connectResult = null;
  }
  const added = draft?.dropUrl ? next.credentials.find((credential) => !draft?.known.has(credential.id)) : undefined;
  if (added) {
    showToast(`${added.service} added`);
    flashId = added.id;
    pageHost?.querySelector("dialog")?.close();
    draft = null;
  }
  draw();
  if (flashId) rowOf(flashId)?.scrollIntoView({ block: "nearest" });
}

async function runMutation(request: () => Promise<unknown>, done: string, failed: string): Promise<void> {
  const operation = operations.beginMutation();
  if (!operation) return;
  notice = "";
  closeDialog();
  let failure = "";
  try {
    await request();
  } catch (error) {
    failure = errMessage(error, failed);
  }
  if (!operations.finishMutation(operation)) return;
  if (failure) notice = failure;
  else showToast(done);
  await renderKeychain();
  if (!pageHost?.contains(document.activeElement))
    pageHost?.querySelector<HTMLElement>(".context-back")?.focus({ preventScroll: true });
}

function revokeAccess(access: KeychainAccess): void {
  confirmation = {
    title: `Revoke access for ${access.audience}?`,
    body: `This ${access.once ? "one-time" : "standing"} access ends immediately. Automations using it may stop working.`,
    action: "Revoke access",
    run: () =>
      runMutation(
        () => api(`/api/keychain/grants/${encodeURIComponent(access.grantId)}/revoke`, { method: "POST", body: "{}" }),
        "Access revoked",
        "Could not revoke access.",
      ),
  };
  draw();
}

function removeItem(item: KeychainItem): void {
  const grants = `${item.access.length} active grant${item.access.length === 1 ? "" : "s"}`;
  if (item.account)
    confirmation = {
      title: `Disconnect ${item.name}?`,
      body: `${item.access.length ? `It will also stop ${grants} for this account. ` : ""}Automations using this account may stop working.`,
      action: "Disconnect account",
      run: () =>
        runMutation(
          () => api("/api/connectors/revoke", { method: "POST", body: JSON.stringify({ provider: item.id }) }),
          `${item.name} disconnected`,
          "Could not disconnect.",
        ),
    };
  else
    confirmation = {
      title: `Delete ${item.name}?`,
      body: `${item.access.length ? `It will immediately revoke ${grants}. ` : ""}Automations using it may stop working. The credential cannot be recovered.`,
      action: "Delete credential",
      run: () =>
        runMutation(
          () => api(`/api/keychain/credentials/${encodeURIComponent(item.id)}`, { method: "DELETE" }),
          `${item.name} deleted`,
          "Could not delete the key.",
        ),
    };
  draw();
}

function openDraft(): void {
  draft = {
    service: "",
    envKey: "",
    purpose: "",
    error: "",
    dropUrl: "",
    known: new Set(data?.credentials.map((credential) => credential.id)),
  };
  draw();
}

async function createDrop(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const pending = draft;
  if (!pending) return;
  const epoch = operations.beginDrop();
  if (epoch === null) return;
  pending.error = "";
  draw();
  try {
    const result = await api<{ url?: string }>("/api/keychain/drops", {
      method: "POST",
      body: JSON.stringify({ service: pending.service, envKey: pending.envKey, purpose: pending.purpose }),
    });
    if (!operations.isCurrentEpoch(epoch)) return;
    if (!result.url) throw new Error("No one-time page URL was returned.");
    pending.dropUrl = result.url;
  } catch (error) {
    if (!operations.isCurrentEpoch(epoch)) return;
    pending.error = errMessage(error, "Could not create the one-time page.");
  } finally {
    if (operations.isCurrentEpoch(epoch)) {
      operations.finishDrop(epoch);
      draw();
    }
  }
}

async function startConnector(provider: string): Promise<void> {
  const epoch = operations.captureEpoch();
  notice = "";
  try {
    const result = await api<{ authorizeUrl?: string }>(`/api/connectors/${encodeURIComponent(provider)}/start`, {
      method: "POST",
      ...(signInLink?.row === provider ? { body: JSON.stringify({ session: signInLink.session }) } : {}),
    });
    if (!operations.isCurrentEpoch(epoch)) return;
    if (result.authorizeUrl) {
      location.href = result.authorizeUrl;
      return;
    }
    notice = "No authorization URL was returned.";
  } catch (error) {
    if (!operations.isCurrentEpoch(epoch)) return;
    notice = errMessage(error, "Could not start the connector.");
  }
  draw();
}
