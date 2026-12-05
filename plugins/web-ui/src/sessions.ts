import { openSessionShare } from "./session-share";
import { onCustomEmojiLoaded, openProjectIconPicker, projectIconTpl } from "./project-icon";
import { html, nothing, render, type TemplateResult } from "lit";
import { meetingOf, meetingsPageParts, meetingsReady, mountMeetingNote } from "./meeting-note";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import {
  Archive,
  Ban,
  Binoculars,
  Bot,
  Target,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Clock3,
  Cog,
  Columns2,
  CornerLeftUp,
  EllipsisVertical,
  Folder,
  Hash,
  Link,
  Lock,
  Mail,
  MailOpen,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Smile,
  SquareTerminal,
  Users,
  X,
  type IconNode,
} from "lucide";
import {
  fetchSessionApprovals,
  fetchSessionChildren,
  fetchSessionPage,
  fetchSessionRow,
  fetchTranscript,
  currentEarlierCount,
  detachSession,
  inheritedTranscript,
  itemsToMessages,
  regenerateTitle,
  sharedContextLabel,
  slackThreadUrl,
  TAIL_TURNS,
  type TranscriptPage,
  updateSession,
  type PendingApproval,
  type CoreProject,
  type CoreSession,
} from "./core-bridge";
import { deepLinkPath, isPlainLeftClick, sessionLink, UI_BASE } from "./deep-link";
import {
  cachedTranscript,
  clearTranscriptCache,
  dropTranscript,
  pageAnchor,
  storeTranscript,
  transcriptChanged,
} from "./transcript-cache";
import { reportHandledError } from "./browser-errors";
import {
  activityOf,
  automationRunLabel,
  chatBrowseStatusMatches,
  bumpActivity,
  sidebarSessions,
  groupProjectSessions,
  sidebarProjectSeeds,
  recencyGroup,
  mergeChildren,
  mergeFirstPage,
  rowIndicators,
  type RowIndicators,
  chatSurfaceOf,
  repliesAsViewer,
  surfaceOf,
  splitPinned,
  upsertSessions,
  withPendingSession,
  withoutUnsentPending,
  type RecentItem,
  type ChatBrowseStatus,
} from "./session-list";
import { tip } from "./tooltip";
import {
  chatWithPersonaId,
  personaById,
  personaEditable,
  personaGlyph,
  personaName,
  personaSeeds,
  viewPersona,
} from "./personas";
import { errMessage, swallow, swallowAs } from "../../chassis/src/errors";
import { UNLISTED_SESSION_SURFACES } from "../../chassis/src/session-surfaces.ts";
import { copyText, menuSelect, relTime, renameField, sheenLabel, workingWave } from "./ui";
import { chatSurfaceMark } from "./surface-mark";
import { icon } from "./icons";
import { listPageTpl } from "./list-page";
import {
  contextsState,
  ensureContexts,
  openProjectDetail,
  personalScopeId,
  renameProject,
  setProjectIcon,
  scopeChip,
} from "./contexts";
import { groupDmLabel, groupDmText } from "./group-dm-label";
import { groupAvatarStackTpl } from "./group-avatars";
import { transcriptModel } from "./model-options";
import { appState, closeSidebarOnNarrowView, renderSidebarTop, syncDocumentTitle, syncUrlFromState } from "./shell";
import { beginNavigation, endNavigation } from "./url-history";
import { allConversations, isLiveConversation, mainConversation } from "./conversations";
import type { Conversation } from "./conv-types";
import {
  startNewChatInCanvas,
  mountRestoredCanvas,
  openBackgroundInCanvas,
  openSessionBeside,
  sessionBeside,
  drawCanvas,
  closeSessionSurfaces,
  sessionInCanvas,
  splitInterceptsOpen,
} from "./split";
import { canvasToast, splitState } from "./split-dock";
import { beginSessionDrag, endPaneDrag } from "./split-drag";
import { notifyPanesChanged } from "./split-header";
import { isCompactLayout } from "./viewport";
import { liveTurnOf } from "./working-dot";
import { fireAndForgetMark } from "./fire-and-forget";
import { reportSessionSwitch } from "./browser-errors.ts";
import { emptySelection, pruneSelection, selectionClick, type SessionSelection } from "./session-select";
import { beginBotDrag, botDropHandlers, endBotDrag, SESSION_DRAG_TYPE } from "./bot-drop";

export const sessionsState = {
  list: [] as CoreSession[],
  loaded: false,
  openMenuId: null as string | null,
  renamingId: null as string | null,
  openingKey: null as string | null,
  webOnly: false,
  groupByActivity: false,
  hasArchived: false,
  collapsedProjectScopes: new Set<string>(),
  expandedProjectScopes: new Set<string>(),
};

let selection: SessionSelection = emptySelection();
type SessionPatch = {
  title?: string | null;
  archived?: boolean;
  pinned?: boolean;
  color?: string | null;
  unread?: boolean;
};
let keptUnreadId: string | null = null;
const sessionPatchTails = new Map<string, Promise<void>>();
const sessionPatchVersions = new Map<string, number>();
let sessionPatchGeneration = 0;
let sessionPatchEpoch = 0;

export function clearSessionSelection(): boolean {
  if (!selection.ids.size && !selection.anchor) return false;
  selection = emptySelection();
  selectColorOpen = false;
  redrawSelection();
  return true;
}

export function hasSessionSelection(): boolean {
  return selection.ids.size > 0;
}

let selectColorOpen = false;

function redrawSelection(): void {
  renderList();
  renderSidebarTop();
}

function visibleRowOrder(): string[] {
  const el = appState.listEl;
  if (!el) return [];
  return [...el.querySelectorAll<HTMLElement>("[data-session-id]")]
    .filter((row) => !row.closest("[hidden]"))
    .map((n) => n.dataset.sessionId ?? "")
    .filter(Boolean);
}

export function storedFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function storeFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    void 0;
  }
}

const WEB_ONLY_KEY = "web-ui:web-only";
const GROUP_BY_ACTIVITY_KEY = "web-ui:sidebar-group-by-activity";
sessionsState.webOnly = storedFlag(WEB_ONLY_KEY);
sessionsState.groupByActivity = storedFlag(GROUP_BY_ACTIVITY_KEY);

let sessionsLoading = false;
let sessionsNotice = "";
let sessionRefreshSeq = 0;
let recentContextsRequest: Promise<void> | null = null;
const RECENT_CONTEXT_MAX_AGE_MS = 30_000;
let renameDraft = "";
const refreshingTitleIds = new Set<string>();
let showArchived = false;
const SESSION_BATCH_SIZE = 50;
let activeCursor: string | null = null;
let activePaged = false;
let archivedCursor: string | null = null;
let archivedLoaded = false;
let pageLoading: "active" | "archived" | null = null;
let chatsPageRows: CoreSession[] = [];
let chatsPageCursor: string | null = null;
let chatsPageLoading = false;
let chatsPageSeq = 0;
let chatsPageQueryTimer: ReturnType<typeof setTimeout> | null = null;

let chatsPageScope: string | null = null;
let chatsPageQuery = "";
let chatsPageStatus: ChatBrowseStatus = "active";
let chatsPageSurface = "all";
let chatsPageHost: HTMLElement | null = null;

export function resetSessionsState(): void {
  selection = emptySelection();
  selectColorOpen = false;
  sessionPatchGeneration++;
  sessionPatchEpoch++;
  sessionPatchTails.clear();
  sessionPatchVersions.clear();
  for (const t of treeRefreshes.values()) if (t.timer) clearTimeout(t.timer);
  treeRefreshes.clear();
  unseenThreadRows.clear();
  if (listRefreshTimer) clearTimeout(listRefreshTimer);
  listRefreshTimer = null;
  listRefreshAt = 0;
  sessionsState.list = [];
  sessionsState.loaded = false;
  listCurrent = false;
  listRequestedAt = 0;
  sessionsRefreshRunning = false;
  queuedSessionsRefresh = null;
  sessionRefreshSeq++;
  sessionsState.openMenuId = null;
  sessionsState.renamingId = null;
  sessionsState.openingKey = null;
  clearTranscriptCache();
  sessionsState.collapsedProjectScopes.clear();
  sessionsState.expandedProjectScopes.clear();
  renameDraft = "";
  refreshingTitleIds.clear();
  showArchived = false;
  sessionsState.hasArchived = false;
  activeCursor = null;
  activePaged = false;
  archivedCursor = null;
  archivedLoaded = false;
  pageLoading = null;
  chatsPageRows = [];
  chatsPageCursor = null;
  chatsPageLoading = false;
  chatsPageSeq++;
  if (chatsPageQueryTimer) clearTimeout(chatsPageQueryTimer);
  chatsPageQueryTimer = null;
  chatsPageScope = null;
  chatsPageQuery = "";
  chatsPageStatus = "active";
  chatsPageSurface = "all";
  chatsPageHost = null;
  recentContextsRequest = null;
}

function projectSeedsForRecents() {
  return sidebarProjectSeeds(contextsState.list, sessionsState.groupByActivity, personaSeeds());
}

function recentItemActivity(item: RecentItem): number {
  if (item.kind === "session") return activityOf(item.session);
  if (item.sessions[0]) return activityOf(item.sessions[0]);
  const context = contextsState.list.find((candidate) => candidate.scopeId === item.scopeId);
  return context?.lastActivityAt ?? context?.project?.createdAt ?? context?.project?.updatedAt ?? 0;
}

function recentItemsFor(sessions: readonly CoreSession[]): RecentItem[] {
  return groupProjectSessions(sessions, projectSeedsForRecents()).sort(
    (a, b) => recentItemActivity(b) - recentItemActivity(a),
  );
}

function loadRecentContexts(force = false): void {
  const fresh = contextsState.loaded && Date.now() - contextsState.loadedAt < RECENT_CONTEXT_MAX_AGE_MS;
  if (appState.currentView !== "chats" || recentContextsRequest || (!force && fresh)) return;
  const request = ensureContexts(force || !fresh).then(() => {
    if (appState.currentView === "chats") renderList();
  });
  recentContextsRequest = request;
  void request.finally(() => {
    if (recentContextsRequest === request) recentContextsRequest = null;
  });
}

function listWhen(ms: number): string {
  if (Date.now() - ms < 6 * 86_400_000) return relTime(ms);
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}

export function sessionSlackUrl(s: Pick<CoreSession, "threadRef">): string | null {
  return slackThreadUrl(appState.me?.slackWorkspaceUrl ?? null, s.threadRef);
}

function projectName(scopeId: string): string | null {
  return projectOf(scopeId)?.name ?? null;
}

function projectOf(scopeId: string): CoreProject | null {
  return contextsState.list.find((context) => context.scopeId === scopeId)?.project ?? null;
}

function projectMenuKey(scopeId: string): string {
  return `project:${scopeId}`;
}

export function defaultSessionTitle(s: CoreSession): string {
  const automation = automationRunLabel(s);
  if (automation) return automation;
  const project = projectName(s.scopeId);
  if (project) return project;
  const surface = surfaceOf(s);
  if (surface === "web") return "Web chat";
  if (s.type === "channel") return channelLabel(s) ?? "Channel";
  if (s.type === "group") return groupDmText(s.channelName) ?? s.channelName?.trim() ?? "Group DM";
  return surface === "chat" ? "Direct message" : "Untitled chat";
}

function channelLabel(s: CoreSession): string | null {
  return s.channelName && s.channelName.trim() ? `#${s.channelName.replace(/^#/, "")}` : null;
}

export function groupDmTitle(s: CoreSession): TemplateResult | string {
  if (s.title && s.title.trim()) return s.title;
  if (projectName(s.scopeId)) return defaultSessionTitle(s);
  if (s.type !== "group") return defaultSessionTitle(s);
  const label = groupDmLabel(s.channelName);
  if (!label) return defaultSessionTitle(s);
  return html`<span class="group-dm-title" ${tip(label.text)}>
    <span class="group-dm-count">${label.count}</span>
    <span class="group-dm-names">${label.text}</span>
  </span>`;
}

export function sessionTitle(s: CoreSession): string {
  return s.title && s.title.trim() ? s.title : defaultSessionTitle(s);
}

function visibleSessions(): CoreSession[] {
  const sorted = sidebarSessions(sessionsState.list).sort((a, b) => activityOf(b) - activityOf(a));
  return sessionsState.webOnly ? sorted.filter((s) => surfaceOf(s) === "web") : sorted;
}

export function renderList(): void {
  markOpenSessionsRead();
  syncDocumentTitle();
  if (chatsPageShowing()) drawChatsPage();
  if (!appState.listEl) return;
  const visible = visibleSessions();
  const active = visible.filter((s) => !s.archived && !meetingOf(s));
  const archived = visible.filter((s) => s.archived);
  const { pinned, rest } = splitPinned(active);
  const shownThreads = new Set(visible.map((session) => session.threadRef));
  const activeItems = recentItemsFor(rest);
  const archivedItems: RecentItem[] = archived.map((session) => ({
    kind: "session",
    session,
  }));
  armMidnightRefresh();
  if (meetingsPageShowing()) drawMeetingsPage();
  render(
    html`
      ${detachDropZone()}
      ${
        pinned.length
          ? html`
              <div class="recents-group pinned-head">
                <span class="pinned-head-glyph">${icon(Pin, 11)}</span><span>Pinned</span>
              </div>
              <div class="pinned-children">
                ${repeat(
                  pinned,
                  (session) => session.threadRef,
                  (session) => sessionRow(session),
                )}
              </div>
            `
          : nothing
      }
      ${groupedRows(activeItems, shownThreads)}
      ${
        activeCursor
          ? html`<button
              class="archived-toggle"
              type="button"
              ?disabled=${pageLoading === "active"}
              aria-busy=${pageLoading === "active" ? "true" : "false"}
              @click=${() => void loadMoreSessions("active")}
            >
              ${sheenLabel("Show more conversations", pageLoading === "active")}
            </button>`
          : nothing
      }
      ${
        archived.length || sessionsState.hasArchived
          ? html`
              <button class="archived-toggle ${showArchived ? "open" : ""}" @click=${toggleShowArchived}>
                ${icon(showArchived ? ChevronDown : ChevronRight, 14)}
                ${sheenLabel("Archived", pageLoading === "archived" && !archivedLoaded)}
              </button>
              ${
                showArchived
                  ? html`<div class="archived-children">
                      ${groupedRows(archivedItems, shownThreads)}
                      ${
                        archivedCursor
                          ? html`<button
                              class="archived-toggle"
                              type="button"
                              ?disabled=${pageLoading === "archived"}
                              aria-busy=${pageLoading === "archived" ? "true" : "false"}
                              @click=${() => void loadMoreSessions("archived")}
                            >
                              ${sheenLabel("Show more archived conversations", pageLoading === "archived")}
                            </button>`
                          : nothing
                      }
                    </div>`
                  : nothing
              }
            `
          : nothing
      }
      ${sessionsNotice ? html`<div class="empty" style="padding:16px">${sessionsNotice}</div>` : ""}
      ${sessionsLoading ? html`<div class="empty" style="padding:16px">Loading conversations...</div>` : ""}
      ${
        !sessionsLoading && !sessionsNotice && visible.length === 0
          ? html`<div class="empty" style="padding:16px">
              ${sessionsState.list.length ? "Only web conversations are shown." : "No conversations yet."}
            </div>`
          : ""
      }
    `,
    appState.listEl,
  );
  const beforePrune = selection.ids.size;
  selection = pruneSelection(selection, new Set(visibleRowOrder()));
  if (selection.ids.size !== beforePrune) renderSidebarTop();
  if (sessionsState.openMenuId) {
    requestAnimationFrame(() => placeSessionMenu(appState.listEl?.querySelector(".session-menu-popover") ?? undefined));
  }
  notifyPanesChanged();
}

const NEW_CHAT_TOOLTIP = "Start a new chat";
const PROJECT_OPTIONS_TOOLTIP = "Project options";
const CHAT_OPTIONS_TOOLTIP = "Chat options";

function newChatHint(name: string): string {
  return `Start a new chat in ${name}`;
}

function groupAvatars(item: Extract<RecentItem, { kind: "project" }>): TemplateResult | typeof nothing {
  if (item.groupKind !== "group") return nothing;
  const context = contextsState.list.find((candidate) => candidate.scopeId === item.scopeId);
  return groupAvatarStackTpl(context && !context.project ? (context.groupMembers ?? []) : []);
}

function recentItem(item: RecentItem, shownThreads: ReadonlySet<string>): TemplateResult {
  if (item.kind === "session") return sessionRow(item.session);
  const collapsed = sessionsState.collapsedProjectScopes.has(item.scopeId);
  let glyph: IconNode | null = Folder;
  let glyphSize = 14;
  if (item.groupKind === "personal") glyph = null;
  else if (item.groupKind === "channel") glyph = Hash;
  else if (item.groupKind === "group") {
    glyph = Users;
    glyphSize = 12;
  }
  const personaId = item.groupKind === "persona" ? item.scopeId.slice("persona:".length) : null;
  if (personaId) glyph = Bot;
  let fallbackName = personaId ? "Bot" : "Project";
  if (item.groupKind === "channel") fallbackName = "Channel";
  else if (item.groupKind === "group") fallbackName = "Group DM";
  const name = item.name ?? fallbackName;
  let customGlyph = glyph === Folder ? projectIconTpl(projectOf(item.scopeId)?.icon, 14) : null;
  if (personaId) customGlyph = personaGlyph(personaId, 14);
  const childrenId = `recent-${item.scopeId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const menuKey = projectMenuKey(item.scopeId);
  const menuOpen = sessionsState.openMenuId === menuKey;
  const drop = personaId
    ? botDropHandlers(personaId)
    : botDropHandlers(null, (s) => s.scopeId === item.scopeId && Boolean(personaById(s.personaId)));
  return html`
    <section
      class="recent-project ${item.sessions.some(isActiveRow) ? "active" : ""}"
      aria-label=${`${name} ${personaId ? "bot" : "project"}`}
      @dragenter=${drop.dragenter}
      @dragover=${drop.dragover}
      @dragleave=${drop.dragleave}
      @drop=${drop.drop}
    >
      ${
        sessionsState.renamingId === menuKey
          ? projectRenameRow(item)
          : html`<div class="recent-project-head">
              <button
                class="recent-project-toggle"
                type="button"
                aria-expanded=${collapsed ? "false" : "true"}
                aria-controls=${childrenId}
                @click=${() => toggleRecentProject(item.scopeId)}
              >
                <span class="recent-project-glyph">
                  ${
                    glyph && !collapsed
                      ? html`<span class="glyph">${customGlyph ?? icon(glyph, glyphSize)}</span>`
                      : nothing
                  }
                  <span class="chev">${icon(collapsed ? ChevronRight : ChevronDown, 13)}</span>
                </span>
                <span class="recent-project-name" dir="auto">${name.replace(/^#/, "")}</span>
              </button>
              <div class="session-menu recent-project-menu ${menuOpen ? "menu-open" : ""}">
                ${groupAvatars(item)}
                <button
                  class="session-menu-btn"
                  data-menu-id=${menuKey}
                  type="button"
                  aria-label=${`Options for ${name}`}
                  aria-haspopup="menu"
                  aria-expanded=${menuOpen ? "true" : "false"}
                  ${tip(PROJECT_OPTIONS_TOOLTIP)}
                  @click=${(e: Event) => toggleSessionMenu(e, menuKey)}
                >
                  ${icon(EllipsisVertical, 15)}
                </button>
                ${menuOpen ? projectMenuPopover(item) : nothing}
              </div>
              <button
                class="recent-project-new-chat"
                type="button"
                aria-label=${newChatHint(name)}
                ${tip(NEW_CHAT_TOOLTIP)}
                @click=${(event: Event) =>
                  personaId
                    ? startPersonaChatFromSidebar(event, personaId)
                    : startProjectChat(event, item.scopeId, item.name)}
              >
                ${icon(Plus, 15)}
              </button>
            </div>`
      }
      <div class="recent-project-children" id=${childrenId} ?hidden=${collapsed}>
        ${collapsed ? nothing : projectChildren(item, shownThreads)}
      </div>
    </section>
  `;
}

const PROJECT_PREVIEW_ROWS = 5;

function projectChildren(
  item: Extract<RecentItem, { kind: "project" }>,
  shownThreads: ReadonlySet<string>,
): TemplateResult {
  const children = item.sessions.filter((session) => shownThreads.has(session.threadRef));
  const capped = item.groupKind !== "personal" && children.length > PROJECT_PREVIEW_ROWS;
  const expanded = sessionsState.expandedProjectScopes.has(item.scopeId);
  const rows =
    capped && !expanded ? children.filter((session, i) => i < PROJECT_PREVIEW_ROWS || keepVisible(session)) : children;
  return html`${repeat(
    rows,
    (session) => session.threadRef,
    (session) => sessionRow(session, true),
  )}${
    capped
      ? html`<button
          class="archived-toggle recent-project-more"
          type="button"
          aria-expanded=${expanded ? "true" : "false"}
          @click=${() => toggleProjectExpanded(item.scopeId)}
        >
          ${expanded ? "Show less" : "Show more"}
        </button>`
      : nothing
  }`;
}

function keepVisible(s: CoreSession): boolean {
  return (
    isActiveRow(s) || selection.ids.has(s.id) || sessionsState.openMenuId === s.id || sessionsState.renamingId === s.id
  );
}

function toggleProjectExpanded(scopeId: string): void {
  if (sessionsState.expandedProjectScopes.has(scopeId)) sessionsState.expandedProjectScopes.delete(scopeId);
  else sessionsState.expandedProjectScopes.add(scopeId);
  renderList();
}

function toggleRecentProject(scopeId: string): void {
  if (sessionsState.collapsedProjectScopes.has(scopeId)) sessionsState.collapsedProjectScopes.delete(scopeId);
  else sessionsState.collapsedProjectScopes.add(scopeId);
  renderList();
}

export function startTemporaryChat(): Conversation {
  closeSidebarOnNarrowView();
  const navigation = beginNavigation();
  try {
    const conv = mainConversation();
    conv.newTemporaryChat();
    return conv;
  } finally {
    if (endNavigation(navigation)) syncUrlFromState(null, "replace");
  }
}

export function startNewChat(
  scopeId: string | null = null,
  name: string | null = null,
  threadRef?: string,
): Conversation | null {
  closeSidebarOnNarrowView();
  const navigation = beginNavigation();
  try {
    return openNewChat(scopeId, name, threadRef);
  } finally {
    if (endNavigation(navigation)) syncUrlFromState(undefined, "push");
  }
}

export function openNewChat(scopeId: string | null, name: string | null, threadRef?: string): Conversation | null {
  if (scopeId) sessionsState.collapsedProjectScopes.delete(scopeId);
  const pane = startNewChatInCanvas(scopeId ?? undefined, threadRef);
  if (pane) return pane;
  const conv = mainConversation();
  if (threadRef) conv.mountContinuable(threadRef, null, scopeId, [], name);
  else addPendingSession(conv.newChat(scopeId ? { scopeId, name } : undefined), scopeId, name);
  return conv;
}

function startProjectChat(event: Event, scopeId: string, name: string | null): void {
  event.stopPropagation();
  startNewChat(scopeId, name);
}

function startPersonaChatFromSidebar(event: Event, personaId: string): void {
  event.stopPropagation();
  void chatWithPersonaId(personaId);
}

function personaMenuPopover(personaId: string): TemplateResult {
  return html`
    <div class="session-menu-popover" role="menu" ${ref(placeSessionMenu)} @click=${(e: Event) => e.stopPropagation()}>
      <button
        class="session-menu-option"
        type="button"
        role="menuitem"
        @click=${() => {
          sessionsState.openMenuId = null;
          viewPersona(personaId);
        }}
      >
        ${icon(Bot, 15)}<span>View bot</span>
      </button>
      ${
        personaEditable(personaId)
          ? html`<button
              class="session-menu-option"
              type="button"
              role="menuitem"
              @click=${() => {
                sessionsState.openMenuId = null;
                viewPersona(personaId, true);
              }}
            >
              ${icon(Pencil, 15)}<span>Edit bot</span>
            </button>`
          : nothing
      }
    </div>
  `;
}

function projectMenuPopover(item: Extract<RecentItem, { kind: "project" }>): TemplateResult {
  if (item.groupKind === "persona") return personaMenuPopover(item.scopeId.slice("persona:".length));
  const owned = projectOf(item.scopeId)?.ownerId === appState.me?.user;
  return html`
    <div class="session-menu-popover" role="menu" ${ref(placeSessionMenu)} @click=${(e: Event) => e.stopPropagation()}>
      <button
        class="session-menu-option"
        type="button"
        role="menuitem"
        @click=${() => openProjectFromMenu(item.scopeId)}
      >
        ${icon(Folder, 15)}<span>View project</span>
      </button>
      ${
        owned
          ? html`<button
              class="session-menu-option"
              type="button"
              role="menuitem"
              @click=${() => beginRename(projectMenuKey(item.scopeId), item.name ?? "")}
            >
              ${icon(Pencil, 15)}<span>Rename</span>
            </button>`
          : nothing
      }
      ${
        projectOf(item.scopeId)
          ? html`<button
              class="session-menu-option"
              type="button"
              role="menuitem"
              @click=${(event: Event) => changeProjectIcon(event, item.scopeId)}
            >
              ${icon(Smile, 15)}<span>${projectOf(item.scopeId)?.icon ? "Change icon" : "Add icon"}</span>
            </button>`
          : nothing
      }
    </div>
  `;
}

function changeProjectIcon(event: Event, scopeId: string): void {
  const head = (event.currentTarget as HTMLElement).closest(".recent-project-head");
  sessionsState.openMenuId = null;
  renderList();
  const anchor = head?.querySelector<HTMLElement>(".recent-project-toggle");
  const project = projectOf(scopeId);
  if (!anchor || !project) return;
  openProjectIconPicker({
    anchor,
    current: project.icon,
    onPick: async (value) => {
      const latest = projectOf(scopeId);
      const error = latest ? await setProjectIcon(latest, value) : "This project is no longer available.";
      renderList();
      return error;
    },
  });
}

onCustomEmojiLoaded(() => renderList());

function openProjectFromMenu(scopeId: string): void {
  sessionsState.openMenuId = null;
  openProjectDetail(scopeId);
}

function projectRenameRow(item: Extract<RecentItem, { kind: "project" }>): TemplateResult {
  const menuKey = projectMenuKey(item.scopeId);
  return html`<div class="recent-project-head renaming">
    ${renameInput(menuKey, "Rename project", () => commitProjectRename(item))}
  </div>`;
}

async function commitProjectRename(item: Extract<RecentItem, { kind: "project" }>): Promise<void> {
  if (sessionsState.renamingId !== projectMenuKey(item.scopeId)) return;
  const next = renameDraft.trim();
  sessionsState.renamingId = null;
  renameDraft = "";
  renderList();
  const project = projectOf(item.scopeId);
  if (!project || !next || next === project.name) return;
  await renameProject(project, next);
  renderList();
}

let meetingsPageHost: HTMLElement | null = null;
let showMeetingsPage: () => void = () => {};

export function setMeetingsPageOpener(open: () => void): void {
  showMeetingsPage = open;
}

function meetingsPageShowing(): boolean {
  return Boolean(meetingsPageHost && appState.mainEl && meetingsPageHost.parentElement === appState.mainEl);
}

export async function renderMeetingsPage(): Promise<void> {
  if (appState.currentView !== "meetings") return;
  await meetingsReady();
  drawMeetingsPage();
  await refreshSessions({ silent: true });
}

export function drawMeetingsPage(): void {
  if (appState.currentView !== "meetings" || !appState.mainEl) return;
  mainConversation().state.host = null;
  if (!meetingsPageHost || meetingsPageHost.parentElement !== appState.mainEl) {
    meetingsPageHost = document.createElement("div");
    meetingsPageHost.className = "pane chats-page meetings-page";
    appState.mainEl.replaceChildren(meetingsPageHost);
  }
  const parts = meetingsPageParts({ open: openMeetingSession, showPage: showMeetingsPage, redraw: drawMeetingsPage });
  const rows = parts.enabled
    ? visibleSessions()
        .filter((s) => !s.archived && meetingOf(s))
        .map((s) => chatPageRow(s))
    : [];
  render(
    listPageTpl({
      title: "Meetings",
      ...(parts.controls ? { controls: parts.controls } : {}),
      ...(parts.notices.length ? { filters: html`<div class="meetings-notices">${parts.notices}</div>` } : {}),
      rows,
      empty: parts.enabled
        ? "No meetings yet. Record one from the QM desktop app."
        : "Meetings aren't turned on for you.",
    }),
    meetingsPageHost,
  );
}

export async function renderChatsPage(): Promise<void> {
  if (appState.currentView !== "chats") return;
  await ensureContexts();
  drawChatsPage();
  await loadChatsPage(false);
}

function chatsPageShowing(): boolean {
  return Boolean(chatsPageHost && appState.mainEl && chatsPageHost.parentElement === appState.mainEl);
}

async function loadChatsPage(append: boolean): Promise<void> {
  if (append && !chatsPageCursor) return;
  const seq = ++chatsPageSeq;
  chatsPageLoading = true;
  if (!append) chatsPageCursor = null;
  drawChatsPage();
  try {
    const page = await fetchSessionPage({
      limit: SESSION_BATCH_SIZE,
      before: append ? chatsPageCursor : null,
      status: chatsPageStatus,
      scope: chatsPageScope,
      q: chatsPageQuery,
      ...(chatsPageSurface === "all" ? {} : { surface: chatsPageSurface }),
    });
    if (seq !== chatsPageSeq) return;
    chatsPageRows = append ? [...chatsPageRows, ...page.sessions] : [...(page.pinned ?? []), ...page.sessions];
    chatsPageCursor = page.nextCursor;
    sessionsState.list = upsertSessions(sessionsState.list, [...(page.pinned ?? []), ...page.sessions]);
    sessionsNotice = "";
  } catch (e) {
    if (seq !== chatsPageSeq) return;
    sessionsNotice = errMessage(e, "Failed to load conversations.");
  } finally {
    if (seq === chatsPageSeq) {
      chatsPageLoading = false;
      drawChatsPage();
    }
  }
}

function reloadChatsPage(): void {
  chatsPageRows = [];
  void loadChatsPage(false);
}

export function drawChatsPage(): void {
  if (appState.currentView !== "chats" || !appState.mainEl || splitState.active) return;
  mainConversation().state.host = null;
  if (!chatsPageHost || chatsPageHost.parentElement !== appState.mainEl) {
    chatsPageHost = document.createElement("div");
    chatsPageHost.className = "pane chats-page";
    appState.mainEl.replaceChildren(chatsPageHost);
  }
  const cached = new Map(sessionsState.list.map((s) => [s.id, s]));
  const rows = chatsPageRows
    .map((s) => cached.get(s.id) ?? s)
    .filter((s) => chatBrowseStatusMatches(s, chatsPageStatus))
    .map((s) => chatPageRow(s));
  if (chatsPageCursor)
    rows.push(
      html`<div class="list-footer">
        <button
          class="btn"
          type="button"
          ?disabled=${chatsPageLoading}
          aria-busy=${chatsPageLoading ? "true" : "false"}
          @click=${() => void loadChatsPage(true)}
        >
          ${sheenLabel("Show more conversations", chatsPageLoading)}
        </button>
      </div>`,
    );
  let empty = "No conversations yet. Start a new chat.";
  if (chatsPageLoading && chatsPageRows.length === 0) empty = "Loading conversations…";
  else if (chatsPageScope || chatsPageQuery.trim() || chatsPageStatus !== "active" || chatsPageSurface !== "all") {
    empty = "No conversations match.";
  }
  render(
    listPageTpl({
      title: "Chats",
      scope: chatsPageScope,
      onScope: (s) => {
        chatsPageScope = s;
        reloadChatsPage();
      },
      action: { label: "New chat", onClick: () => startNewChat() },
      search: {
        value: chatsPageQuery,
        placeholder: "Search chats…",
        onInput: (v) => {
          chatsPageQuery = v;
          if (chatsPageQueryTimer) clearTimeout(chatsPageQueryTimer);
          chatsPageQueryTimer = setTimeout(() => {
            chatsPageQueryTimer = null;
            reloadChatsPage();
          }, 250);
          drawChatsPage();
        },
      },
      filters: html`<div class="chat-filters">
        <div class="resource-tabs" role="tablist" aria-label="Conversation status">
          ${(
            [
              ["active", "Active"],
              ["waiting", "Waiting"],
              ["archived", "Archived"],
            ] as const
          ).map(
            ([value, label]) =>
              html`<button
                role="tab"
                type="button"
                aria-selected=${chatsPageStatus === value}
                class=${chatsPageStatus === value ? "active" : ""}
                @click=${() => {
                  chatsPageStatus = value;
                  reloadChatsPage();
                }}
              >
                ${label}
              </button>`,
          )}
        </div>
        <div class="list-select">
          ${menuSelect({
            value: chatsPageSurface,
            ariaLabel: "Filter by surface",
            onSelect: (value) => {
              chatsPageSurface = value ?? "all";
              reloadChatsPage();
            },
            options: [
              { value: "all", label: "All surfaces" },
              { value: "web", label: "Web" },
              ...(appState.me?.chatSurfaces ?? []).map(({ kind, label }) => ({ value: kind, label })),
            ],
          })}
        </div>
      </div>`,
      rows,
      empty,
    }),
    chatsPageHost,
  );
}

export const syncWorkingPulse = (el?: Element): void => {
  if (!(el instanceof Element)) return;
  const running = (): Animation[] => el.getAnimations({ subtree: true });
  const pin = (): void => {
    for (const a of running()) a.startTime = 0;
  };
  if (running().length > 0) pin();
  else requestAnimationFrame(pin);
};

function liveThreads(): ReadonlySet<string> {
  const live = new Set<string>();
  for (const conv of allConversations()) {
    const ref = liveTurnOf(conv.state);
    if (ref) live.add(ref);
  }
  return live;
}

export const workingMark = (): TemplateResult =>
  html`<span class="working-mark" ${ref(syncWorkingPulse)}>${workingWave()}</span>`;

function statusMarks(ind: RowIndicators): TemplateResult {
  return html`${ind.working ? workingMark() : nothing}${
    ind.awaiting ? html`<span class="awaiting-dot" aria-label="Waiting for your reply"></span>` : nothing
  }`;
}

export function backgroundIcons(background: NonNullable<RowIndicators["background"]>): TemplateResult {
  return html`${background.jobs > 0 ? icon(Cog, 11) : nothing}${background.watches > 0 ? icon(Binoculars, 11) : nothing}${
    background.crons > 0 ? icon(Clock3, 11) : nothing
  }${background.goal ? icon(Target, 11) : nothing}`;
}

function backgroundChip(s: CoreSession, ind: RowIndicators): TemplateResult | typeof nothing {
  const background = ind.background;
  if (!background) return nothing;
  return html`<span
    class="bg-chip"
    role="button"
    tabindex="0"
    aria-label="${background.label}. Click to inspect"
    ${tip(`${background.label}. Click to inspect`)}
    @click=${(e: Event) => openBackgroundInspector(e, s)}
    @keydown=${(e: KeyboardEvent) => (e.key === "Enter" || e.key === " ") && openBackgroundInspector(e, s)}
    >${backgroundIcons(background)}</span
  >`;
}

function openBackgroundInspector(e: Event, s: CoreSession): void {
  e.stopPropagation();
  e.preventDefault();
  if (openBackgroundInCanvas(s)) return;
  mainConversation().requestBackgroundPanel(s.id || null, s.threadRef);
  void openSession(s);
}

function isActiveRow(s: CoreSession): boolean {
  if (splitState.active) return Boolean(s.id) && sessionInCanvas(s.id);
  if (sessionsState.openingKey) return Boolean(s.id) && s.id === sessionsState.openingKey;
  const main = mainConversation().state;
  return Boolean((main.sessionId && s.id === main.sessionId) || (main.threadRef && s.threadRef === main.threadRef));
}

function chatPageRow(s: CoreSession): TemplateResult {
  const ind = rowIndicators(s, liveThreads());
  const readOnly = !repliesAsViewer(s) && !s.canContinue;
  const color = displaySessionColor(s.color);
  return html`
    <div class="list-row chat-row ${color ? "colored" : ""}" style=${color ? `--session-color:${color}` : nothing}>
      <a
        class="chat-row-open"
        href=${deepLinkPath(UI_BASE, "chats", s.id)}
        @click=${(e: MouseEvent) => {
          if (!isPlainLeftClick(e)) return;
          e.preventDefault();
          void openSession(s);
        }}
      >
        <span class="list-row-title"
          >${statusMarks(ind)}<span dir="auto">${groupDmTitle(s)}</span>${backgroundChip(s, ind)}</span
        >
        <span class="list-row-meta">
          ${unreadDot(s)} ${scopeChip(s.scopeId, s.channelName ?? null)}
          ${chatSurfaceMark(s, 13, "surface surface-mark")}
          ${readOnly ? html`<span class="ro-lock" ${tip("Read-only")}>${icon(Lock, 12)}</span>` : nothing}
          <span class="list-row-date">${listWhen(activityOf(s))}</span>
          <span class="chat-row-arrow" aria-hidden="true">${icon(ChevronRight, 16)}</span>
        </span>
      </a>
      ${
        s.id
          ? html`<span class="chat-row-actions">
              <button
                class="icon-btn"
                type="button"
                ${tip(s.pinned ? "Unpin" : "Pin")}
                aria-label=${`${s.pinned ? "Unpin" : "Pin"} ${sessionTitle(s)}`}
                @click=${() => {
                  setPinned(s, !s.pinned);
                  drawChatsPage();
                }}
              >
                ${s.pinned ? icon(PinOff, 13.5) : icon(Pin, 13.5)}
              </button>
              <button
                class="icon-btn"
                type="button"
                ${tip("Share conversation")}
                aria-label=${`Share ${sessionTitle(s)}`}
                @click=${() => void openSessionShare(s.id)}
              >
                ${icon(Link, 13.5)}
              </button>
              <button
                class="icon-btn"
                type="button"
                ${tip(s.archived ? "Unarchive" : "Archive")}
                aria-label=${`${s.archived ? "Unarchive" : "Archive"} ${sessionTitle(s)}`}
                @click=${() => {
                  setArchived(s, !s.archived);
                  drawChatsPage();
                }}
              >
                ${s.archived ? icon(ArchiveRestore, 13.5) : icon(Archive, 13.5)}
              </button>
            </span>`
          : nothing
      }
    </div>
  `;
}

const pendingForkThreads = new Set<string>();

export function addPendingSession(
  threadRef: string,
  scopeId: string | null,
  channelName: string | null,
  pendingFork = false,
): void {
  const scope = scopeId ?? personalScopeId();
  let type: CoreSession["type"] = "dm";
  if (scope?.startsWith("group:")) type = "group";
  else if (scope?.startsWith("channel:")) type = "channel";
  const pending: CoreSession = {
    id: "",
    type,
    scopeId: scope ?? "",
    threadRef,
    createdAt: Date.now(),
    title: pendingFork ? "Forking…" : null,
    channelName,
    archived: false,
    canContinue: true,
  };
  if (pendingFork) pendingForkThreads.add(threadRef);
  sessionsState.list = withPendingSession(sessionsState.list, pending);
  renderList();
}

export function replacePendingSession(threadRef: string, session: CoreSession): void {
  sessionPatchEpoch++;
  pendingForkThreads.delete(threadRef);
  sessionsState.list = withPendingSession(withoutUnsentPending(sessionsState.list, threadRef), session);
  renderList();
}

export function dropPendingSession(threadRef: string): void {
  pendingForkThreads.delete(threadRef);
  sessionsState.list = withoutUnsentPending(sessionsState.list, threadRef);
  renderList();
}

export function bumpSessionActivity(threadRef: string): void {
  sessionsState.list = bumpActivity(sessionsState.list, threadRef, Date.now());
  renderList();
}

function groupedRows(list: RecentItem[], shownThreads: ReadonlySet<string>): TemplateResult {
  const now = Date.now();
  const items: { key: string; tpl: TemplateResult }[] = [];
  let group: string | null = null;
  for (const item of list) {
    const key = item.kind === "session" ? item.session.threadRef : projectMenuKey(item.scopeId);
    if (
      item.kind === "session"
        ? !shownThreads.has(item.session.threadRef)
        : item.sessions.length > 0 &&
          sessionsState.openMenuId !== key &&
          sessionsState.renamingId !== key &&
          !item.sessions.some((session) => shownThreads.has(session.threadRef))
    )
      continue;
    const dateless = item.kind === "project" && item.sessions.length === 0;
    const g = recencyGroup(recentItemActivity(item), now);
    if (!dateless && g !== group) {
      group = g;
      items.push({ key: `group:${g}`, tpl: html`<div class="recents-group">${g}</div>` });
    }
    items.push({ key, tpl: recentItem(item, shownThreads) });
  }
  return html`${repeat(
    items,
    (it) => it.key,
    (it) => it.tpl,
  )}`;
}

let midnightTimer: number | undefined;
function armMidnightRefresh(): void {
  if (midnightTimer !== undefined) window.clearTimeout(midnightTimer);
  const d = new Date();
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
  midnightTimer = window.setTimeout(
    () => {
      midnightTimer = undefined;
      renderList();
    },
    Math.max(1_000, next - Date.now()),
  );
}

function surfaceGlyph(s: CoreSession): TemplateResult | typeof nothing {
  if (surfaceOf(s) === "core") return html`<span class="surface-glyph">${icon(SquareTerminal, 12)}</span>`;
  return chatSurfaceMark(s, 12, "surface-glyph");
}

function personaRowGlyph(s: CoreSession): TemplateResult | typeof nothing {
  if (!sessionsState.groupByActivity || !s.personaId) return nothing;
  return html`<span class="surface-glyph" ${tip(personaName(s.personaId))}>${personaGlyph(s.personaId, 12)}</span>`;
}

function rowContext(s: CoreSession): string | null {
  let label = projectName(s.scopeId) ?? sharedContextLabel(s.scopeId, s.channelName ?? null);
  if (surfaceOf(s) === "chat") label = s.type === "group" ? groupDmText(s.channelName) : channelLabel(s);
  return label && label !== sessionTitle(s) ? label : null;
}

function sessionRow(s: CoreSession, projectChild = false): TemplateResult {
  const saved = Boolean(s.id);
  if (saved && sessionsState.renamingId === s.id) return renameRow(s);
  const active = isActiveRow(s);
  const menuOpen = saved && sessionsState.openMenuId === s.id;
  const refreshingTitle = saved && refreshingTitleIds.has(s.id);
  const untitledProjectChild = projectChild && !s.title?.trim();
  let title = sessionTitle(s);
  if (untitledProjectChild) title = surfaceOf(s) === "web" ? "Web chat" : "New chat";
  const readOnly = !repliesAsViewer(s) && !s.canContinue;
  const surface = surfaceOf(s);
  const context = projectChild ? null : rowContext(s);
  const ind = rowIndicators(s, liveThreads());
  const working = ind.working;
  const color = displaySessionColor(s.color);
  let titleContent: string | TemplateResult = groupDmTitle(s);
  if (refreshingTitle || pendingForkThreads.has(s.threadRef)) {
    titleContent = html`<span class="sheen-label title-sheen thinking-sheen" data-sheen=${title}>${title}</span>`;
  } else if (untitledProjectChild) {
    titleContent = title;
  }
  const ariaLabel = [
    title,
    chatSurfaceOf(s)?.label ?? (surface === "core" ? surface : null),
    context,
    working ? "agent is working" : null,
    s.awaitingInput ? "waiting for your reply" : null,
    readOnly ? "read-only" : null,
    showsUnread(s) ? "unread" : null,
    s.pinned ? "pinned" : null,
    selection.ids.has(s.id) ? "selected" : null,
    relTime(activityOf(s)),
  ]
    .filter(Boolean)
    .join(", ");
  return html`
    <div
      data-session-id=${saved ? s.id : nothing}
      class="session-row ${active ? "active" : ""} ${saved && sessionBeside(s.id) ? "beside" : ""} ${saved && selection.ids.has(s.id) ? "selected" : ""} ${menuOpen ? "menu-open" : ""} ${readOnly ? "read-only" : ""} ${refreshingTitle ? "title-refreshing" : ""} ${working ? "working" : ""} ${s.awaitingInput ? "awaiting-input" : ""} ${showsUnread(s) ? "unread" : ""} ${projectChild ? "project-child" : ""} ${color ? "colored" : ""}"
      style=${color ? `--session-color:${color}` : nothing}
    >
      <a
        class="session"
        href=${saved ? deepLinkPath(UI_BASE, "chats", s.id) : nothing}
        aria-busy=${refreshingTitle || pendingForkThreads.has(s.threadRef) ? "true" : "false"}
        aria-disabled=${pendingForkThreads.has(s.threadRef) ? "true" : nothing}
        aria-label=${ariaLabel}
        aria-keyshortcuts="Space Shift+Space Control+Space Meta+Space"
        draggable=${saved ? "true" : "false"}
        @dragstart=${(e: DragEvent) => onSessionDragStart(e, s)}
        @dragend=${() => endSessionDrag()}
        @mousedown=${(e: MouseEvent) => {
          if (saved && e.shiftKey) e.preventDefault();
        }}
        @click=${(e: MouseEvent) => {
          if (saved && e.button === 0 && (e.shiftKey || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            selection = selectionClick(selection, visibleRowOrder(), s.id, {
              shift: e.shiftKey,
              toggle: e.metaKey || e.ctrlKey,
            });
            redrawSelection();
            return;
          }
          const beside = saved && e.button === 0 && e.altKey;
          if (beside) e.preventDefault();
          if (beside && openSessionBeside(s)) return;
          if (saved && !beside && !isPlainLeftClick(e)) return;
          e.preventDefault();
          const hadSelection = selection.ids.size > 0;
          selection = { ids: new Set(), anchor: saved ? s.id : null, shiftRange: new Set() };
          selectColorOpen = false;
          if (hadSelection) redrawSelection();
          void openSession(s);
        }}
        @keydown=${(e: KeyboardEvent) => {
          if (!saved || e.key !== " ") return;
          e.preventDefault();
          selection = selectionClick(selection, visibleRowOrder(), s.id, {
            shift: e.shiftKey,
            toggle: !e.shiftKey || e.metaKey || e.ctrlKey,
          });
          redrawSelection();
        }}
        @dblclick=${(e: Event) => {
          if (!saved) return;
          e.preventDefault();
          startRename(s);
        }}
        @contextmenu=${(e: MouseEvent) => {
          if (!saved) return;
          e.preventDefault();
          e.stopPropagation();
          sessionsState.openMenuId = s.id;
          renderList();
        }}
      >
        <div class="title" aria-live="polite">
          ${statusMarks(ind)}${surfaceGlyph(s)}${personaRowGlyph(s)}${s.fireAndForget ? fireAndForgetMark() : nothing}<span
            class="tl"
            dir="auto"
            >${titleContent}</span
          >${backgroundChip(s, ind)}${context ? html`<span class="row-context" ${tip(context)}>${context}</span>` : nothing}${unreadDot(s)}
        </div>
      </a>
      ${
        saved
          ? html`<div class="session-menu">
              <button
                class="session-menu-btn session-share-btn"
                type="button"
                ${tip("Share conversation")}
                aria-label=${`Share ${sessionTitle(s)}`}
                @click=${(e: Event) => {
                  e.stopPropagation();
                  void openSessionShare(s.id);
                }}
              >
                ${icon(Link, 13.5)}
              </button>
              <button
                class="session-menu-btn session-archive-btn"
                type="button"
                ${tip(s.archived ? "Unarchive" : "Archive")}
                aria-label=${`${s.archived ? "Unarchive" : "Archive"} ${sessionTitle(s)}`}
                @click=${(e: Event) => {
                  e.stopPropagation();
                  setArchived(s, !s.archived);
                }}
              >
                ${s.archived ? icon(ArchiveRestore, 13.5) : icon(Archive, 13.5)}
              </button>
              <button
                class="session-menu-btn"
                data-menu-id=${s.id}
                type="button"
                ${tip(CHAT_OPTIONS_TOOLTIP)}
                aria-label=${`Options for ${sessionTitle(s)}`}
                aria-haspopup="menu"
                aria-expanded=${menuOpen ? "true" : "false"}
                @click=${(e: Event) => toggleSessionMenu(e, s.id)}
              >
                ${icon(EllipsisVertical, 15)}
              </button>
              ${menuOpen ? sessionMenuPopover(s) : nothing}
            </div>`
          : nothing
      }
    </div>
  `;
}

let draggingChildId: string | null = null;

function liftForDragSnapshot(target: EventTarget | null): void {
  if (!(target instanceof HTMLElement)) return;
  target.classList.add("drag-snapshot");
  requestAnimationFrame(() => target.classList.remove("drag-snapshot"));
}

export function onSessionDragStart(e: DragEvent, s: CoreSession): void {
  if (!s.id) {
    e.preventDefault();
    return;
  }
  e.dataTransfer?.setData(SESSION_DRAG_TYPE, s.id);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  liftForDragSnapshot(e.currentTarget);
  draggingChildId = s.parentSessionId ? s.id : null;
  appState.listEl?.classList.toggle("detach-drop-target", Boolean(draggingChildId));
  if (!draggingChildId) beginSessionDrag(s);
  const several = selection.ids.has(s.id) && selection.ids.size > 1;
  if (draggingChildId) beginBotDrag([]);
  else beginBotDrag(several ? sessionsState.list.filter((row) => selection.ids.has(row.id)) : [s]);
}

export function endSessionDrag(): void {
  endBotDrag();
  draggingChildId = null;
  appState.listEl?.classList.remove("detach-drop-target");
  appState.listEl?.querySelector(".detach-drop-zone")?.classList.remove("over");
  endPaneDrag();
}

async function promoteSession(id: string): Promise<void> {
  sessionsState.openMenuId = null;
  endSessionDrag();
  try {
    await detachSession(id);
    await refreshSessions({ silent: true });
  } catch (error) {
    canvasToast(errMessage(error));
    renderList();
  }
}

function detachDropZone(): TemplateResult {
  return html`<div
    class="detach-drop-zone"
    @dragenter=${(e: DragEvent) => {
      if (!draggingChildId) return;
      e.preventDefault();
      (e.currentTarget as HTMLElement).classList.add("over");
    }}
    @dragover=${(e: DragEvent) => {
      if (!draggingChildId) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    }}
    @dragleave=${(e: DragEvent) => (e.currentTarget as HTMLElement).classList.remove("over")}
    @drop=${(e: DragEvent) => {
      const id = draggingChildId;
      (e.currentTarget as HTMLElement).classList.remove("over");
      if (!id) return;
      e.preventDefault();
      endSessionDrag();
      void promoteSession(id);
    }}
  >
    ${icon(CornerLeftUp, 13)}<span>Drop to make a top-level session</span>
  </div>`;
}

const placeSessionMenu = (el?: Element): void => {
  if (!(el instanceof HTMLElement)) return;
  el.classList.remove("drop-up");
  const margin = 8;
  const scrollport = el.closest(".list")?.getBoundingClientRect();
  const bottomLimit = Math.min(window.innerHeight, scrollport?.bottom ?? Infinity) - margin;
  const topLimit = Math.max(0, scrollport?.top ?? 0) + margin;
  const rect = el.getBoundingClientRect();
  const anchorTop = el.parentElement?.getBoundingClientRect().top ?? rect.top;
  if (rect.bottom > bottomLimit && anchorTop - 4 - rect.height >= topLimit) {
    el.classList.add("drop-up");
  }
};

function sessionMenuPopover(s: CoreSession): TemplateResult {
  const archived = Boolean(s.archived);
  const pinned = Boolean(s.pinned);
  const refreshingTitle = refreshingTitleIds.has(s.id);
  return html`
    <div class="session-menu-popover" role="menu" ${ref(placeSessionMenu)} @click=${(e: Event) => e.stopPropagation()}>
      ${
        isCompactLayout()
          ? nothing
          : html`<button
              class="session-menu-option"
              type="button"
              role="menuitem"
              @click=${() => {
                sessionsState.openMenuId = null;
                openSessionBeside(s);
              }}
            >
              ${icon(Columns2, 15)}<span>Open beside</span>
            </button>`
      }
      <button class="session-menu-option" type="button" role="menuitem" @click=${() => void copySessionLink(s)}>
        ${icon(Link, 15)}<span>Copy link</span>
      </button>
      <button class="session-menu-option" type="button" role="menuitem" @click=${() => setUnread(s, !s.unread)}>
        ${s.unread ? icon(MailOpen, 15) : icon(Mail, 15)}<span>${s.unread ? "Mark as read" : "Mark as unread"}</span>
      </button>
      <button class="session-menu-option" type="button" role="menuitem" @click=${() => setPinned(s, !pinned)}>
        ${pinned ? icon(PinOff, 15) : icon(Pin, 15)}<span>${pinned ? "Unpin" : "Pin"}</span>
      </button>
      <button class="session-menu-option" type="button" role="menuitem" @click=${() => startRename(s)}>
        ${icon(Pencil, 15)}<span>Rename</span>
      </button>
      <button
        class="session-menu-option"
        type="button"
        role="menuitem"
        ?disabled=${refreshingTitle}
        @click=${() => void refreshSessionTitle(s)}
      >
        ${icon(RefreshCw, 15)}<span>${refreshingTitle ? "Refreshing title" : "Refresh title"}</span>
      </button>
      <button class="session-menu-option" type="button" role="menuitem" @click=${() => setArchived(s, !archived)}>
        ${archived ? icon(ArchiveRestore, 15) : icon(Archive, 15)}<span>${archived ? "Unarchive" : "Archive"}</span>
      </button>
      ${sessionColorRow(s)}
    </div>
  `;
}

const SESSION_COLORS = ["#f43f5e", "#f59e0b", "#10b981", "#3b82f6", "#8b5cf6", "#ec4899"] as const;
const LEGACY_SESSION_COLORS = new Map([
  ["#ef4444", SESSION_COLORS[0]],
  ["#f59e0b", SESSION_COLORS[1]],
  ["#22c55e", SESSION_COLORS[2]],
  ["#3b82f6", SESSION_COLORS[3]],
  ["#a855f7", SESSION_COLORS[4]],
  ["#ec4899", SESSION_COLORS[5]],
]);

function displaySessionColor(color: string | null | undefined): string | null {
  if (!color) return null;
  const normalized = color.toLowerCase();
  return LEGACY_SESSION_COLORS.get(normalized) ?? normalized;
}

function sessionColorRow(s: CoreSession): TemplateResult {
  const current = displaySessionColor(s.color);
  const isPreset = SESSION_COLORS.includes(current as (typeof SESSION_COLORS)[number]);
  return html`
    <div class="session-menu-colors" role="group" aria-label="Row color">
      ${SESSION_COLORS.map(
        (c) => html`
          <button
            class="color-swatch ${current === c ? "selected" : ""}"
            type="button"
            style=${`--swatch:${c}`}
            aria-label=${`Color row ${c}`}
            aria-pressed=${current === c ? "true" : "false"}
            @click=${() => setColor(s, current === c ? null : c)}
          ></button>
        `,
      )}
      <label class="color-swatch custom ${current && !isPreset ? "selected" : ""}" ${tip("Custom color (RGB picker)")}>
        <input
          type="color"
          aria-label="Custom row color"
          value=${current ?? SESSION_COLORS[3]}
          @click=${(e: Event) => e.stopPropagation()}
          @input=${(e: InputEvent) => previewColor(s, (e.currentTarget as HTMLInputElement).value)}
          @change=${(e: Event) => setColor(s, (e.currentTarget as HTMLInputElement).value)}
        />
      </label>
      ${
        current
          ? html`<button
              class="color-swatch clear"
              type="button"
              ${tip("Clear color")}
              aria-label="Clear row color"
              @click=${() => setColor(s, null)}
            >
              ${icon(X, 12)}
            </button>`
          : nothing
      }
    </div>
  `;
}

function renameRow(s: CoreSession): TemplateResult {
  return html`<div class="session-row renaming">
    ${renameInput(s.id, "Rename conversation", () => commitRename(s))}
  </div>`;
}

function renameInput(menuKey: string, ariaLabel: string, commit: () => Promise<void>): TemplateResult {
  return renameField({
    label: ariaLabel,
    value: renameDraft,
    input: (value) => {
      renameDraft = value;
    },
    commit: () => void commit(),
    cancel: () => cancelRename(menuKey),
  });
}

function toggleShowArchived(): void {
  showArchived = !showArchived;
  if (showArchived && !archivedLoaded) void loadMoreSessions("archived");
  renderList();
}

async function loadMoreSessions(kind: "active" | "archived"): Promise<void> {
  if (pageLoading) return;
  const archived = kind === "archived";
  const before = archived ? archivedCursor : activeCursor;
  if (!archived && !before) return;
  pageLoading = kind;
  const epoch = sessionPatchEpoch;
  renderList();
  try {
    const page = await fetchSessionPage({
      limit: SESSION_BATCH_SIZE,
      before,
      status: kind,
      ...(sessionsState.webOnly ? { surface: "web" } : {}),
    });
    if (epoch !== sessionPatchEpoch) return;
    sessionsState.list = upsertSessions(sessionsState.list, page.sessions);
    if (archived) {
      archivedCursor = page.nextCursor;
      archivedLoaded = true;
    } else {
      activeCursor = page.nextCursor;
      activePaged = true;
    }
  } catch (e) {
    sessionsNotice = errMessage(e, "Failed to load conversations.");
  } finally {
    pageLoading = null;
    renderList();
  }
}

export function setWebOnly(webOnly: boolean): void {
  if (sessionsState.webOnly === webOnly) return;
  sessionsState.webOnly = webOnly;
  storeFlag(WEB_ONLY_KEY, webOnly);
  activeCursor = null;
  activePaged = false;
  archivedCursor = null;
  archivedLoaded = false;
  if (showArchived) void loadMoreSessions("archived");
  renderList();
  void refreshSessions({ silent: true });
}

export function setGroupByActivity(groupByActivity: boolean): void {
  if (sessionsState.groupByActivity === groupByActivity) return;
  sessionsState.groupByActivity = groupByActivity;
  storeFlag(GROUP_BY_ACTIVITY_KEY, groupByActivity);
  renderList();
}

export function revealSessionSurface(s: CoreSession): void {
  if (!sessionsState.webOnly || surfaceOf(s) === "web" || automationRunLabel(s)) return;
  setWebOnly(false);
}

async function copySessionLink(s: CoreSession): Promise<void> {
  sessionsState.openMenuId = null;
  renderList();
  await copyText(sessionLink(location.origin, UI_BASE, s.id));
}

function toggleSessionMenu(e: Event, id: string): void {
  e.stopPropagation();
  sessionsState.openMenuId = sessionsState.openMenuId === id ? null : id;
  renderList();
}

function startRename(s: CoreSession): void {
  beginRename(s.id, sessionTitle(s));
}

function beginRename(key: string, draft: string): void {
  sessionsState.openMenuId = null;
  sessionsState.renamingId = key;
  renameDraft = draft;
  renderList();
  requestAnimationFrame(() => {
    const input = appState.listEl?.querySelector<HTMLInputElement>(".session-rename-input");
    if (!input) return;
    input.focus();
    input.select();
  });
}

function focusSessionMenuButton(menuKey: string): void {
  requestAnimationFrame(() => {
    const buttons = appState.listEl?.querySelectorAll<HTMLButtonElement>(".session-menu-btn") ?? [];
    [...buttons].find((button) => button.dataset.menuId === menuKey)?.focus();
  });
}

function cancelRename(menuKey: string): void {
  sessionsState.renamingId = null;
  renameDraft = "";
  renderList();
  focusSessionMenuButton(menuKey);
}

export function closeOpenSessionMenu(): boolean {
  const menuKey = sessionsState.openMenuId;
  if (!menuKey) return false;
  sessionsState.openMenuId = null;
  renderList();
  focusSessionMenuButton(menuKey);
  return true;
}

async function commitRename(s: CoreSession): Promise<void> {
  if (sessionsState.renamingId !== s.id) return;
  const next = renameDraft.trim();
  sessionsState.renamingId = null;
  renameDraft = "";
  renderList();
  const resolved = (s.title ?? "").trim();
  if (next === resolved) return;
  const desired = !next || next === defaultSessionTitle(s) ? null : next;
  if (desired === null && !resolved) return;
  await persistSessionPatch(s.id, { title: desired });
}

export function archiveSessionById(sessionId: string): void {
  const s = sessionsState.list.find((x) => x.id === sessionId);
  if (s && !s.archived) {
    setArchived(s, true);
    return;
  }
  closeSessionSurfaces(sessionId);
  if (!s) void persistSessionPatch(sessionId, { archived: true });
}

export function sessionSelectionBar(): TemplateResult | null {
  const n = selection.ids.size;
  if (!n) return null;
  const rows = sessionsState.list.filter((s) => selection.ids.has(s.id));
  const allArchived = rows.length > 0 && rows.every((s) => s.archived);
  const allPinned = rows.length > 0 && rows.every((s) => s.pinned);
  return html`
    <div
      class="section-label recents-label multi-select-bar"
      role="toolbar"
      aria-label=${`${n} conversations selected`}
    >
      <span class="multi-select-summary">
        <button
          class="icon-btn"
          type="button"
          ${tip("Clear selection (Esc)")}
          aria-label="Clear selection"
          @click=${() => clearSessionSelection()}
        >
          ${icon(X, 14)}
        </button>
        <span class="multi-select-count">${n} selected</span>
      </span>
      <span class="multi-select-actions">
        <button
          class="icon-btn"
          type="button"
          ${tip(allPinned ? "Unpin selected" : "Pin selected")}
          aria-label=${allPinned ? "Unpin selected conversations" : "Pin selected conversations"}
          @click=${() => void bulkPatch({ pinned: !allPinned })}
        >
          ${allPinned ? icon(PinOff, 14) : icon(Pin, 14)}
        </button>
        <span class="multi-select-color">
          <button
            class="icon-btn"
            type="button"
            ${tip("Color selected")}
            aria-label="Color selected conversations"
            aria-haspopup="true"
            aria-expanded=${selectColorOpen ? "true" : "false"}
            @click=${(e: Event) => {
              e.stopPropagation();
              selectColorOpen = !selectColorOpen;
              renderSidebarTop();
            }}
          >
            ${icon(Palette, 14)}
          </button>
        </span>
        <button
          class="icon-btn"
          type="button"
          ${tip(allArchived ? "Unarchive selected" : "Archive selected")}
          aria-label=${allArchived ? "Unarchive selected conversations" : "Archive selected conversations"}
          @click=${() => void bulkPatch({ archived: !allArchived })}
        >
          ${allArchived ? icon(ArchiveRestore, 14) : icon(Archive, 14)}
        </button>
      </span>
      ${selectColorOpen ? colorPopover() : nothing}
    </div>
  `;
}

export function closeSessionSelectionColor(): boolean {
  if (!selectColorOpen) return false;
  selectColorOpen = false;
  renderSidebarTop();
  return true;
}

function colorPopover(): TemplateResult {
  return html`
    <div
      class="session-menu-popover multi-select-color-popover"
      role="menu"
      @click=${(e: Event) => e.stopPropagation()}
    >
      <div class="session-menu-colors" role="group" aria-label="Color selected conversations">
        ${SESSION_COLORS.map(
          (c) => html`
            <button
              class="color-swatch"
              type="button"
              style=${`--swatch:${c}`}
              ${tip(`Color selected ${c}`)}
              aria-label=${`Color selected conversations ${c}`}
              @click=${() => void bulkPatch({ color: c })}
            ></button>
          `,
        )}
        <button
          class="color-swatch clear"
          type="button"
          ${tip("Clear color")}
          aria-label="Clear color on selected conversations"
          @click=${() => void bulkPatch({ color: null })}
        >
          ${icon(Ban, 10)}
        </button>
      </div>
    </div>
  `;
}

async function bulkPatch(patch: SessionPatch): Promise<void> {
  const generation = sessionPatchGeneration;
  const ids = [...selection.ids];
  selectColorOpen = false;
  if (patch.archived !== undefined) selection = emptySelection();
  if (patch.archived) for (const id of ids) closeSessionSurfaces(id);
  sessionsState.list = sessionsState.list.map((s) => (ids.includes(s.id) ? { ...s, ...patch } : s));
  redrawSelection();
  const patches = ids.map((id) => queueSessionPatch(id, patch));
  const results = await Promise.allSettled(patches);
  if (sessionPatchGeneration === generation && results.some((r) => r.status === "rejected"))
    await refreshSessions({ silent: true, patchEpoch: sessionPatchEpoch });
  redrawSelection();
}

function setArchived(s: CoreSession, archived: boolean): void {
  sessionsState.openMenuId = null;
  if (archived && s.id) closeSessionSurfaces(s.id);
  void persistSessionPatch(s.id, { archived });
}

function setUnread(s: CoreSession, unread: boolean): void {
  sessionsState.openMenuId = null;
  keptUnreadId = unread && openConversationIds().includes(s.id) ? s.id : null;
  void persistSessionPatch(s.id, { unread });
}

function showsUnread(s: CoreSession): boolean {
  return Boolean(s.id && s.unread && (keptUnreadId === s.id || !openConversationIds().includes(s.id)));
}

function unreadDot(s: CoreSession): TemplateResult | typeof nothing {
  return showsUnread(s) ? html`<span class="unread-dot" role="img" aria-label="Unread"></span>` : nothing;
}

function markOpenSessionsRead(): void {
  const open = new Set(openConversationIds());
  for (const s of sessionsState.list) {
    if (s.unread && open.has(s.id) && s.id !== keptUnreadId) void persistSessionPatch(s.id, { unread: false });
  }
}

function setPinned(s: CoreSession, pinned: boolean): void {
  sessionsState.openMenuId = null;
  void persistSessionPatch(s.id, { pinned });
}

function previewColor(s: CoreSession, color: string): void {
  sessionsState.list = sessionsState.list.map((x) => (x.id === s.id ? { ...x, color } : x));
  renderList();
}

function setColor(s: CoreSession, color: string | null): void {
  void persistSessionPatch(s.id, { color });
}

function applyResolvedSession(updated: CoreSession): void {
  sessionsState.list = sessionsState.list.map((s) =>
    s.id === updated.id
      ? {
          ...s,
          ...updated,
          title: updated.title ?? null,
          archived: Boolean(updated.archived),
          pinned: Boolean(updated.pinned),
          color: updated.color ?? null,
          unread: Boolean(updated.unread),
        }
      : s,
  );
}

async function refreshSessionTitle(s: CoreSession): Promise<void> {
  sessionsState.openMenuId = null;
  if (refreshingTitleIds.has(s.id)) {
    renderList();
    return;
  }
  refreshingTitleIds.add(s.id);
  renderList();
  try {
    const refreshed = await regenerateTitle(s.id);
    if (refreshed.title && !(s.title && s.title.trim())) {
      sessionsState.list = sessionsState.list.map((row) =>
        row.id === s.id ? { ...row, title: refreshed.title } : row,
      );
    }
    renderList();
  } catch (e) {
    swallow("web-ui: regenerate session title", e);
  } finally {
    await refreshSessions({ silent: true });
    refreshingTitleIds.delete(s.id);
    renderList();
  }
}

async function persistSessionPatch(id: string, patch: SessionPatch): Promise<void> {
  const generation = sessionPatchGeneration;
  sessionsState.list = sessionsState.list.map((s) => (s.id === id ? { ...s, ...patch } : s));
  renderList();
  const request = queueSessionPatch(id, patch);
  try {
    await request;
    renderList();
  } catch (e) {
    swallow("web-ui: save session change", e);
    if (sessionPatchGeneration === generation) await refreshSessions({ silent: true, patchEpoch: sessionPatchEpoch });
  }
}

function queueSessionPatch(id: string, patch: SessionPatch): Promise<CoreSession> {
  return queueSessionWrite(id, async () => (await updateSession(id, patch)).session, applyResolvedSession);
}

export function queueSessionWrite<T>(id: string, write: () => Promise<T>, settled: (result: T) => void): Promise<T> {
  sessionPatchEpoch++;
  const version = (sessionPatchVersions.get(id) ?? 0) + 1;
  const generation = sessionPatchGeneration;
  sessionPatchVersions.set(id, version);
  const prior = sessionPatchTails.get(id) ?? Promise.resolve();
  const request = prior
    .catch(() => undefined)
    .then(async () => {
      const result = await write();
      if (sessionPatchGeneration === generation && sessionPatchVersions.get(id) === version) settled(result);
      return result;
    });
  sessionPatchTails.set(
    id,
    request.then(
      () => undefined,
      () => undefined,
    ),
  );
  void request.then(
    () => {
      if (sessionPatchGeneration === generation) sessionPatchEpoch++;
    },
    () => {
      if (sessionPatchGeneration === generation) sessionPatchEpoch++;
    },
  );
  return request;
}

let listSettled: (() => void) | null = null;
const listReady = new Promise<void>((resolve) => (listSettled = resolve));

export function sessionsReady(): Promise<void> {
  return sessionsState.loaded ? Promise.resolve() : listReady;
}

export function openConversationIds(): string[] {
  const opening = sessionsState.openingKey ? [sessionsState.openingKey] : [];
  return [...opening, ...allConversations().flatMap((conv) => (conv.state.sessionId ? [conv.state.sessionId] : []))];
}

type SessionsRefreshOptions = {
  showLoading?: boolean;
  silent?: boolean;
  refreshContexts?: boolean;
  patchEpoch?: number;
};
let latestSessionsRefresh: Promise<boolean> | null = null;
let queuedSessionsRefresh: SessionsRefreshOptions | null = null;
let sessionsRefreshRunning = false;
let listRequestedAt = 0;
let listDiscards = 0;
let listCurrent = false;
const LIST_STALL_MS = 10_000;

export function refreshSessionsOnOpen(): void {
  if (listCurrent) return;
  const joinable =
    sessionsRefreshRunning && Date.now() - listRequestedAt < LIST_STALL_MS ? latestSessionsRefresh : null;
  if (!joinable) {
    void refreshSessions({ silent: true });
    return;
  }
  const discards = listDiscards;
  void joinable.then(
    (applied) => {
      if (applied || listDiscards === discards || latestSessionsRefresh !== joinable) return;
      void refreshSessions({ silent: true });
    },
    () => void 0,
  );
}

export function refreshSessions(opts: SessionsRefreshOptions = {}): Promise<boolean> {
  if (sessionsRefreshRunning && Date.now() - listRequestedAt < LIST_STALL_MS && latestSessionsRefresh) {
    queuedSessionsRefresh = {
      ...opts,
      showLoading: queuedSessionsRefresh?.showLoading || opts.showLoading,
      refreshContexts: queuedSessionsRefresh?.refreshContexts || opts.refreshContexts,
      silent: queuedSessionsRefresh ? queuedSessionsRefresh.silent && opts.silent : opts.silent,
    };
    sessionRefreshSeq++;
    return latestSessionsRefresh;
  }
  sessionsRefreshRunning = true;
  const isLatest = (): boolean => latestSessionsRefresh === run;
  const run: Promise<boolean> = (async () => {
    try {
      let next: SessionsRefreshOptions | null = opts;
      let applied: boolean;
      do {
        queuedSessionsRefresh = null;
        applied = await runSessionsRefresh(next, () => (isLatest() ? null : latestSessionsRefresh));
        next = isLatest() ? queuedSessionsRefresh : null;
      } while (next);
      return applied;
    } finally {
      if (isLatest()) sessionsRefreshRunning = false;
    }
  })();
  latestSessionsRefresh = run;
  return run;
}

async function runSessionsRefresh(
  opts: SessionsRefreshOptions,
  newerRun: () => Promise<boolean> | null,
): Promise<boolean> {
  loadRecentContexts(opts.refreshContexts === true);
  const seq = ++sessionRefreshSeq;
  const patchEpoch = opts.patchEpoch ?? sessionPatchEpoch;
  if (opts.showLoading) {
    sessionsLoading = true;
    sessionsNotice = "";
    renderList();
  }
  listRequestedAt = Date.now();
  try {
    const surface = sessionsState.webOnly ? "web" : undefined;
    const nested = [...new Set(openConversationIds())].filter((id) =>
      sessionsState.list.some((row) => row.id === id && row.parentSessionId),
    );
    const [page, nestedRows] = await Promise.all([
      fetchSessionPage({ limit: SESSION_BATCH_SIZE, ...(surface ? { surface } : {}) }),
      Promise.all(nested.map((id) => fetchSessionRow({ id }).catch(swallowAs("web-ui: refresh subagent", null)))),
    ]);
    if (seq !== sessionRefreshSeq) return sessionsState.loaded || ((await newerRun()) ?? false);
    if (patchEpoch !== sessionPatchEpoch) {
      listDiscards++;
      return false;
    }
    const last = page.sessions[page.sessions.length - 1];
    const list = mergeFirstPage(
      sessionsState.list,
      page,
      {
        archived: false,
        ...(surface ? { surface } : {}),
        floor: page.nextCursor && last ? activityOf(last) : null,
      },
      openConversationIds(),
    );
    sessionsState.list = upsertSessions(
      list,
      nestedRows.filter((row) => row !== null),
    );
    sessionsState.hasArchived = Boolean(page.hasArchived);
    if (!activePaged) activeCursor = page.nextCursor;
    sessionsState.loaded = true;
    listCurrent = true;
    sessionsNotice = "";
    return true;
  } catch (e) {
    if (seq !== sessionRefreshSeq) return sessionsState.loaded || ((await newerRun()) ?? false);
    listCurrent = false;
    if (!opts.silent) sessionsNotice = errMessage(e, "Failed to load conversations.");
    return false;
  } finally {
    if (seq === sessionRefreshSeq) {
      listSettled?.();
      listSettled = null;
      sessionsLoading = false;
      renderList();
      for (const conversation of allConversations()) conversation.redraw();
    }
  }
}

const LIST_REFRESH_MS = 2_000;
let listRefreshAt = 0;
let listRefreshTimer: ReturnType<typeof setTimeout> | null = null;
const unseenThreadRows = new Map<string, Promise<CoreSession | null>>();

export function scheduleSessionsRefresh(): void {
  if (listRefreshTimer) return;
  const run = (): void => {
    listRefreshTimer = null;
    listRefreshAt = Date.now();
    void refreshSessions({ silent: true });
  };
  const wait = listRefreshAt + LIST_REFRESH_MS - Date.now();
  if (wait <= 0) run();
  else listRefreshTimer = setTimeout(run, wait);
}

export function refreshSessionsFor(threadRef: string): void {
  if (sessionsState.list.some((row) => row.threadRef === threadRef)) return scheduleSessionsRefresh();
  void unseenThreadRow(threadRef).then((row) => {
    if (row && mayList(row)) scheduleSessionsRefresh();
  });
}

function mayList(row: CoreSession): boolean {
  if (row.parentSessionId || (row.surface && UNLISTED_SESSION_SURFACES.has(row.surface))) return false;
  return !sessionsState.webOnly || row.surface === "web";
}

function unseenThreadRow(threadRef: string): Promise<CoreSession | null> {
  const cached = unseenThreadRows.get(threadRef);
  if (cached) return cached;
  const lookup: Promise<CoreSession | null> = fetchSessionRow({ threadRef }).then(
    (found) => {
      if (!found) forgetUnseenThread(threadRef, lookup);
      return found;
    },
    (e: unknown) => {
      forgetUnseenThread(threadRef, lookup);
      swallow("web-ui: look up unseen session", e);
      return null;
    },
  );
  unseenThreadRows.set(threadRef, lookup);
  return lookup;
}

const TREE_REFRESH_MS = 2_000;
const UNSEEN_THREAD_RETRY_MS = 30_000;
type TreeRefresh = {
  at: number;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  again: boolean;
  fetches: number;
  applied: number;
};
const treeRefreshes = new Map<string, TreeRefresh>();

export function refreshTreesFor(threadRef: string): void {
  const row = sessionsState.list.find((s) => s.threadRef === threadRef);
  if (row) return refreshTreesFrom(row.id);
  if (!openConversationIds().length) return;
  void unseenThreadRow(threadRef).then((found) => found?.parentSessionId && refreshTreesFrom(found.parentSessionId));
}

function forgetUnseenThread(threadRef: string, lookup: Promise<CoreSession | null>): void {
  setTimeout(() => {
    if (unseenThreadRows.get(threadRef) === lookup) unseenThreadRows.delete(threadRef);
  }, UNSEEN_THREAD_RETRY_MS);
}

export function refreshOpenTrees(): void {
  for (const id of new Set(openConversationIds())) refreshTree(id);
}

function refreshTreesFrom(id: string): void {
  const open = new Set(openConversationIds());
  const seen = new Set<string>();
  for (
    let at: string | undefined = id;
    at && !seen.has(at);
    at = sessionsState.list.find((s) => s.id === at)?.parentSessionId
  ) {
    seen.add(at);
    if (open.has(at)) refreshTree(at);
  }
}

function treeRefresh(rootId: string): TreeRefresh {
  let t = treeRefreshes.get(rootId);
  if (!t) treeRefreshes.set(rootId, (t = { at: 0, timer: null, running: false, again: false, fetches: 0, applied: 0 }));
  return t;
}

export function refreshTree(rootId: string): void {
  const t = treeRefresh(rootId);
  if (t.running) t.again = true;
  else if (!t.timer)
    t.timer = setTimeout(() => void runTreeRefresh(rootId, t), Math.max(0, t.at + TREE_REFRESH_MS - Date.now()));
}

async function runTreeRefresh(rootId: string, t: TreeRefresh): Promise<void> {
  t.timer = null;
  if (!openConversationIds().includes(rootId)) return;
  t.running = true;
  t.at = Date.now();
  const epoch = sessionPatchEpoch;
  const request = ++t.fetches;
  try {
    const children = await fetchSessionChildren(rootId).catch(swallowAs("web-ui: load subagents", null));
    if (epoch !== sessionPatchEpoch) t.again = true;
    if (!children || request < t.applied || epoch !== sessionPatchEpoch || !openConversationIds().includes(rootId))
      return;
    t.applied = request;
    sessionsState.list = mergeChildren(sessionsState.list, rootId, children);
    renderList();
    for (const conversation of allConversations()) conversation.redraw();
  } finally {
    t.running = false;
    if (t.again) {
      t.again = false;
      refreshTree(rootId);
    }
  }
}

export async function loadScopeSessions(scopeId: string): Promise<void> {
  const page = await fetchSessionPage({ limit: SESSION_BATCH_SIZE, scope: scopeId });
  sessionsState.list = upsertSessions(sessionsState.list, page.sessions);
}

async function loadSessionNeighbors(s: CoreSession): Promise<void> {
  const parentId = s.parentSessionId;
  const needsParent = Boolean(parentId) && !sessionsState.list.some((row) => row.id === parentId);
  const tree = treeRefresh(s.id);
  const request = ++tree.fetches;
  const [children, parent] = await Promise.all([
    fetchSessionChildren(s.id).catch(swallowAs("web-ui: load subagents", null)),
    needsParent && parentId
      ? fetchSessionRow({ id: parentId }).catch(swallowAs("web-ui: load parent chat", null))
      : Promise.resolve(null),
  ]);
  let list = sessionsState.list.some((row) => row.id === s.id)
    ? sessionsState.list
    : upsertSessions(sessionsState.list, [s]);
  if (children && request > tree.applied) {
    tree.applied = request;
    list = mergeChildren(list, s.id, children);
  }
  if (parent) list = upsertSessions(list, [parent]);
  if (list === sessionsState.list) return;
  sessionsState.list = list;
  renderList();
  for (const conversation of allConversations()) conversation.redraw();
}

export async function openSession(
  s: CoreSession,
  transcriptPrefetch?: Promise<TranscriptPage | null>,
  approvalsPrefetch?: Promise<{ approvals: PendingApproval[] } | null>,
  historyMode: "push" | "replace" = "push",
): Promise<void> {
  if (pendingForkThreads.has(s.threadRef)) return;
  if (keptUnreadId !== s.id) keptUnreadId = null;
  const navigation = historyMode === "push" ? beginNavigation() : null;
  try {
    await showSession(s, transcriptPrefetch, approvalsPrefetch);
  } finally {
    if (navigation && endNavigation(navigation)) syncUrlFromState(undefined, "push");
  }
}

async function showSession(
  s: CoreSession,
  transcriptPrefetch?: Promise<TranscriptPage | null>,
  approvalsPrefetch?: Promise<{ approvals: PendingApproval[] } | null>,
): Promise<void> {
  if (appState.currentView !== "chats") {
    appState.currentView = "chats";
    appState.viewRenderSeq++;
    renderSidebarTop();
    renderList();
    if (splitState.active) drawCanvas();
    syncUrlFromState(s.id || null);
  }
  mountRestoredCanvas();
  const pane = splitInterceptsOpen(s);
  closeSidebarOnNarrowView();
  if (projectName(s.scopeId) && sessionsState.collapsedProjectScopes.delete(s.scopeId)) renderList();
  await openSessionInto(pane ?? mainConversation(), s, transcriptPrefetch, approvalsPrefetch, true);
}

export function openMeetingSession(id: string): void {
  void refreshSessions({ silent: true });
  void (async () => {
    const session = sessionsState.list.find((s) => s.id === id) ?? (await fetchSessionRow({ id }));
    if (session) await openSession(session);
  })().catch((error: unknown) => reportHandledError("web:meeting_open", error));
}

export async function openSessionInto(
  conv: Conversation,
  s: CoreSession,
  transcriptPrefetch?: Promise<TranscriptPage | null>,
  approvalsPrefetch?: Promise<{ approvals: PendingApproval[] } | null>,
  tracked = conv === mainConversation(),
): Promise<boolean> {
  if (pendingForkThreads.has(s.threadRef)) return false;
  if (keptUnreadId !== s.id) keptUnreadId = null;
  if (!s.id) {
    if (conv.state.threadRef !== s.threadRef) {
      conv.mountContinuable(s.threadRef, null, s.scopeId || null, [], s.channelName ?? null);
      renderList();
    }
    return true;
  }
  if (s.id === conv.state.sessionId && !transcriptPrefetch) {
    conv.catchUp();
    return true;
  }
  const meeting = s.meetingId && (await meetingsReady()) ? meetingOf(s) : null;
  if (meeting) {
    if (tracked) sessionsState.openingKey = null;
    conv.mountMeeting(s, (host, inPane) =>
      mountMeetingNote(host, sessionTitle(s), s.id, meeting, inPane, () => {
        void refreshSessions({ silent: true });
        showMeetingsPage();
      }),
    );
    renderList();
    return true;
  }
  const started = Date.now();

  refreshSessionsOnOpen();
  void loadSessionNeighbors(s);

  const cached = transcriptPrefetch ? undefined : cachedTranscript(s.id);
  if (cached) {
    if (!isLiveConversation(conv)) return false;
    if (tracked) sessionsState.openingKey = null;
    conv.mountLoadingPane();
    const approvals = s.canContinue === true ? fetchSessionApprovals(s.id) : null;
    mountTranscript(conv, s, cached, approvals);
    renderList();
    reportSwitchPainted(started, {
      fetchedMs: started,
      loaded: true,
      prefetched: false,
      cached: true,
      tracked,
      items: cached.items?.length ?? 0,
    });
    void reconcileCachedTranscript(conv, s, cached, approvals, conv.transcriptAnchor()).catch((error: unknown) =>
      reportHandledError("web:transcript_reconcile", error),
    );
    return true;
  }

  const opening = s.id;
  if (tracked) {
    sessionsState.openingKey = opening;
    renderList();
  }
  if (!isLiveConversation(conv)) return false;
  const isCurrent = conv.mountLoadingPane();

  const fetchPage = (): Promise<TranscriptPage | null> =>
    fetchTranscript(s.id, { tailTurns: TAIL_TURNS }).catch(swallowAs("web-ui: load session transcript", null));
  const continuable = s.canContinue === true;
  const approvals = continuable ? (approvalsPrefetch ?? fetchSessionApprovals(s.id)) : null;
  let prefetched = false;
  const transcriptRes = await (transcriptPrefetch
    ? transcriptPrefetch.then((r) => {
        prefetched = r !== null;
        return r ?? fetchPage();
      })
    : fetchPage());
  if (!isLiveConversation(conv) || !isCurrent()) return false;
  const fetched = Date.now();
  const reportPainted = () =>
    reportSwitchPainted(started, {
      fetchedMs: fetched,
      loaded: transcriptRes !== null,
      prefetched,
      cached: false,
      tracked,
      items: transcriptRes?.items.length ?? 0,
    });

  if (tracked) {
    if (sessionsState.openingKey !== opening) return false;
    sessionsState.openingKey = null;
  }
  if (!transcriptPrefetch && conv.state.sessionId === s.id) {
    renderList();
    return true;
  }

  if (!transcriptRes) {
    dropTranscript(s.id);
    conv.mountLoadError(() => void openSessionInto(conv, s, undefined, undefined, tracked));
    renderList();
    reportPainted();
    return false;
  }

  storeTranscript(s.id, transcriptRes);
  mountTranscript(conv, s, transcriptRes, approvals);
  renderList();
  reportPainted();
  return true;
}

function reportSwitchPainted(
  started: number,
  result: {
    fetchedMs: number;
    loaded: boolean;
    prefetched: boolean;
    cached: boolean;
    tracked: boolean;
    items: number;
  },
): void {
  if (document.visibilityState !== "visible") return;
  requestAnimationFrame(() => setTimeout(() => reportSessionSwitch(started, { ...result, endMs: Date.now() })));
}

function mountTranscript(
  conv: Conversation,
  s: CoreSession,
  page: TranscriptPage,
  approvals: Promise<{ approvals: PendingApproval[] } | null> | null,
): void {
  if (s.canContinue === true) {
    const split = inheritedTranscript(s, page.items);
    conv.mountContinuable(
      s.threadRef,
      s.id,
      s.scopeId,
      itemsToMessages(split.current, transcriptModel()),
      s.channelName ?? null,
      s,
      itemsToMessages(split.inherited, transcriptModel()),
    );
    const rawEarlier = page.earlierItems ?? 0;
    conv.setTranscriptWindow(pageAnchor(page), currentEarlierCount(s, rawEarlier), rawEarlier > 0);
    if (approvals) conv.attachApprovalsWhenLoaded(s.id, approvals);
    conv.setPins(page.pins ?? []);
  } else {
    conv.mountReadOnlyPage(s, page);
  }
  conv.setGoal(page.goal ?? null);
  conv.setTurnRuntime(page.runtime ?? null);
}

async function reconcileCachedTranscript(
  conv: Conversation,
  s: CoreSession,
  cached: TranscriptPage,
  approvals: Promise<{ approvals: PendingApproval[] } | null> | null,
  mountedAnchor: number | null,
): Promise<void> {
  let page: TranscriptPage;
  try {
    page = await fetchTranscript(s.id, { tailTurns: TAIL_TURNS });
  } catch (error) {
    dropTranscript(s.id);
    throw error;
  }
  if (!transcriptChanged(cached, page)) return;
  storeTranscript(s.id, page);
  if (isLiveConversation(conv) && conv.state.sessionId === s.id)
    await conv.applyTranscript(s, page, approvals, mountedAnchor);
}
