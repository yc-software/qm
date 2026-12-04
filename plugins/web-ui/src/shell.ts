import { loadMessageTranscript, messageLinkSeq } from "./message-link.ts";
import { initializeBrowserErrors, reportHandledError, stopBrowserErrors } from "./browser-errors";
import { initializeAnalytics, capturePageview, stopAnalytics } from "./product-analytics";
import { captureSlackReturn } from "./slack-account";
import { clearTranscriptCache } from "./transcript-cache";
import { captureConnectionReturn } from "./connection-return";
import { renderModelConnectGate } from "./model-connect";
import { html, nothing, render, type TemplateResult } from "lit";
import {
  Box,
  Brain,
  ChevronDown,
  ChevronsUp,
  Clock,
  Files,
  Folder,
  Ghost,
  Inbox as InboxGlyph,
  KeyRound,
  LayoutGrid,
  LogOut,
  Menu,
  MessageSquare,
  PanelLeft,
  Plus,
  Repeat,
  Rocket,
  Search,
  Settings,
  ShieldUser,
  Webhook,
  X,
  type IconNode,
} from "lucide";
import {
  api,
  ApiError,
  setSigninRequiredHandler,
  type SigninRequired,
  fetchRuntimeConfig,
  fetchSessionApprovals,
  fetchTranscript,
  TAIL_TURNS,
  webFetch,
  withBase,
  loadChatPrefs,
  fetchSessionRow,
  sessionUnavailable,
} from "./core-bridge";
import { seedRuntimeConfig } from "./runtime-config-store";
import { appEditThreadRef } from "../../chassis/src/app-edit";
import { errMessage, swallow, swallowAs } from "../../chassis/src/errors";
import { brandMark, brandName, closeFormMenus, toggleFormMenu } from "./ui";
import { desktopHistoryNav } from "./desktop-history";
import { beginNavigation, cancelNavigation, endNavigation, navigationInFlight } from "./url-history";
import { icon } from "./icons";
import { isPhone, markDesktopEmbed, onPhoneChange, trackVisualViewport } from "./viewport";
import { markConnectorConnected } from "./chat";
import { clearSkillsCache, resyncModelSelection } from "./composer";
import { allConversations, ensureDeliveryStream, mainConversation, onExitCanvas } from "./conversations";
import { reloadIntoServedRelease } from "./stale-release";
import { notificationPrompt, onNotificationStateChange, startNotifications } from "./notifications";
import { clearAllDrafts, newChatDraftKey, saveDraft, storedDraft } from "./drafts";
import { canFire, FIRE_AND_FORGET } from "./fire-and-forget";
import { closeQuickFire, openQuickFire, quickFireOpen, quickFireShown, trackQuickFireKey } from "./quick-fire";
import {
  deepLinkPath,
  fileLinkTarget,
  hashTarget,
  isPlainLeftClick,
  parseDeepLink,
  sessionLinkTarget,
  UI_BASE,
} from "./deep-link";
import {
  adoptRemoteSplit,
  beginPaneKindDrag,
  drawCanvas,
  endPaneDrag,
  exitSplitIfActive,
  focusedPaneConversation,
  fetchRemoteSplit,
  focusedPaneSession,
  loadPersistedSplit,
  mountRestoredCanvas,
  notifyPanesChanged,
  restoredCanvasNeedsSessionList,
  splitState,
  singlePaneSessionId,
} from "./split";
import { activityOf } from "./session-list";
import { replaceChildrenPreservingFocus } from "./pane-focus";
import {
  openSession,
  closeOpenSessionMenu,
  refreshOpenTrees,
  refreshSessions,
  renderChatsPage,
  renderList,
  renderMeetingsPage,
  openMeetingSession,
  setMeetingsPageOpener,
  resetSessionsState,
  sessionTitle,
  sessionsState,
  storedFlag,
  storeFlag,
  sessionSelectionBar,
  revealSessionSurface,
  startNewChat,
  startTemporaryChat,
  openNewChat,
  openConversationIds,
} from "./sessions";
import { openCronById, renderCronsPage, resetActiveCron, routeCronsHistory } from "./crons";
import { renderLoopsPage, resetActiveLoop } from "./loops";
import { meetingsNavRow } from "./meeting-note";
import { openWebhookById, renderWebhooksPage, resetActiveWebhook, routeWebhooksHistory } from "./webhooks";
import {
  chatWithPersonaId,
  loadPersonas,
  openPersonaById,
  personaGlyph,
  renderPersonasPage,
  routePersonasHistory,
} from "./personas";
import { onCustomEmojiLoaded, projectIconTpl } from "./project-icon";
import { linkedFileShown, openFileById, openFileLink, renderFiles } from "./files";
import { setScopedSession } from "./session-scope";
import { openChatSearch } from "./search";
import { openSessionAtMessage, showLinkedSession } from "./open-message";
import { closeBrowse, openBrowse, sidebarDestinations } from "./browse";
import { attachTooltip, hideTooltip, tip } from "./tooltip";
import {
  noteConnectorResult,
  openKeychainItemById,
  renderKeychain,
  resetActiveKeychainItem,
  resetKeychainState,
  routeKeychainHistory,
} from "./keychain";
import { openAppById, renderApps } from "./apps-page";
import { renderMemory, resetMemoryState } from "./memory";
import { openPinnedApp, pinnedAppTarget, renderPinnedApp } from "./pinned-app";
import { onPinsChange, pinDropHandlers, pinnedRows, pinsState, refreshPins } from "./app-pins";
import {
  inboxOpenCount,
  refreshInbox,
  renderInbox,
  resetActiveInboxItem,
  resetInboxState,
  routeInboxHistory,
} from "./inbox";
import { openSkillById, renderSkills, resetActiveSkill, routeSkillsHistory } from "./skills";
import { watchAppPage } from "./app-page";
import { applyTheme, renderSettings, loadOpenNewChat, watchSystemTheme } from "./settings";
import { contextsState, ensureContexts, renderContexts, resetContextsState, resolveProjectScope } from "./contexts";
import { appState, can, canView, isView, personasState, type AuthMode, type Me, type View } from "./shell-state";
import {
  getStartedKey,
  isWelcomeThread,
  offersGetStarted,
  WEB_MESSAGE_SENT_EVENT,
  welcomeThreadRef,
} from "./welcome-session";
import { trapDialogFocus } from "./dialog-focus";
import { activeSessionForDocumentTitle, updateDocumentTitle } from "./document-title";
export { appState, can, type Me, type View } from "./shell-state";

let userMenuOpen = false;
let footerEl: HTMLElement | null = null;

applyTheme();
watchSystemTheme();

function toggleUserMenu(e: Event): void {
  e.stopPropagation();
  userMenuOpen = !userMenuOpen;
  renderSidebarFooter();
}

export function closeUserMenu(): void {
  if (!userMenuOpen) return;
  userMenuOpen = false;
  renderSidebarFooter();
}

function signOutFromMenu(): void {
  userMenuOpen = false;
  renderSidebarFooter();
  void signOut();
}

onCustomEmojiLoaded(() => {
  renderSidebarTop();
  for (const conversation of allConversations()) conversation.redraw();
});

function startHiddenChatFromMenu(): void {
  closeFormMenus();
  closeSidebarOnNarrowView();
  hideTooltip();
  startTemporaryChat();
}

trackQuickFireKey(renderSidebarTop);

function startFireAndForgetFromMenu(): void {
  closeFormMenus();
  closeSidebarOnNarrowView();
  hideTooltip();
  startNewChat()?.armFireAndForget();
}

function startPersonaChatFromMenu(personaId: string): void {
  closeFormMenus();
  closeSidebarOnNarrowView();
  hideTooltip();
  void chatWithPersonaId(personaId);
}

function startProjectChatFromMenu(scopeId: string, name: string): void {
  closeFormMenus();
  closeSidebarOnNarrowView();
  hideTooltip();
  startNewChat(scopeId, name);
}

let authMode: AuthMode = "portal";
let shellMounted = false;
let pendingCanvasRestore: Promise<void> | null = null;

setSigninRequiredHandler((detail) => {
  authMode = detail.mode ?? authMode;
  renderAuthGate(gateFor(authMode));
});

onExitCanvas(() => exitSplitIfActive());

export const ADMIN_HOME_URL = `${UI_BASE}/settings/history`;
export const adminHomeUrl = (): string => (can("admin") ? ADMIN_HOME_URL : `${UI_BASE}/settings/governance`);

function viewUrlItem(): string | null {
  if (appState.currentView === "app") return pinnedAppTarget();
  if (appState.currentView === "files") return linkedFileShown();
  return null;
}

export function syncUrlFromState(sessionOverride?: string | null, historyMode: "push" | "replace" = "replace"): void {
  if (navigationInFlight()) return;
  const chatState = mainConversation().state;
  const fromState =
    sessionOverride !== undefined ? sessionOverride : (chatState.sessionId ?? chatState.rememberedSessionId);
  const sessionId = splitState.active ? singlePaneSessionId() : fromState;
  let next = deepLinkPath(UI_BASE, appState.currentView, sessionId, contextsState.selected, viewUrlItem());
  const linked = parseDeepLink(UI_BASE, location.pathname, location.search);
  if (appState.currentView === "settings" && linked.view === "settings") return;
  const seq = messageLinkSeq(location.search);
  if (appState.currentView === "chats" && linked.session === sessionId && seq !== null) next += `?seq=${seq}`;
  if (`${location.pathname}${location.search}` === next) return;
  if (historyMode === "push") history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

function openViewAt(view: View, item: string | null, historyMode: "push" | "replace"): void {
  if (view === "apps" && item) openAppById(item);
  if (view === "app" && item) openPinnedApp(item);
  if (view === "crons" && item) openCronById(item);
  if (view === "webhooks" && item) openWebhookById(item);
  if (view === "skills" && item) openSkillById(item);
  if (view === "personas" && item) openPersonaById(item);
  if (view === "keychain") {
    const target = item ?? hashTarget(location.hash);
    if (target) openKeychainItemById(target);
  }
  switchView(view, historyMode);
  if (view === "inbox") routeInboxHistory(item);
}

async function restoreChatsEntry(sessionId: string | null): Promise<void> {
  if (!sessionId) {
    if (appState.currentView !== "chats") switchView("chats", "replace");
    if (splitState.active ? singlePaneSessionId() : mainConversation().state.sessionId) openNewChat(null, null);
    return;
  }
  const conversation = focusedPaneConversation() ?? mainConversation();
  if (appState.currentView === "chats" && conversation.state.sessionId === sessionId) return;
  const session =
    sessionsState.list.find((s) => s.id === sessionId) ??
    (await fetchSessionRow({ id: sessionId }).catch(swallowAs("web-ui: restore history entry", null)));
  if (session) await showLinkedSession(session);
  else showConversationError(false, sessionId);
}

const appEl = document.getElementById("app");
if (!appEl) throw new Error("missing #app");

let sidebarOpen = !isPhone();
trackVisualViewport();

const SIDEBAR_MIN_W = 200;
const SIDEBAR_MAX_W = 520;
const SIDEBAR_W_KEY = "webui:sidebar-w";

function applySavedSidebarWidth(): void {
  const saved = Number(localStorage.getItem(SIDEBAR_W_KEY));
  if (Number.isFinite(saved) && saved >= SIDEBAR_MIN_W && saved <= SIDEBAR_MAX_W) {
    document.documentElement.style.setProperty("--sidebar-w", `${saved}px`);
  }
}

function startSidebarResize(e: PointerEvent): void {
  e.preventDefault();
  const handle = e.currentTarget as HTMLElement;
  const startX = e.clientX;
  const sidebar = (appEl as HTMLElement).querySelector<HTMLElement>(".sidebar");
  if (!sidebar) return;
  const startW = sidebar.getBoundingClientRect().width;
  handle.setPointerCapture(e.pointerId);
  document.body.classList.add("resizing-sidebar");
  let w = startW;
  const onMove = (ev: PointerEvent) => {
    w = Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, startW + (ev.clientX - startX)));
    document.documentElement.style.setProperty("--sidebar-w", `${w}px`);
  };
  const onUp = () => {
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onUp);
    handle.removeEventListener("lostpointercapture", onUp);
    document.body.classList.remove("resizing-sidebar");
    localStorage.setItem(SIDEBAR_W_KEY, String(Math.round(w)));
  };
  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onUp);
  handle.addEventListener("lostpointercapture", onUp);
}

function resetSidebarWidth(): void {
  document.documentElement.style.removeProperty("--sidebar-w");
  localStorage.removeItem(SIDEBAR_W_KEY);
}

const ICON = {
  newChat: Plus,
  inbox: InboxGlyph,
  chats: MessageSquare,
  contexts: Folder,
  files: Files,
  keychain: KeyRound,
  apps: Rocket,
  webhooks: Webhook,
  crons: Clock,
  loops: Repeat,
  memory: Brain,
  skills: Box,
  browse: LayoutGrid,
};

export async function signOut(): Promise<void> {
  stopAnalytics();
  stopBrowserErrors();
  const portal = authMode === "portal";
  if (!portal) {
    try {
      await api("/signout", { method: "POST" });
    } catch {
      void 0;
    }
  }
  appState.me = null;
  closeBrowse();
  resetInboxState();
  clearAllDrafts();
  exitSplitIfActive();
  mainConversation().resetChatState();
  resetSessionsState();
  appState.currentView = "chats";
  clearSkillsCache();
  resetMemoryState();
  resetContextsState();
  resetKeychainState();
  mainConversation().composer.resetComposer();
  updateDocumentTitle();
  if (!portal) {
    renderAuthGate({ kind: "dev" });
    return;
  }
  let endedSession: boolean;
  let redirectTo = "/";
  try {
    const r = await fetch("/auth/logout", { method: "POST", headers: { accept: "application/json" } });
    endedSession = r.ok;
    if (r.ok) redirectTo = ((await r.json()) as { redirectTo?: string }).redirectTo ?? "/";
  } catch {
    endedSession = false;
  }
  if (!endedSession) {
    renderAuthGate({ kind: "portal" });
    return;
  }
  clearPortalAttempt();
  location.href = redirectTo;
}

export async function exitImpersonation(): Promise<void> {
  try {
    await fetch("/auth/impersonate/stop", { method: "POST", headers: { accept: "application/json" } });
  } catch {
    void 0;
  }
  window.location.href = adminHomeUrl();
}

function impersonationBanner(by: string) {
  return html`
    <div class="impersonation-banner" role="status">
      <span class="impersonation-banner-text"
        >Viewing the assistant as <b>${appState.me?.user ?? ""}</b>. You are <b>${by}</b></span
      >
      <button class="impersonation-banner-exit" type="button" @click=${exitImpersonation}>Exit impersonation</button>
    </div>
  `;
}

function devBanner(user: string) {
  return html`
    <div class="top-banner dev" role="status">
      <span><b>Dev mode</b> — no identity provider, signed in as ${user}</span>
      <button class="top-banner-action" type="button" @click=${signOut}>Sign out</button>
    </div>
  `;
}

function gateShell(body: unknown) {
  return html`
    <div class="signin">
      <div class="signin-panel">
        <div class="signin-brand">
          ${brandMark()}<span class="brand-name">${brandName()}</span>
          ${authMode === "dev" ? html`<span class="dev-chip">DEV</span>` : nothing}
        </div>
        ${body}
      </div>
    </div>
  `;
}

const PORTAL_ATTEMPT_KEY = "qm.portal.signin.attempt";
const PORTAL_ATTEMPT_WINDOW_MS = 20_000;

function portalAttemptedRecently(): boolean {
  try {
    const at = Number(sessionStorage.getItem(PORTAL_ATTEMPT_KEY) ?? "");
    return Number.isFinite(at) && Date.now() - at < PORTAL_ATTEMPT_WINDOW_MS;
  } catch {
    return false;
  }
}

function signInWithPortal(): void {
  try {
    sessionStorage.setItem(PORTAL_ATTEMPT_KEY, String(Date.now()));
  } catch {
    void 0;
  }
  const returnTo = `${location.pathname}${location.search}`;
  location.href = `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
}

function clearPortalAttempt(): void {
  try {
    sessionStorage.removeItem(PORTAL_ATTEMPT_KEY);
  } catch {
    void 0;
  }
}

function portalGate() {
  if (portalAttemptedRecently())
    return gateShell(html`
      <h1>Sign in through the portal</h1>
      <p class="signin-body">
        This surface is reached through the portal, and signing in there didn't produce a session for it. Open the
        portal address directly rather than this one.
      </p>
      <div class="hint">
        If you opened this surface's own address, that's the cause — it can't authenticate anyone on its own.
      </div>
    `);
  return gateShell(html`
    <h1>Your session ended</h1>
    <p class="signin-body">You've been signed out. Sign in again and you'll come back to this page.</p>
    <button class="btn primary" type="button" @click=${signInWithPortal}>Sign in</button>
  `);
}

function retryBoot(): void {
  void bootSafely();
}

function unreachableGate() {
  return gateShell(html`
    <h1>We couldn't reach the assistant</h1>
    <p class="signin-body">The service didn't respond. This is usually temporary.</p>
    <button class="btn primary" type="button" @click=${retryBoot}>Try again</button>
    <div class="hint">If this keeps happening, the core service may be down.</div>
  `);
}

async function submitDevSignin(user: string): Promise<void> {
  renderAuthGate({ kind: "dev", value: user, pending: true });
  try {
    await api("/signin", { method: "POST", body: JSON.stringify({ user }) });
  } catch (err) {
    renderAuthGate({ kind: "dev", value: user, error: errMessage(err, "Sign-in failed.") });
    return;
  }
  await bootSafely();
}

function devGate(gate: { value?: string; error?: string; pending?: boolean }) {
  return gateShell(html`
    <form
      @submit=${(e: Event) => {
        e.preventDefault();
        if (gate.pending) return;
        const input = (e.target as HTMLFormElement).querySelector("input") as HTMLInputElement | null;
        const user = input?.value.trim();
        if (user) void submitDevSignin(user);
      }}
    >
      <h1>Dev sign-in</h1>
      <p class="signin-body">
        No identity provider is configured, so this instance trusts a local cookie. Set
        <b>CORE_SIGNING_SECRET</b> and run the portal to use real sign-in.
      </p>
      <label for="dev-principal">Principal</label>
      <input
        id="dev-principal"
        name="principal"
        type="text"
        inputmode="email"
        autocomplete="username"
        spellcheck="false"
        required
        autofocus
        placeholder="you@org.com"
        .value=${gate.value ?? ""}
        ?disabled=${gate.pending === true}
      />
      <button class="btn primary" type="submit" ?disabled=${gate.pending === true}>
        ${gate.pending ? "Signing in…" : "Continue"}
      </button>
      ${gate.error ? html`<div class="hint error" role="alert">${gate.error}</div>` : nothing}
    </form>
  `);
}

export type AuthGate =
  { kind: "portal" } | { kind: "unreachable" } | { kind: "dev"; value?: string; error?: string; pending?: boolean };

export function renderAuthGate(gate: AuthGate): void {
  stopAnalytics();
  clearTranscriptCache();
  stopBrowserErrors();
  shellMounted = false;
  const body = (() => {
    switch (gate.kind) {
      case "portal":
        return portalGate();
      case "unreachable":
        return unreachableGate();
      default:
        return devGate(gate);
    }
  })();
  render(body, appEl as HTMLElement);
}

function gateFor(mode: AuthMode): AuthGate {
  return mode === "dev" ? { kind: "dev" } : { kind: "portal" };
}

onNotificationStateChange(() => {
  if (shellMounted) mountShell();
});

export function mountShell(): void {
  setMeetingsPageOpener(() => switchView("meetings"));
  applySavedSidebarWidth();
  const impersonatedBy = appState.me?.impersonatedBy ?? null;
  let banner: TemplateResult | typeof nothing;
  if (impersonatedBy) banner = impersonationBanner(impersonatedBy);
  else if (authMode === "dev") banner = devBanner(appState.me?.user ?? "");
  else banner = notificationPrompt();
  render(
    html`
      ${banner}
      <div class="layout ${sidebarOpen ? "" : "sidebar-closed"} ${banner !== nothing ? "bannered" : ""}">
        <aside
          class="sidebar"
          aria-label="Navigation"
          data-tip-placement=${sidebarOpen ? "top" : "right"}
          @keydown=${onSidebarKeydown}
        >
          <div class="brand">
            <div class="brand-lockup">${brandMark()}<span class="brand-name">${brandName()}</span></div>
            ${desktopHistoryNav()}
            <button
              class="icon-btn sidebar-toggle sidebar-collapse-toggle"
              type="button"
              aria-label=${sidebarToggleLabel()}
              ${tip(sidebarToggleLabel())}
              @click=${toggleSidebar}
            >
              ${icon(PanelLeft, 17)}
            </button>
          </div>
          <div id="sidebar-top"></div>
          <div class="list" id="sidebar-body"></div>
          <div class="sidebar-footer" id="sidebar-footer"></div>
        </aside>
        <button class="sidebar-scrim" type="button" aria-label="Close sidebar" @click=${toggleSidebar}></button>
        <div
          class="sidebar-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          @pointerdown=${startSidebarResize}
          @dblclick=${resetSidebarWidth}
        ></div>
        <button
          class="icon-btn sidebar-toggle mobile-menu-btn"
          type="button"
          aria-label=${sidebarToggleLabel()}
          @click=${toggleSidebar}
        >
          ${icon(Menu, 20)}
        </button>
        <section class="main" id="main" tabindex="-1">
          <div class="empty">Pick a conversation, or start a new chat.</div>
        </section>
      </div>
    `,
    appEl as HTMLElement,
  );
  appState.topEl = (appEl as HTMLElement).querySelector("#sidebar-top");
  appState.listEl = (appEl as HTMLElement).querySelector("#sidebar-body");
  appState.mainEl = (appEl as HTMLElement).querySelector("#main");
  footerEl = (appEl as HTMLElement).querySelector("#sidebar-footer");
  renderSidebarFooter();
  renderSidebarTop();
  updateSidebarToggleLabels();
  syncSidebarAccessibility(false);
}

const actionRow = (glyph: IconNode | TemplateResult, label: string, run: (event: MouseEvent) => void, active = false) =>
  html`<button
    class="navrow ${active ? "active" : ""}"
    type="button"
    aria-label=${label}
    ${tip(sidebarOpen ? "" : label)}
    @click=${(event: MouseEvent) => {
      closeSidebarOnNarrowView();
      run(event);
    }}
  >
    ${Array.isArray(glyph) ? icon(glyph, 17) : glyph}<span>${label}</span>
  </button>`;

function getStartedRow(): TemplateResult | typeof nothing {
  const me = appState.me;
  if (!me || !offersGetStarted(me, storedFlag)) return nothing;
  const user = me.user;
  const active =
    appState.currentView === "chats" &&
    isWelcomeThread(user, (focusedPaneConversation() ?? mainConversation()).state.threadRef);
  const wave = html`<span class="get-started-emoji" aria-hidden="true">👋</span>`;
  return html`<div class="get-started-row">
    ${actionRow(
      wave,
      "Get started",
      () => {
        hideTooltip();
        startNewChat(null, null, welcomeThreadRef(user));
      },
      active,
    )}
    <button
      class="session-menu-btn get-started-close"
      type="button"
      aria-label="Close Get started"
      ${tip("Close Get started")}
      @click=${() => {
        hideTooltip();
        storeFlag(getStartedKey(user), true);
        renderSidebarTop();
      }}
    >
      ${icon(X, 14)}
    </button>
  </div>`;
}

function inboxNavRow(): TemplateResult {
  const count = inboxOpenCount();
  return html`<a
    class="navrow ${appState.currentView === "inbox" ? "active" : ""}"
    href=${deepLinkPath(UI_BASE, "inbox", null)}
    data-view="inbox"
    draggable="true"
    @dragstart=${(e: DragEvent) => {
      e.dataTransfer?.setData("application/x-webui-inbox", "all");
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
      beginPaneKindDrag("inboxView", "all");
    }}
    @dragend=${() => endPaneDrag()}
  >
    ${icon(ICON.inbox, 17)}<span>Inbox</span>${count > 0 ? html`<span class="nav-badge" aria-label=${`${count} waiting on you`}>${count > 99 ? "99+" : count}</span>` : nothing}
  </a>`;
}

export function renderSidebarFooter(): void {
  if (!footerEl) return;
  render(
    html`
      <div class="user-menu ${userMenuOpen ? "menu-open" : ""}">
        <button
          class="user-pill"
          type="button"
          aria-haspopup="menu"
          aria-expanded=${userMenuOpen ? "true" : "false"}
          @click=${toggleUserMenu}
        >
          <span class="user-name">${appState.me?.displayName?.trim() || appState.me?.user || ""}</span>
        </button>
        ${
          userMenuOpen
            ? html`<div class="session-menu-popover user-menu-popover" role="menu">
                <button class="session-menu-option" type="button" role="menuitem" @click=${signOutFromMenu}>
                  ${icon(LogOut, 15)}<span>Sign out</span>
                </button>
              </div>`
            : nothing
        }
      </div>
      ${
        can("admin") || can("owner")
          ? html`<a class="icon-btn subtle" href=${adminHomeUrl()} aria-label="Admin" ${tip("Admin")}>
              ${icon(ShieldUser, 17)}
            </a>`
          : nothing
      }
      <button class="icon-btn subtle" aria-label="Settings" ${tip("Settings")} @click=${() => switchView("settings")}>
        ${icon(Settings, 17)}
      </button>
    `,
    footerEl,
  );
}

export function renderSidebarTop(): void {
  syncDocumentTitle();
  if (!appState.topEl) return;
  const highlighted = (v: View) => v !== "chats" && appState.currentView === v;
  const navRow = (v: View, glyph: IconNode, label: string) =>
    html`<a
      class="navrow ${highlighted(v) ? "active" : ""}"
      href=${deepLinkPath(UI_BASE, v, null)}
      data-view=${v}
      aria-label=${label}
      ${tip(sidebarOpen ? "" : label)}
    >
      ${icon(glyph, 17)}<span>${label}</span>
    </a>`;
  const newChatLabel = splitState.active ? "New session" : "Create New Chat";
  const personas = personasState.enabled ? personasState.list : [];
  const projects = contextsState.list.filter((c) => Boolean(c.project));
  render(
    html`
      <nav
        class="nav quick-nav ${pinsState.dropActive ? "pin-drop-active" : ""}"
        @click=${onNavClick}
        @dragover=${pinDrop.dragover}
        @dragleave=${pinDrop.dragleave}
        @drop=${pinDrop.drop}
      >
        ${getStartedRow()} ${can("inbox") ? inboxNavRow() : nothing}
        ${pinnedRows({
          activeId: appState.currentView === "app" ? pinnedAppTarget() : null,
          collapsed: !sidebarOpen,
        })}
        ${actionRow(Search, "Search", () => {
          hideTooltip();
          openChatSearch();
        })}
        ${sidebarDestinations().map((d) => navRow(d.view, d.glyph, d.label))}
        ${meetingsNavRow({
          active: highlighted("meetings"),
          collapsed: !sidebarOpen,
          open: (sessionId) => {
            closeSidebarOnNarrowView();
            openMeetingSession(sessionId);
          },
          showPage: () => switchView("meetings"),
          redraw: renderSidebarTop,
        })}
        ${actionRow(ICON.browse, "Browse", () => {
          hideTooltip();
          openBrowse();
        })}
      </nav>
      <div class="nav new-chat-nav menu-control form-menu-control" data-align="right" data-drop="down">
        ${actionRow(
          quickFireShown() ? ChevronsUp : ICON.newChat,
          quickFireShown() ? FIRE_AND_FORGET : newChatLabel,
          (event) => {
            closeFormMenus();
            hideTooltip();
            if (canFire() && (event.metaKey || event.ctrlKey))
              return openQuickFire(event.currentTarget as HTMLElement, renderSidebarTop);
            closeQuickFire();
            startNewChat();
          },
          quickFireOpen(),
        )}
        <button
          class="navrow menu-button new-chat-menu-btn"
          type="button"
          aria-label="More chat options"
          aria-haspopup="menu"
          aria-expanded="false"
          ${tip("More chat options")}
          @click=${(e: Event) => {
            hideTooltip();
            toggleFormMenu(e);
            if (!contextsState.loaded) void ensureContexts();
          }}
        >
          ${icon(ChevronDown, 15)}
        </button>
        <div class="menu-popover" role="menu" hidden>
          <button class="menu-option" type="button" role="menuitem" @click=${startHiddenChatFromMenu}>
            <span class="new-chat-menu-icon" aria-hidden="true">${icon(Ghost, 15)}</span>
            <span class="menu-option-copy"><span class="menu-option-label">Hidden chat</span></span>
          </button>
          ${
            canFire()
              ? html`<button class="menu-option" type="button" role="menuitem" @click=${startFireAndForgetFromMenu}>
                  <span class="new-chat-menu-icon" aria-hidden="true">${icon(ChevronsUp, 15)}</span>
                  <span class="menu-option-copy"><span class="menu-option-label">${FIRE_AND_FORGET}</span></span>
                </button>`
              : nothing
          }
          ${
            personas.length
              ? html`
                  <div class="new-chat-menu-sep" role="separator"></div>
                  <div class="new-chat-menu-head" role="presentation">Bots</div>
                  ${personas.map(
                    (persona) => html`
                      <button
                        class="menu-option"
                        type="button"
                        role="menuitem"
                        @click=${() => startPersonaChatFromMenu(persona.id)}
                      >
                        <span class="new-chat-menu-icon" aria-hidden="true">${personaGlyph(persona.id, 15)}</span>
                        <span class="menu-option-copy"
                          ><span class="menu-option-label" dir="auto">${persona.name}</span></span
                        >
                      </button>
                    `,
                  )}
                `
              : nothing
          }
          ${
            projects.length
              ? html`
                  <div class="new-chat-menu-sep" role="separator"></div>
                  <div class="new-chat-menu-head" role="presentation">Projects</div>
                  ${projects.map((context) => {
                    const label = context.project!.name.trim() || context.name || "Project";
                    return html`
                      <button
                        class="menu-option"
                        type="button"
                        role="menuitem"
                        @click=${() => startProjectChatFromMenu(context.scopeId, label)}
                      >
                        <span class="new-chat-menu-icon" aria-hidden="true"
                          >${projectIconTpl(context.project!.icon, 15) ?? icon(Folder, 15)}</span
                        >
                        <span class="menu-option-copy"><span class="menu-option-label" dir="auto">${label}</span></span>
                      </button>
                    `;
                  })}
                `
              : nothing
          }
        </div>
      </div>
      ${sessionSelectionBar() ?? nothing}
    `,
    appState.topEl,
  );
}

export function syncDocumentTitle(): void {
  if (!appState.me) {
    updateDocumentTitle();
    return;
  }
  const state = mainConversation().state;
  const active = splitState.active
    ? focusedPaneSession()
    : activeSessionForDocumentTitle(sessionsState.list, {
        openingKey: sessionsState.openingKey,
        sessionId: state.sessionId,
        threadRef: state.threadRef,
      });
  let title = active ? sessionTitle(active) : null;
  if (state.ephemeral) title = "Hidden chat";
  updateDocumentTitle(
    appState.currentView,
    title,
    Boolean(active || (!splitState.active && (state.threadRef || state.ephemeral))),
  );
}

const pinDrop = pinDropHandlers();
onPinsChange(renderSidebarTop);

function onNavClick(e: Event): void {
  const target = e.target as Element | null;
  const pinRow = target?.closest<HTMLAnchorElement>(".navrow[data-pin]");
  if (pinRow?.dataset.pin) {
    if (e instanceof MouseEvent && !isPlainLeftClick(e)) return;
    e.preventDefault();
    setScopedSession(null);
    openPinnedApp(pinRow.dataset.pin);
    switchView("app");
    closeSidebarOnNarrowView();
    return;
  }
  const row = target?.closest<HTMLAnchorElement>(".navrow[data-view]");
  const view = row?.dataset.view;
  if (!isView(view)) return;
  if (e instanceof MouseEvent && !isPlainLeftClick(e)) return;
  e.preventDefault();
  setScopedSession(null);
  switchView(view);
  closeSidebarOnNarrowView();
}

export function switchView(v: View, historyMode: "push" | "replace" = "push"): void {
  const navigation = historyMode === "push" ? beginNavigation() : null;
  try {
    showView(v);
  } finally {
    if (navigation && endNavigation(navigation)) syncUrlFromState(undefined, "push");
  }
}

function showView(v: View): void {
  if (!canView(v)) v = "chats";
  closeSidebarOnNarrowView();
  if (appState.currentView === v) {
    refreshActiveView(v);
    return;
  }
  appState.currentView = v;
  capturePageview(v);
  appState.viewRenderSeq++;
  sessionsState.openMenuId = null;
  sessionsState.renamingId = null;
  if (v !== "chats") {
    mainConversation().teardown();
    mainConversation().composer.resetComposer();
  }
  renderSidebarTop();
  syncUrlFromState();
  resetActiveDetail(v);
  switch (v) {
    case "chats": {
      const seq = appState.viewRenderSeq;
      const showChats = () => {
        if (appState.currentView !== "chats" || appState.viewRenderSeq !== seq) return;
        if (mountRestoredCanvas()) drawCanvas();
        else void renderChatsPage();
        renderList();
      };
      if (pendingCanvasRestore) {
        appState.mainEl?.replaceChildren(
          Object.assign(document.createElement("div"), { className: "empty", textContent: "Loading conversations…" }),
        );
        void pendingCanvasRestore.then(showChats);
      } else showChats();
      break;
    }
    case "inbox":
      void renderInbox();
      break;
    case "app":
    case "calendar":
      renderPinnedApp();
      break;
    case "webhooks":
      void renderWebhooksPage();
      break;
    case "crons":
      void renderCronsPage();
      break;
    case "loops":
      void renderLoopsPage();
      break;
    case "contexts":
      void renderContexts();
      break;
    case "files":
      void renderFiles();
      break;
    case "keychain":
      void renderKeychain();
      break;
    case "apps":
      void renderApps();
      break;
    case "memory":
      void renderMemory();
      break;
    case "skills":
      void renderSkills();
      break;
    case "personas":
      void renderPersonasPage();
      break;
    case "meetings":
      void renderMeetingsPage();
      break;
    case "settings":
      renderSettings();
      break;
  }
}

function resetActiveDetail(v: View): void {
  switch (v) {
    case "inbox":
      resetActiveInboxItem();
      break;
    case "webhooks":
      resetActiveWebhook();
      break;
    case "crons":
      resetActiveCron();
      break;
    case "keychain":
      resetActiveKeychainItem();
      break;
    case "loops":
      resetActiveLoop();
      break;
    case "skills":
      resetActiveSkill();
      break;
  }
}

function refreshActiveView(v: View): void {
  resetActiveDetail(v);
  syncUrlFromState();
  switch (v) {
    case "chats":
      if (splitState.active) void refreshSessions({ silent: true, refreshContexts: true });
      else void renderChatsPage();
      break;
    case "inbox":
      void renderInbox();
      break;
    case "app":
    case "calendar":
      renderPinnedApp();
      break;
    case "contexts":
      void renderContexts();
      break;
    case "webhooks":
      void renderWebhooksPage();
      break;
    case "crons":
      void renderCronsPage();
      break;
    case "loops":
      void renderLoopsPage();
      break;
    case "files":
      void renderFiles();
      break;
    case "keychain":
      void renderKeychain();
      break;
    case "apps":
      void renderApps();
      break;
    case "memory":
      void renderMemory();
      break;
    case "skills":
      void renderSkills();
      break;
    case "personas":
      void renderPersonasPage();
      break;
    case "meetings":
      void renderMeetingsPage();
      break;
    case "settings":
      renderSettings();
      break;
  }
}

export function showMainEmpty(text: string): void {
  exitSplitIfActive();
  mainConversation().state.host = null;
  if (appState.mainEl)
    appState.mainEl.replaceChildren(
      Object.assign(document.createElement("div"), { className: "empty", textContent: text }),
    );
}

function showConversationError(unavailable: boolean, sessionId?: string): void {
  showMainEmpty("");
  const host = appState.mainEl;
  if (!host) return;
  let title = unavailable ? "Couldn't load conversation" : "Conversation not found";
  let detail = unavailable
    ? "Something went wrong loading this conversation. Please try again."
    : "This conversation may have been deleted, or you may be signed into an account that doesn’t have access.";
  if (sessionId && !unavailable)
    void sessionUnavailable(sessionId).then((found) => {
      if (!found || !host.querySelector(".conversation-error")) return;
      title = found.message;
      if (found.botAccess) detail = "This chat belongs to a Bot that is no longer shared with you.";
      draw();
    });
  const draw = (): void => {
    render(
      html`
        <section class="conversation-error" aria-labelledby="conversation-error-title">
          <span class="conversation-error-code">${unavailable ? "Connection problem" : "404"}</span>
          <h1 id="conversation-error-title" tabindex="-1">${title}</h1>
          <p>${detail}</p>
          <div class="conversation-error-actions">
            <a class="btn" href=${withBase("/")}>Back to chats</a>
            ${unavailable ? html`<button class="btn" @click=${() => location.reload()}>Try again</button>` : nothing}
          </div>
        </section>
      `,
      host,
    );
    document.title = `${title} · ${brandName()}`;
  };
  draw();
  host.querySelector<HTMLElement>("h1")?.focus();
  renderList();
}

function toggleSidebar(): void {
  setSidebarOpen(!sidebarOpen);
}

export function closeSidebarOnNarrowView(): void {
  if (!isPhone() || !sidebarOpen) return;
  setSidebarOpen(false, false);
  requestAnimationFrame(() => appState.mainEl?.focus({ preventScroll: true }));
}

const EDGE_PX = 28;
const SWIPE_PX = 56;
let swipe: { x: number; y: number; fromEdge: boolean; onDrawer: boolean } | null = null;
appEl.addEventListener(
  "touchstart",
  (e) => {
    if (!isPhone() || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const target = e.target as Element | null;
    const onDrawer = Boolean(target?.closest(".sidebar, .sidebar-scrim"));
    const fromEdge = !sidebarOpen && t.clientX <= EDGE_PX;
    if (!fromEdge && !(sidebarOpen && onDrawer)) return;
    swipe = { x: t.clientX, y: t.clientY, fromEdge, onDrawer };
  },
  { passive: true },
);
appEl.addEventListener(
  "touchend",
  (e) => {
    if (!swipe) return;
    const t = e.changedTouches[0];
    const s = swipe;
    swipe = null;
    if (!t) return;
    const dx = t.clientX - s.x;
    const dy = Math.abs(t.clientY - s.y);
    if (Math.abs(dx) < SWIPE_PX || dy > Math.abs(dx) * 0.8) return;
    if (s.fromEdge && dx > 0 && !sidebarOpen) setSidebarOpen(true);
    else if (s.onDrawer && dx < 0 && sidebarOpen) setSidebarOpen(false, false);
  },
  { passive: true },
);
appEl.addEventListener("touchcancel", () => (swipe = null), { passive: true });

onPhoneChange((phone) => {
  if (phone && sidebarOpen) setSidebarOpen(false, false);
  else syncSidebarAccessibility(false);
});

function setSidebarOpen(open: boolean, moveFocus = true): void {
  if (open && isPhone()) document.dispatchEvent(new CustomEvent("qm:close-overlays"));
  if (!open) closeFormMenus();
  sidebarOpen = open;
  (appEl as HTMLElement).querySelector(".layout")?.classList.toggle("sidebar-closed", !sidebarOpen);
  (appEl as HTMLElement).querySelector(".sidebar")?.setAttribute("data-tip-placement", open ? "top" : "right");
  updateSidebarToggleLabels();
  renderSidebarTop();
  syncSidebarAccessibility(moveFocus);
}

function syncSidebarAccessibility(moveFocus: boolean): void {
  const root = appEl as HTMLElement;
  const sidebar = root.querySelector<HTMLElement>(".sidebar");
  const main = root.querySelector<HTMLElement>(".main");
  const scrim = root.querySelector<HTMLButtonElement>(".sidebar-scrim");
  const modal = isPhone() && sidebarOpen;
  if (!sidebar || !main || !scrim) return;
  main.inert = modal;
  sidebar.setAttribute("role", modal ? "dialog" : "navigation");
  if (modal) sidebar.setAttribute("aria-modal", "true");
  else sidebar.removeAttribute("aria-modal");
  scrim.hidden = !modal;
  if (!moveFocus || !isPhone()) return;

  const next = sidebarOpen
    ? sidebar.querySelector<HTMLElement>(".sidebar-collapse-toggle")
    : root.querySelector<HTMLElement>(".mobile-menu-btn");
  requestAnimationFrame(() => next?.focus());
}

function onSidebarKeydown(event: KeyboardEvent): void {
  if (!isPhone() || !sidebarOpen) return;
  if (event.key === "Escape" && event.defaultPrevented) return;
  if (event.key === "Escape" && closeOpenSessionMenu()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  trapDialogFocus(event, () => setSidebarOpen(false));
}

function sidebarToggleLabel(): string {
  return sidebarOpen ? "Hide sidebar" : "Show sidebar";
}

function updateSidebarToggleLabels(): void {
  const collapseLabel = sidebarToggleLabel();
  (appEl as HTMLElement).querySelectorAll<HTMLButtonElement>(".sidebar-toggle").forEach((btn) => {
    btn.setAttribute("aria-expanded", sidebarOpen ? "true" : "false");
    btn.setAttribute("aria-label", collapseLabel);
    attachTooltip(btn, collapseLabel);
  });
}

export function replacePanePreservingFocus(host: HTMLElement): void {
  if (!appState.mainEl) return;
  replaceChildrenPreservingFocus(appState.mainEl, host);
}

window.addEventListener("popstate", () => {
  if (!appState.me) return;
  cancelNavigation();
  const routed = ["crons", "webhooks", "inbox", "skills", "personas", "keychain"];
  const { view: linkedView, session, item } = parseDeepLink(UI_BASE, location.pathname, location.search);
  const view = isView(linkedView) ? linkedView : "chats";
  if (view === appState.currentView && routed.includes(view)) {
    if (view === "crons") routeCronsHistory(item);
    else if (view === "webhooks") routeWebhooksHistory(item);
    else if (view === "skills") routeSkillsHistory(item);
    else if (view === "personas") routePersonasHistory(item);
    else if (view === "keychain") routeKeychainHistory(item);
    else routeInboxHistory(item);
    return;
  }
  if (view !== "chats") openViewAt(view, item, "replace");
  else void restoreChatsEntry(session);
});

document.addEventListener("visibilitychange", reloadIntoServedRelease);
window.addEventListener("online", reloadIntoServedRelease);

window.addEventListener("focus", () => {
  if (!appState.me || reloadIntoServedRelease()) return;
  void refreshPins();
  if (appState.currentView === "contexts") void renderContexts();
  else if (appState.currentView === "keychain") void renderKeychain();
  else if (appState.currentView === "chats") {
    void refreshSessions({ silent: true, refreshContexts: true });
    refreshOpenTrees();
  }
});

function warmDeferredChunks(): void {
  const warm = (): void => void import("@earendil-works/pi-web-ui").catch(() => {});
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback;
  if (ric) ric(warm);
  else setTimeout(warm, 1500);
}

async function openAppEditChat(slug: string): Promise<void> {
  const user = appState.me?.user ?? "anon";
  const threadRef = appEditThreadRef(user, slug);
  if (storedDraft(threadRef) === `Update my deployed app "${slug}": `) saveDraft(threadRef, "");
  const existing =
    sessionsState.list.find((s) => s.threadRef === threadRef) ??
    (await fetchSessionRow({ threadRef }).catch(swallowAs("web-ui: find app edit chat", null)));
  if (existing) {
    void openSession(existing);
    return;
  }
  startNewChat(null, null, threadRef);
  renderList();
}

export async function bootSafely(): Promise<void> {
  try {
    await boot();
  } catch (e) {
    if (shellMounted) swallow("web-ui: boot", e);
    else renderAuthGate({ kind: "unreachable" });
  }
}

document.addEventListener("click", (e) => {
  if (!shellMounted || e.defaultPrevented || !isPlainLeftClick(e)) return;
  const anchor = e.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
  if (!anchor?.href || anchor.hasAttribute("download")) return;
  const file = fileLinkTarget(anchor.href, location.origin, UI_BASE);
  if (file) {
    e.preventDefault();
    openFileLink(file, anchor.href);
    return;
  }
  const target = sessionLinkTarget(anchor.href, location.origin, UI_BASE);
  if (!target) return;
  e.preventDefault();
  void openSessionAtMessage(target.session, target.seq).then((found) => {
    if (!found) location.assign(anchor.href);
  });
});

export async function boot(): Promise<void> {
  if (new URLSearchParams(location.search).get("themeOnly") === "1") return;
  captureConnectionReturn(location.href);
  captureSlackReturn(location.href);
  const params = new URLSearchParams(location.search);
  const {
    view: wanted,
    session: wantedSession,
    item: wantedItem,
    file: wantedFile,
  } = parseDeepLink(UI_BASE, location.pathname, location.search);
  if (wanted === "app-share") {
    await import("./app-share-embed")
      .then(({ bootAppShare }) => bootAppShare(params))
      .catch((e: unknown) => {
        reportHandledError("web-ui: app-share", e);
        renderAuthGate({ kind: "unreachable" });
      });
    return;
  }
  const appEditEmbed = wanted === "app-edit" && params.get("embed") === "1";
  document.body.classList.toggle("app-edit-embed", appEditEmbed);
  markDesktopEmbed(appEditEmbed);
  const prefillRoute = wanted === null || wanted === "new";
  const prefill = prefillRoute && !wantedSession ? (params.get("q")?.slice(0, 20_000) ?? null) : null;
  const onboard = wanted === "onboard" && !wantedSession;
  const explicitChat = Boolean(wantedSession) || wanted === "app-edit" || prefill !== null || onboard;
  const chatsLink = wanted === null || wanted === "chats";
  const linkedId = wantedSession && chatsLink ? wantedSession : null;
  let transcriptUnavailable = false;
  const wantedSeq = messageLinkSeq(location.search);
  const loadLinkedTranscript = (id: string) =>
    loadMessageTranscript((window) => fetchTranscript(id, window), wantedSeq, TAIL_TURNS).catch((error: unknown) => {
      transcriptUnavailable = !(error instanceof ApiError && (error.status === 404 || error.status === 403));
      return null;
    });
  const transcriptPrefetch = linkedId ? loadLinkedTranscript(linkedId) : null;
  const approvalsPrefetch = linkedId ? fetchSessionApprovals(linkedId) : null;
  const runtimeConfigFetch = fetchRuntimeConfig();
  const remoteSplitFetch = fetchRemoteSplit();
  const openNewChatFetch = loadOpenNewChat();
  void loadChatPrefs();

  let r: Response;
  try {
    r = await webFetch(withBase("/me"));
  } catch {
    renderAuthGate({ kind: "unreachable" });
    return;
  }
  if (r.status === 401) {
    const body = (await r.json().catch(() => ({}))) as SigninRequired;
    authMode = body.mode ?? "portal";
    renderAuthGate(gateFor(authMode));
    return;
  }
  if (!r.ok) {
    renderAuthGate({ kind: "unreachable" });
    return;
  }
  resetKeychainState();
  appState.me = (await r.json()) as Me;
  void initializeBrowserErrors(appState.me);
  void initializeAnalytics(appState.me, isView(wanted) && canView(wanted) ? wanted : "chats");
  void ensureContexts();
  void refreshPins();
  void loadPersonas().then(() => {
    notifyPanesChanged();
    for (const conversation of allConversations()) conversation.redraw();
  });
  authMode = appState.me.mode ?? "portal";
  clearPortalAttempt();
  if (appState.me.individualModelAuth && !appState.me.modelAuthConnected) {
    shellMounted = false;
    renderModelConnectGate();
    return;
  }
  const sessions = refreshSessions({ showLoading: true });
  const personalScope = appState.me.personalScope;
  const prefetchedConfig = await runtimeConfigFetch;
  const runtimeConfig =
    prefetchedConfig?.scopeId === personalScope ? prefetchedConfig : await fetchRuntimeConfig(personalScope);
  if (runtimeConfig) {
    seedRuntimeConfig(personalScope, runtimeConfig);
  }
  resyncModelSelection();
  mountShell();
  renderList();
  shellMounted = true;
  ensureDeliveryStream();
  startNotifications(
    (sessionId) => void openSessionAtMessage(sessionId, null, undefined, "push"),
    (sessionId) => openConversationIds().includes(sessionId),
  );
  warmDeferredChunks();
  void refreshInbox({ silent: true });
  const connectedProvider = params.get("status") === "connected" ? params.get("connector") : null;
  if (connectedProvider) markConnectorConnected(connectedProvider);
  const viewIntent = isView(wanted) && canView(wanted) && wanted !== "chats";
  const restoreLast = viewIntent || !(await openNewChatFetch);
  if (restoreLast) loadPersistedSplit();
  if (restoreLast && !explicitChat) {
    const restore = adoptRemoteSplit(remoteSplitFetch).then(async () => {
      if (viewIntent && restoredCanvasNeedsSessionList()) await sessions;
    });
    pendingCanvasRestore = restore;
    void restore.then(() => {
      if (pendingCanvasRestore === restore) pendingCanvasRestore = null;
    });
    if (!viewIntent) await restore;
  }

  const bareEntry = !viewIntent && !explicitChat && !connectedProvider;
  if (restoreLast && bareEntry && !restoredCanvasNeedsSessionList()) mountRestoredCanvas(true);

  if (wantedSession && !viewIntent && wanted !== "app-edit") {
    const transcript = transcriptPrefetch ?? loadLinkedTranscript(wantedSession);
    const linked = (await transcript)?.session;
    if (linked) {
      exitSplitIfActive();
      await showLinkedSession(linked, transcript, wantedSeq, approvalsPrefetch ?? undefined);
      return;
    }
    await sessions;
    const match = sessionsState.list.find((s) => s.id === wantedSession);
    if (match) {
      exitSplitIfActive();
      revealSessionSurface(match);
      await openSession(match, undefined, undefined, "replace");
    } else {
      showConversationError(transcriptUnavailable, wantedSession);
    }
    return;
  }

  if (viewIntent) {
    if (wanted === "keychain") {
      const provider = params.get("connector");
      const status = params.get("status");
      if (provider && status) noteConnectorResult(provider, status);
    }
    if (wanted === "contexts" || wanted === "files" || wanted === "apps") {
      const scope =
        params.get("scope") ?? (wantedItem ? resolveProjectScope(await ensureContexts(), wantedItem) : null);
      if (scope) contextsState.selected = scope;
    }
    if (wantedFile) openFileById(wantedFile);
    openViewAt(wanted as View, wantedItem, "push");
    return;
  }

  await sessions;

  if (prefill !== null) {
    history.replaceState(null, "", deepLinkPath(UI_BASE, "chats", null));
    saveDraft(newChatDraftKey(appState.me.user), prefill);
    exitSplitIfActive();
    mainConversation().newChat();
    return;
  }

  if (onboard) {
    history.replaceState(null, "", deepLinkPath(UI_BASE, "chats", null));
    exitSplitIfActive();
    mainConversation().newChat(undefined, welcomeThreadRef(appState.me.user));
    renderSidebarTop();
    return;
  }

  if (wanted === "app-edit") {
    const slug = (params.get("slug") ?? "").toLowerCase();
    if (/^[a-z0-9-]{1,63}$/.test(slug)) {
      await openAppEditChat(slug);
      if (params.get("embed") === "1") watchAppPage(slug);
      return;
    }
    showMainEmpty("This edit link is missing a valid app name.");
    return;
  }

  const me = appState.me;
  if (connectedProvider && sessionsState.list.length) {
    const recent = [...sessionsState.list].sort((a, b) => activityOf(b) - activityOf(a))[0]!;
    exitSplitIfActive();
    await openSession(recent, undefined, undefined, "replace");
  } else if (bareEntry && offersGetStarted(me, storedFlag)) {
    if (restoreLast) openNewChat(null, null, welcomeThreadRef(me.user));
    else mainConversation().newChat(undefined, welcomeThreadRef(me.user));
    renderSidebarTop();
  } else if (!(restoreLast && mountRestoredCanvas()) && !mainConversation().state.threadRef) {
    mainConversation().newChat();
  }
}

window.addEventListener("qm:new-session", () => {
  if (!appState.me) return;
  hideTooltip();
  startNewChat();
});

window.addEventListener(WEB_MESSAGE_SENT_EVENT, () => {
  if (!appState.me || appState.me.hasSentWebMessage) return;
  appState.me.hasSentWebMessage = true;
  renderSidebarTop();
});

window.addEventListener("qm:prepare-update", (event) => {
  (event as CustomEvent<{ ready: boolean }>).detail.ready = true;
});
