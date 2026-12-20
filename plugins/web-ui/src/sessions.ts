import { BOT_OVERVIEW } from "../../chassis/src/main-chat";
import { openSessionShare } from "./session-share";
import { personalScopeOf, scopePersonLabel } from "./scope-labels";
import { api } from "./core-fetch";
import { onCustomEmojiLoaded } from "./project-icon";
import { html, nothing, render, type TemplateResult } from "lit";
import { meetingOf, meetingsPageParts, meetingsReady, mountMeetingNote } from "./meeting-note";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import {
  Archive,
  Ban,
  Binoculars,
  Bot,
  Boxes,
  Target,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Clock3,
  Cog,
  CornerLeftUp,
  EllipsisVertical,
  Hash,
  Link,
  Lock,
  MessageCircleQuestion,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SquareTerminal,
  UserRound,
  Users,
  X,
  Zap,
  type IconNode,
} from "lucide";
import {
  fetchSessionApprovals,
  fetchSessionChildren,
  fetchChannelPosts,
  fetchSessionPage,
  fetchSessionRow,
  fetchTranscript,
  clearMainChat,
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
  type CoreSession,
  type SessionPageQuery,
  userSendMessage,
} from "./core-bridge";
import { deepLinkPath, isPlainLeftClick, sessionLink, UI_BASE } from "./deep-link";
import {
  cachedTranscript,
  clearTranscriptCache,
  dropTranscript,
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
  isLinkedRootConversation,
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
import { brandName, copyText, menuSelect, relTime, sheenLabel, workingWave } from "./ui";
import { renameField } from "./rename-field";
import { chatSurfaceMark } from "./surface-mark";
import { icon } from "./icons";
import { listPageTpl } from "./list-page";
import { contextsState, ensureContexts, openContextDetail, personalScopeId, contextScope, scopeChip } from "./contexts";
import { groupDmLabel, groupDmText } from "./group-dm-label";
import { groupAvatarStackTpl } from "./group-avatars";
import { transcriptModel } from "./model-options";
import {
  appState,
  closeSidebarOnNarrowView,
  renderSidebarTop,
  switchView,
  syncDocumentTitle,
  syncUrlFromState,
} from "./shell";
import { botRailLayout } from "./shell-state";
import { descendantsOf } from "./subagent-activity";
import { newChatDraftKey, saveDraft } from "./drafts";
import { beginNavigation, endNavigation } from "./url-history";
import { allConversations, isLiveConversation, mainConversation } from "./conversations";
import type { Conversation } from "./conv-types";
import {
  startNewChatInCanvas,
  mountRestoredCanvas,
  openBackgroundInCanvas,
  beginSessionDrag,
  endPaneDrag,
  canvasToast,
  notifyPanesChanged,
  drawCanvas,
  closeSessionSurfaces,
  sessionInCanvas,
  splitInterceptsOpen,
  splitState,
} from "./split";
import { liveTurnOf } from "./working-dot";
import { fireAndForgetMark } from "./fire-and-forget";
import { reportSessionSwitch } from "./browser-errors.ts";
import { emptySelection, pruneSelection, selectionClick, type SessionSelection } from "./session-select";
import { beginBotDrag, botDropHandlers, endBotDrag, SESSION_DRAG_TYPE } from "./bot-drop";
import { drawBotSidebar } from "./bot-sidebar";
import { asksViewer, closeBotDetails, resetBotRail, returnToMainChat } from "./bot-details";
import { syncActivity } from "./activity";
import { glide, liveTimer, syncLiveTimers, whenLabel } from "./chat-row";
import { SESSION_COLORS, sessionMenuTpl } from "./session-menu";
import { hidePeekOfGoneRow, leavePeek, peekOnHover, takePeekedPage, type PeekSubject } from "./chat-peek";
import "./sidebar-list.css";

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

let selectColorOpen = false;

function redrawSelection(): void {
  renderList();
  renderSidebarTop();
}

function sidebarElements<T extends HTMLElement>(selector: string): T[] {
  const roots = botRailLayout() ? [appState.botRailEl, appState.botDetailsEl] : [appState.listEl];
  return roots.flatMap((root) => (root && !root.hidden ? [...root.querySelectorAll<T>(selector)] : []));
}

function visibleRowOrder(): string[] {
  return sidebarElements("[data-session-id]")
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
interface ListPager {
  rows: CoreSession[];
  cursor: string | null;
  loading: boolean;
  seq: number;
  query: () => Omit<SessionPageQuery, "limit" | "before">;
  draw: () => void;
  notice: (message: string) => void;
  failure: string;
}

const chatsPager: ListPager = {
  rows: [],
  cursor: null,
  loading: false,
  seq: 0,
  query: () => ({
    status: chatsPageStatus,
    scope: chatsPageScope,
    q: chatsPageQuery,
    ...(chatsPageSurface === "all" ? {} : { surface: chatsPageSurface }),
  }),
  draw: () => drawChatsPage(),
  notice: (message) => (sessionsNotice = message),
  failure: "Failed to load conversations.",
};
let chatsPageQueryTimer: ReturnType<typeof setTimeout> | null = null;

let chatsPageScope: string | null = null;
let chatsPageQuery = "";
let chatsPageStatus: ChatBrowseStatus = "active";
let chatsPageSurface = "all";
let chatsPageHost: HTMLElement | null = null;
let meetingsPageError = "";
const meetingsPager: ListPager = {
  rows: [],
  cursor: null,
  loading: false,
  seq: 0,
  query: () => ({ status: "active", meeting: true }),
  draw: () => drawMeetingsPage(),
  notice: (message) => (meetingsPageError = message),
  failure: "Failed to load meetings.",
};

function resetPager(pager: ListPager): void {
  Object.assign(pager, { rows: [], cursor: null, loading: false, seq: pager.seq + 1 });
}

async function loadPage(pager: ListPager, append: boolean): Promise<void> {
  if (append && (!pager.cursor || pager.loading)) return;
  const seq = ++pager.seq;
  pager.loading = true;
  if (!append) pager.cursor = null;
  pager.draw();
  try {
    const page = await fetchSessionPage({
      limit: SESSION_BATCH_SIZE,
      before: append ? pager.cursor : null,
      ...pager.query(),
    });
    if (seq !== pager.seq) return;
    const pageRows = [...(page.pinned ?? []), ...page.sessions];
    pager.rows = append ? [...pager.rows, ...page.sessions] : pageRows;
    pager.cursor = page.nextCursor;
    sessionsState.list = upsertSessions(sessionsState.list, pageRows);
    pager.notice("");
  } catch (e) {
    if (seq !== pager.seq) return;
    reportHandledError("web:sessions_page", e);
    pager.notice(errMessage(e, pager.failure));
  } finally {
    if (seq === pager.seq) {
      pager.loading = false;
      pager.draw();
    }
  }
}

function showMoreFooter(pager: ListPager, label: string): TemplateResult {
  return html`<div class="list-footer">
    <button
      class="btn"
      type="button"
      ?disabled=${pager.loading}
      aria-busy=${pager.loading ? "true" : "false"}
      @click=${() => void loadPage(pager, true)}
    >
      ${sheenLabel(label, pager.loading)}
    </button>
  </div>`;
}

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
  resetPager(chatsPager);
  if (chatsPageQueryTimer) clearTimeout(chatsPageQueryTimer);
  chatsPageQueryTimer = null;
  chatsPageScope = null;
  chatsPageQuery = "";
  chatsPageStatus = "active";
  chatsPageSurface = "all";
  chatsPageHost = null;
  resetPager(meetingsPager);
  meetingsPageError = "";
  meetingsPageHost = null;
  recentContextsRequest = null;
  resetBotPages();
  replyPreviews.clear();
  resetBotRail();
}

function projectSeedsForRecents() {
  return sidebarProjectSeeds(contextsState.list, sessionsState.groupByActivity, personaSeeds());
}

function recentItemActivity(item: RecentItem): number {
  if (item.kind === "session") return activityOf(item.session);
  if (item.sessions[0]) return activityOf(item.sessions[0]);
  const context = contextsState.list.find((candidate) => candidate.scopeId === item.scopeId);
  return context?.lastActivityAt ?? 0;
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

function projectMenuKey(scopeId: string): string {
  return `project:${scopeId}`;
}

export type TitledSession = Pick<CoreSession, "id" | "title" | "type" | "surface" | "channelName">;

export function defaultSessionTitle(s: TitledSession): string {
  const automation = automationRunLabel(s);
  if (automation) return automation;
  const surface = surfaceOf(s);
  if (surface === "web") return "Web chat";
  if (s.type === "channel") return channelLabel(s) ?? "Channel";
  if (s.type === "group") return groupDmText(s.channelName) ?? s.channelName?.trim() ?? "Group DM";
  return surface === "chat" ? "Direct message" : "Untitled chat";
}

function channelLabel(s: TitledSession): string | null {
  return s.channelName && s.channelName.trim() ? `#${s.channelName.replace(/^#/, "")}` : null;
}

export function groupDmTitle(s: CoreSession): TemplateResult | string {
  if (s.title && s.title.trim()) return s.title;
  if (s.type !== "group") return defaultSessionTitle(s);
  const label = groupDmLabel(s.channelName);
  if (!label) return defaultSessionTitle(s);
  return html`<span class="group-dm-title" ${tip(label.text)}>
    <span class="group-dm-count">${label.count}</span>
    <span class="group-dm-names">${label.text}</span>
  </span>`;
}

export function sessionTitle(s: TitledSession): string {
  return s.title && s.title.trim() ? s.title : defaultSessionTitle(s);
}

function visibleSessions(): CoreSession[] {
  const sorted = sidebarSessions(sessionsState.list).sort((a, b) => activityOf(b) - activityOf(a));
  return sessionsState.webOnly ? sorted.filter((s) => surfaceOf(s) === "web") : sorted;
}

let shown: { list: CoreSession[]; webOnly: boolean; rows: CoreSession[] } | null = null;

export function shownSessions(): CoreSession[] {
  if (shown?.list === sessionsState.list && shown.webOnly === sessionsState.webOnly) return shown.rows;
  const rows = visibleSessions()
    .filter((root) => !root.archived)
    .flatMap((root) => [
      root,
      ...descendantsOf(sessionsState.list, root.id)
        .map(({ session }) => session)
        .filter((session) => !session.archived),
    ]);
  shown = { list: sessionsState.list, webOnly: sessionsState.webOnly, rows };
  return rows;
}

export function renderList(): void {
  markOpenSessionsRead();
  syncDocumentTitle();
  if (chatsPageShowing()) drawChatsPage();
  const listEl = appState.listEl;
  if (!listEl) return;
  const visible = visibleSessions();
  const open = visible.filter((s) => !s.archived && !meetingOf(s));
  if (meetingsPageShowing()) drawMeetingsPage();
  syncActivity();
  if (botRailLayout() && appState.botRailEl) {
    if (drawnOrder) render(nothing, listEl);
    drawnOrder = "";
    drawBotSidebar(appState.botRailEl, open, sessionsNotice);
  } else {
    closeBotDetails();
    const now = needsYou(open, liveThreads());
    const { pinned, rest } = splitPinned(open.filter((s) => !now.includes(s)));
    const archived = visible.filter((s) => s.archived);
    const shownThreads = new Set(visible.map((session) => session.threadRef));
    const activeItems = recentItemsFor(rest);
    const archivedItems: RecentItem[] = archived.map((session) => ({
      kind: "session",
      session,
    }));
    const order = listOrder([now, pinned, showArchived ? archived : []], activeItems);
    const draw = (): void => drawList({ now, pinned, activeItems, archived, archivedItems, shownThreads, visible });
    if (order === drawnOrder || !drawnOrder) draw();
    else glide(listEl, draw);
    drawnOrder = order;
  }
  hidePeekOfGoneRow();
  syncLiveTimers();
  const beforePrune = selection.ids.size;
  selection = pruneSelection(selection, new Set(visibleRowOrder()));
  if (selection.ids.size !== beforePrune) renderSidebarTop();
  if (sessionsState.openMenuId) {
    requestAnimationFrame(() => placeSessionMenu(sidebarElements<HTMLElement>(".session-menu-popover")[0]));
  }
  notifyPanesChanged();
}

let drawnOrder = "";

export function needsYou(open: readonly CoreSession[], live: ReadonlySet<string>): CoreSession[] {
  return open.filter((s) => rowIndicators(s, live).awaiting || (showsUnread(s) && !!s.mentions));
}

function listOrder(sections: readonly (readonly CoreSession[])[], items: readonly RecentItem[]): string {
  const rows = sections.map((rows) => rows.map((s) => s.threadRef).join(","));
  const stream = items.map((item) => {
    if (item.kind === "session") return item.session.threadRef;
    const open = !sessionsState.collapsedProjectScopes.has(item.scopeId);
    const all = sessionsState.expandedProjectScopes.has(item.scopeId);
    return `${item.scopeId}:${open ? item.sessions.map((s) => s.threadRef).join(",") : ""}:${all}`;
  });
  return [...rows, ...stream].join("|");
}

function listLabel(label: string, glyph: TemplateResult): TemplateResult {
  return html`<div class="list-label" data-glide=${`label:${label}`}>
    <span class="list-label-glyph">${glyph}</span><span>${label}</span>
  </div>`;
}

function listSection(
  label: string,
  glyph: TemplateResult,
  rows: readonly CoreSession[],
): TemplateResult | typeof nothing {
  if (!rows.length) return nothing;
  return html`${listLabel(label, glyph)}
  ${repeat(
    rows,
    (session) => session.threadRef,
    (session) => sessionRow(session),
  )}`;
}

function drawList(list: {
  now: readonly CoreSession[];
  pinned: readonly CoreSession[];
  activeItems: RecentItem[];
  archived: readonly CoreSession[];
  archivedItems: RecentItem[];
  shownThreads: ReadonlySet<string>;
  visible: readonly CoreSession[];
}): void {
  const { now, pinned, activeItems, archived, archivedItems, shownThreads, visible } = list;
  if (!appState.listEl) return;
  render(
    html`
      ${detachDropZone()} ${listSection("Now", icon(Zap, 12), now)} ${listSection("Pinned", icon(Pin, 12), pinned)}
      ${(now.length || pinned.length) && activeItems[0]?.kind === "session" ? listLabel("Recent", icon(Clock3, 12)) : nothing}
      ${groupedRows(activeItems, shownThreads)} ${moreConversations()}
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
}

export function moreConversations(): TemplateResult | typeof nothing {
  if (!activeCursor) return nothing;
  return html`<button
    class="archived-toggle"
    type="button"
    ?disabled=${pageLoading === "active"}
    aria-busy=${pageLoading === "active" ? "true" : "false"}
    @click=${() => void loadMoreSessions("active")}
  >
    ${sheenLabel("Show more conversations", pageLoading === "active")}
  </button>`;
}

const NEW_CHAT_TOOLTIP = "Start a new chat";
const CHAT_OPTIONS_TOOLTIP = "Chat options";

function newChatHint(name: string): string {
  return `Start a new chat in ${name}`;
}

function groupAvatars(item: Extract<RecentItem, { kind: "project" }>): TemplateResult | typeof nothing {
  if (item.groupKind !== "group") return nothing;
  const context = contextsState.list.find((candidate) => candidate.scopeId === item.scopeId);
  return groupAvatarStackTpl(context?.groupMembers ?? []);
}

function recentItem(item: RecentItem, shownThreads: ReadonlySet<string>): TemplateResult {
  if (item.kind === "session") return sessionRow(item.session);
  const collapsed = sessionsState.collapsedProjectScopes.has(item.scopeId);
  let glyph: IconNode = UserRound;
  const glyphSize = 13;
  if (item.groupKind === "channel") glyph = Hash;
  else if (item.groupKind === "group") glyph = Users;
  const personaId = item.groupKind === "persona" ? item.scopeId.slice("persona:".length) : null;
  if (personaId) glyph = Bot;
  let fallbackName = personaId ? "Bot" : "Personal";
  if (item.groupKind === "channel") fallbackName = "Channel";
  else if (item.groupKind === "group") fallbackName = "Group DM";
  const name = item.name ?? fallbackName;
  const customGlyph = personaId ? personaGlyph(personaId, 13) : null;
  const childrenId = `recent-${item.scopeId.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  const menuKey = projectMenuKey(item.scopeId);
  const menuOpen = sessionsState.openMenuId === menuKey;
  const drop = personaId
    ? botDropHandlers(personaId)
    : botDropHandlers(null, (s) => s.scopeId === item.scopeId && Boolean(personaById(s.personaId)));
  return html`
    <section
      class="recent-project ${item.sessions.some(isActiveRow) ? "active" : ""}"
      aria-label=${`${name} ${personaId ? "bot" : "context"}`}
      @dragenter=${drop.dragenter}
      @dragover=${drop.dragover}
      @dragleave=${drop.dragleave}
      @drop=${drop.drop}
    >
      <div class="recent-project-head" data-glide=${menuKey}>
        <button
          class="recent-project-toggle"
          type="button"
          aria-expanded=${collapsed ? "false" : "true"}
          aria-controls=${childrenId}
          @click=${() => toggleRecentProject(item.scopeId)}
        >
          <span class="recent-project-glyph">${customGlyph ?? icon(glyph, glyphSize)}</span>
          <span class="recent-project-name" dir="auto">${name.replace(/^#/, "")}</span>
          <span class="recent-project-tail">
            ${groupAvatars(item)}${collapsed && item.sessions.length ? item.sessions.length : nothing}
            ${icon(collapsed ? ChevronRight : ChevronDown, 13)}
          </span>
        </button>
        <div class="session-menu recent-project-menu ${menuOpen ? "menu-open" : ""}">
          <button
            class="session-menu-btn"
            data-menu-id=${menuKey}
            type="button"
            aria-label=${`Options for ${name}`}
            aria-haspopup="menu"
            aria-expanded=${menuOpen ? "true" : "false"}
            ${tip(personaId ? "Bot options" : "Context options")}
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
      </div>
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
    (session) => sessionRow(session, true, item.groupKind !== "channel" && item.groupKind !== "group"),
  )}${
    capped
      ? html`<button
          class="archived-toggle"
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

export function startChatWithDraft(draft: string, scopeId: string | null = null, name: string | null = null): void {
  saveDraft(newChatDraftKey(appState.me?.user), draft);
  switchView("chats");
  startNewChat(scopeId, name);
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

export function personaMenuPopover(personaId: string): TemplateResult {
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
  return html`
    <div class="session-menu-popover" role="menu" ${ref(placeSessionMenu)} @click=${(e: Event) => e.stopPropagation()}>
      <button
        class="session-menu-option"
        type="button"
        role="menuitem"
        @click=${() => openContextFromMenu(item.scopeId)}
      >
        ${icon(Boxes, 15)}<span>View context</span>
      </button>
    </div>
  `;
}

onCustomEmojiLoaded(() => renderList());

function openContextFromMenu(scopeId: string): void {
  sessionsState.openMenuId = null;
  openContextDetail(scopeId);
}

let meetingsPageHost: HTMLElement | null = null;
let sharedMeetings: CoreSession[] = [];
let sharedMeetingOwners = new Map<string, string>();

interface SharedMeeting {
  id: string;
  sessionId: string;
  threadRef: string;
  title: string | null;
  owner: string;
  startedAt: number;
}
let showMeetingsPage: () => void = () => {};

export function setMeetingsPageOpener(open: () => void): void {
  showMeetingsPage = open;
}

function meetingsPageShowing(): boolean {
  return Boolean(meetingsPageHost && appState.mainEl && meetingsPageHost.parentElement === appState.mainEl);
}

export async function renderMeetingsPage(): Promise<void> {
  if (appState.currentView !== "meetings") return;
  const enabled = await meetingsReady();
  drawMeetingsPage();
  if (!enabled) return;
  await loadPage(meetingsPager, false);
  await loadSharedMeetings();
}

async function loadSharedMeetings(): Promise<void> {
  try {
    const listed = new Set(meetingsPager.rows.map((s) => s.id));
    const meetings = (await api<{ meetings: SharedMeeting[] }>("/api/shared-meetings")).meetings.filter(
      (m) => !listed.has(m.sessionId),
    );
    sharedMeetingOwners = new Map(meetings.map((m) => [m.sessionId, m.owner]));
    sharedMeetings = meetings.map((m) => ({
      id: m.sessionId,
      type: "dm",
      scopeId: `personal:${m.owner}`,
      threadRef: m.threadRef,
      createdAt: m.startedAt,
      lastActivityAt: m.startedAt,
      title: m.title,
      canContinue: false,
      meetingId: m.id,
    }));
    sessionsState.list = upsertSessions(sessionsState.list, sharedMeetings);
  } catch (e) {
    meetingsPageError = errMessage(e, "Failed to load meetings shared with you.");
  }
  drawMeetingsPage();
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
  const rows: TemplateResult[] = [];
  if (parts.enabled) {
    const cached = new Map(sessionsState.list.map((s) => [s.id, s]));
    const loadedIds = new Set<string>();
    const loaded: CoreSession[] = [];
    for (const s of meetingsPager.rows) {
      if (loadedIds.has(s.id)) continue;
      loadedIds.add(s.id);
      const resolved = cached.get(s.id) ?? s;
      if (!resolved.archived && meetingOf(resolved)) loaded.push(resolved);
    }
    const tail = loaded[loaded.length - 1];
    const floor = meetingsPager.cursor && tail ? activityOf(tail) : Number.NEGATIVE_INFINITY;
    const fresh = sessionsState.list.filter(
      (s) => !s.archived && meetingOf(s) && !loadedIds.has(s.id) && activityOf(s) >= floor,
    );
    const shared = sharedMeetings.filter((s) => !loadedIds.has(s.id) && !fresh.some((f) => f.id === s.id));
    const merged = [...fresh, ...loaded, ...shared].sort(
      (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || activityOf(b) - activityOf(a),
    );
    for (const s of merged) {
      const owner = personalScopeOf(sharedMeetingOwners.get(s.id));
      rows.push(chatPageRow(s, owner ? scopePersonLabel(owner) : undefined));
    }
    if (meetingsPager.cursor) rows.push(showMoreFooter(meetingsPager, "Show more meetings"));
  }
  const notices = meetingsPageError
    ? [...parts.notices, html`<div class="action-notice" role="alert">${meetingsPageError}</div>`]
    : parts.notices;
  let empty = "No meetings yet. Record one from the QM desktop app.";
  if (!parts.enabled) empty = "Meetings aren't turned on for you.";
  else if (meetingsPager.loading && rows.length === 0) empty = "Loading meetings…";
  render(
    listPageTpl({
      title: "Meetings",
      ...(parts.controls ? { controls: parts.controls } : {}),
      ...(notices.length ? { filters: html`<div class="meetings-notices">${notices}</div>` } : {}),
      rows,
      empty,
    }),
    meetingsPageHost,
  );
}

export async function renderChatsPage(): Promise<void> {
  if (appState.currentView !== "chats") return;
  await ensureContexts();
  drawChatsPage();
  await loadPage(chatsPager, false);
}

function chatsPageShowing(): boolean {
  return Boolean(chatsPageHost && appState.mainEl && chatsPageHost.parentElement === appState.mainEl);
}

function reloadChatsPage(): void {
  chatsPager.rows = [];
  void loadPage(chatsPager, false);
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
  const rows = chatsPager.rows
    .map((s) => cached.get(s.id) ?? s)
    .filter((s) => chatBrowseStatusMatches(s, chatsPageStatus))
    .map((s) => chatPageRow(s));
  if (chatsPager.cursor) rows.push(showMoreFooter(chatsPager, "Show more conversations"));
  let empty = "No conversations yet. Start a new chat.";
  if (chatsPager.loading && chatsPager.rows.length === 0) empty = "Loading conversations…";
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

const syncWorkingPulse = (el?: Element): void => {
  if (!(el instanceof Element)) return;
  const running = (): Animation[] => el.getAnimations({ subtree: true });
  const pin = (): void => {
    for (const a of running()) a.startTime = 0;
  };
  if (running().length > 0) pin();
  else requestAnimationFrame(pin);
};

export function liveThreads(): ReadonlySet<string> {
  const live = new Set<string>();
  for (const conv of allConversations()) {
    const ref = liveTurnOf(conv.state);
    if (ref) live.add(ref);
  }
  return live;
}

export const workingMark = (): TemplateResult =>
  html`<span class="working-mark" ${ref(syncWorkingPulse)}>${workingWave()}</span>`;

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

export function isActiveRow(s: CoreSession): boolean {
  if (splitState.active) return Boolean(s.id) && (s.id === sessionsState.openingKey || sessionInCanvas(s.id));
  if (sessionsState.openingKey) return Boolean(s.id) && s.id === sessionsState.openingKey;
  const main = mainConversation().state;
  return Boolean((main.sessionId && s.id === main.sessionId) || (main.threadRef && s.threadRef === main.threadRef));
}

function chatPageRow(s: CoreSession, sharedBy?: string): TemplateResult {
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
          ><span class="row-lead">${rowLead(s, ind, false)}</span
          ><span dir="auto">${groupDmTitle(s)}</span>${backgroundChip(s, ind)}</span
        >
        <span class="list-row-meta">
          ${sharedBy ? html`<span class="scope-chip">${icon(UserRound, 12)}<span dir="auto">Shared by ${sharedBy}</span></span>` : nothing}
          ${!sharedBy && contextScope(s) ? scopeChip(s.scopeId, s.channelName ?? null) : nothing}
          ${chatSurfaceMark(s, 13, "surface surface-mark")}
          ${readOnly ? html`<span class="ro-lock" ${tip("Read-only")}>${icon(Lock, 12)}</span>` : nothing}
          <span class="list-row-date">${listWhen(activityOf(s))}</span>
          <span class="chat-row-arrow" aria-hidden="true">${icon(ChevronRight, 16)}</span>
        </span>
      </a>
      ${
        s.id
          ? html`<span
              class="chat-row-actions ${sharedBy ? "chat-row-actions-unavailable" : ""}"
              ?inert=${Boolean(sharedBy)}
            >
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
  const itemKey = (item: RecentItem): string =>
    item.kind === "session" ? item.session.threadRef : projectMenuKey(item.scopeId);
  const shown = list.filter((item) => {
    if (item.kind === "session") return shownThreads.has(item.session.threadRef);
    const key = itemKey(item);
    return (
      item.sessions.length === 0 ||
      sessionsState.openMenuId === key ||
      sessionsState.renamingId === key ||
      item.sessions.some((session) => shownThreads.has(session.threadRef))
    );
  });
  return html`${repeat(shown, itemKey, (item) => recentItem(item, shownThreads))}`;
}

const awaitsViewer = (s: CoreSession): boolean => !botRailLayout() || asksViewer(s);

export function rowLead(s: CoreSession, ind: RowIndicators, source = true): TemplateResult | typeof nothing {
  if (ind.awaiting && awaitsViewer(s))
    return html`<span
      class="awaiting-mark"
      role="img"
      aria-label="Waiting for your reply"
      ${tip("Waiting for your reply")}
      >${icon(MessageCircleQuestion, 14)}</span
    >`;
  if (ind.working) return workingMark();
  if (showsUnread(s) && s.mentions)
    return html`<span
      class="nav-badge mention-count"
      role="img"
      aria-label=${`${s.mentions} unread ${s.mentions === 1 ? "mention" : "mentions"}`}
      >${s.mentions}</span
    >`;
  if (showsUnread(s)) return html`<span class="unread-dot" role="img" aria-label="Unread"></span>`;
  if (s.fireAndForget) return fireAndForgetMark();
  if (!source) return nothing;
  if (sessionsState.groupByActivity && s.personaId)
    return html`<span class="surface-glyph" ${tip(personaName(s.personaId))}>${personaGlyph(s.personaId, 13)}</span>`;
  if (surfaceOf(s) === "core") return html`<span class="surface-glyph">${icon(SquareTerminal, 13)}</span>`;
  return chatSurfaceMark(s, 13, "surface-glyph");
}

function rowContext(s: CoreSession): string | null {
  const scope = contextScope(s);
  let label = sharedContextLabel(scope, s.channelName ?? null);
  if (surfaceOf(s) === "chat") label = s.type === "group" ? groupDmText(s.channelName) : channelLabel(s);
  return label && label !== sessionTitle(s) ? label : null;
}

export function sessionPeek(s: CoreSession): PeekSubject {
  return {
    id: s.id,
    title: sessionTitle(s),
    meta: [rowContext(s), chatSurfaceOf(s)?.label ?? null, whenLabel(activityOf(s))],
    slack: s.surface === "slack",
    agent: s.personaId ? personaName(s.personaId) : brandName(),
  };
}

export function sessionRow(s: CoreSession, projectChild = false, source = true): TemplateResult {
  const saved = Boolean(s.id);
  const selectable = saved && !botRailLayout();
  const draggable = selectable || (saved && !s.parentSessionId);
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
    s.awaitingInput && awaitsViewer(s) ? "waiting for your reply" : null,
    readOnly ? "read-only" : null,
    showsUnread(s) ? "unread" : null,
    s.pinned ? "pinned" : null,
    selection.ids.has(s.id) ? "selected" : null,
    whenLabel(activityOf(s)),
  ]
    .filter(Boolean)
    .join(", ");
  return html`
    <div
      data-session-id=${saved ? s.id : nothing}
      data-glide=${s.threadRef}
      class="session-row ${active ? "active" : ""} ${saved && selection.ids.has(s.id) ? "selected" : ""} ${menuOpen ? "menu-open" : ""} ${readOnly ? "read-only" : ""} ${refreshingTitle ? "title-refreshing" : ""} ${working ? "working" : ""} ${s.awaitingInput ? "awaiting-input" : ""} ${showsUnread(s) ? "unread" : ""} ${projectChild ? "project-child" : ""} ${color ? "colored" : ""}"
      style=${color ? `--session-color:${color}` : nothing}
    >
      <a
        class="session"
        href=${saved ? deepLinkPath(UI_BASE, "chats", s.id) : nothing}
        aria-busy=${refreshingTitle || pendingForkThreads.has(s.threadRef) ? "true" : "false"}
        aria-disabled=${pendingForkThreads.has(s.threadRef) ? "true" : nothing}
        aria-label=${ariaLabel}
        aria-keyshortcuts=${selectable ? "Space Shift+Space Control+Space Meta+Space" : nothing}
        draggable=${draggable ? "true" : "false"}
        @dragstart=${(e: DragEvent) => onSessionDragStart(e, s)}
        @dragend=${() => endSessionDrag()}
        @pointermove=${(e: PointerEvent) =>
          peekOnHover(e, () => (selectable && !isActiveRow(s) && !sessionsState.openMenuId ? sessionPeek(s) : null))}
        @pointerleave=${leavePeek}
        @mousedown=${(e: MouseEvent) => {
          if (selectable && e.shiftKey) e.preventDefault();
        }}
        @click=${(e: MouseEvent) => {
          if (selectable && e.button === 0 && (e.shiftKey || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            selection = selectionClick(selection, visibleRowOrder(), s.id, {
              shift: e.shiftKey,
              toggle: e.metaKey || e.ctrlKey,
            });
            redrawSelection();
            return;
          }
          if (saved && !isPlainLeftClick(e)) return;
          e.preventDefault();
          const hadSelection = selection.ids.size > 0;
          selection = { ids: new Set(), anchor: saved ? s.id : null, shiftRange: new Set() };
          selectColorOpen = false;
          if (hadSelection) redrawSelection();
          void openSession(s);
        }}
        @keydown=${(e: KeyboardEvent) => {
          if (!selectable || e.key !== " ") return;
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
        <span class="row-lead">${rowLead(s, ind, source)}</span>
        <span class="tl" dir="auto" aria-live="polite">${titleContent}</span>
        ${backgroundChip(s, ind)}${context ? html`<span class="row-context" ${tip(context)}>${context}</span>` : nothing}${liveTimer(ind.working, s.workingSince ?? activityOf(s))}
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
  const scrollport = el.closest(".list, .bot-rail, .bot-details")?.getBoundingClientRect();
  const bottomLimit = Math.min(window.innerHeight, scrollport?.bottom ?? Infinity) - margin;
  const topLimit = Math.max(0, scrollport?.top ?? 0) + margin;
  const rect = el.getBoundingClientRect();
  const anchorTop = el.parentElement?.getBoundingClientRect().top ?? rect.top;
  if (rect.bottom > bottomLimit && anchorTop - 4 - rect.height >= topLimit) {
    el.classList.add("drop-up");
  }
};

function sessionMenuPopover(s: CoreSession): TemplateResult {
  return sessionMenuTpl({
    pinned: Boolean(s.pinned),
    unread: Boolean(s.unread),
    archived: Boolean(s.archived),
    refreshingTitle: refreshingTitleIds.has(s.id),
    color: displaySessionColor(s.color),
    place: placeSessionMenu,
    pin: () => setPinned(s, !s.pinned),
    markUnread: () => setUnread(s, !s.unread),
    share: () => {
      sessionsState.openMenuId = null;
      renderList();
      void openSessionShare(s.id);
    },
    archive: () => setArchived(s, !s.archived),
    copyLink: () => void copySessionLink(s),
    rename: () => startRename(s),
    refreshTitle: () => void refreshSessionTitle(s),
    previewColor: (color) => previewColor(s, color),
    setColor: (color) => setColor(s, color),
  });
}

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

const sessionPagers = new Map<string, ListPager>();
export const replyPreviews = new Map<string, string>();

function sessionPager(key: string, query: ListPager["query"]): ListPager {
  const known = sessionPagers.get(key);
  if (known) return known;
  const pager: ListPager = {
    rows: [],
    cursor: null,
    loading: false,
    seq: 0,
    query,
    draw: renderList,
    notice: (message) => (sessionsNotice = message),
    failure: "Failed to load sessions.",
  };
  sessionPagers.set(key, pager);
  queueMicrotask(() => {
    if (sessionPagers.get(key) === pager && !pager.seq) void loadPage(pager, false);
  });
  return pager;
}

const botPager = (bot: string): ListPager =>
  sessionPager(`bot:${bot}`, () => ({ bot, status: "active", ...(sessionsState.webOnly ? { surface: "web" } : {}) }));

const scopePager = (scopeId: string): ListPager =>
  sessionPager(`scope:${scopeId}`, () => ({ scope: scopeId, status: "active" }));

const moreSessions = (pager: ListPager): TemplateResult | typeof nothing =>
  pager.cursor ? showMoreFooter(pager, "Show more sessions") : nothing;

export const botSessionFooter = (bot: string): TemplateResult | typeof nothing => moreSessions(botPager(bot));

export const scopeSessionFooter = (scopeId: string): TemplateResult | typeof nothing =>
  moreSessions(scopePager(scopeId));

export const sharedSessionFooter = (): TemplateResult | typeof nothing =>
  moreSessions(
    sessionPager("shared", () => ({
      shared: true,
      status: "active",
      ...(sessionsState.webOnly ? { surface: "web" } : {}),
    })),
  );

function resetBotPages(): void {
  for (const pager of sessionPagers.values()) resetPager(pager);
  sessionPagers.clear();
}

export function setWebOnly(webOnly: boolean): void {
  if (sessionsState.webOnly === webOnly) return;
  sessionsState.webOnly = webOnly;
  resetBotPages();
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

export function toggleSessionMenu(e: Event, id: string): void {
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
    const [input] = sidebarElements<HTMLInputElement>(".session-rename-input");
    if (!input) return;
    input.focus();
    input.select();
  });
}

function focusSessionMenuButton(menuKey: string): void {
  requestAnimationFrame(() => {
    const buttons = sidebarElements<HTMLButtonElement>(".session-menu-btn");
    buttons.find((button) => button.dataset.menuId === menuKey)?.focus();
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

export async function clearMainChatById(sessionId: string): Promise<void> {
  const s = sessionsState.list.find((x) => x.id === sessionId);
  if (!s) return;
  const shown = () => allConversations().filter((conv) => conv.state.sessionId === s.id);
  try {
    await clearMainChat(s.id);
    dropTranscript(s.id);
    const page = await fetchTranscript(s.id, { tailTurns: TAIL_TURNS });
    await Promise.all(shown().map((open) => openSessionInto(open, s, Promise.resolve(page))));
    await refreshSessions({ silent: true });
  } catch (error) {
    const panes = shown();
    if (!panes.length) return reportHandledError("web:clear_main_chat", error);
    for (const open of panes) {
      open.composer.state.error = errMessage(error, "Couldn't clear this chat.");
      open.redraw();
    }
  }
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
  if (archived && s.id && !returnToMainChat(s)) closeSessionSurfaces(s.id);
  void persistSessionPatch(s.id, { archived });
}

function setUnread(s: CoreSession, unread: boolean): void {
  sessionsState.openMenuId = null;
  keptUnreadId = unread && openConversationIds().includes(s.id) ? s.id : null;
  void persistSessionPatch(s.id, { unread });
}

export function showsUnread(s: CoreSession): boolean {
  return Boolean(s.id && s.unread && (keptUnreadId === s.id || !openConversationIds().includes(s.id)));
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

function mergeResolvedSession(s: CoreSession, updated: CoreSession): CoreSession {
  return s.id === updated.id
    ? {
        ...s,
        ...updated,
        title: updated.title ?? null,
        archived: Boolean(updated.archived),
        pinned: Boolean(updated.pinned),
        color: updated.color ?? null,
        unread: Boolean(updated.unread),
        mentions: updated.mentions ?? 0,
      }
    : s;
}

function applyResolvedSession(updated: CoreSession): void {
  sessionsState.list = sessionsState.list.map((s) => mergeResolvedSession(s, updated));
  meetingsPager.rows = meetingsPager.rows.map((s) => mergeResolvedSession(s, updated));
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
    const [page, nestedRows, overview] = await Promise.all([
      fetchSessionPage({ limit: SESSION_BATCH_SIZE, ...(surface ? { surface } : {}) }),
      Promise.all(nested.map((id) => fetchSessionRow({ id }).catch(swallowAs("web-ui: refresh subagent", null)))),
      botRailLayout()
        ? fetchSessionPage({ limit: SESSION_BATCH_SIZE, bot: BOT_OVERVIEW, surface }).catch(
            swallowAs("web-ui: bot overview", null),
          )
        : null,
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
    if (overview) {
      replyPreviews.clear();
      for (const s of overview.sessions) if (s.replyPreview) replyPreviews.set(s.id, s.replyPreview);
      const fresh = new Set([...page.sessions, ...(page.pinned ?? []), ...overview.sessions].map((s) => s.id));
      const unreadBots = new Set(overview.sessions.filter((s) => s.unread).map((s) => s.personaId ?? s.type === "dm"));
      const refreshed = sessionsState.list.map((s) => {
        if (fresh.has(s.id) || s.parentSessionId || s.archived || !s.id || (surface && s.surface !== surface)) return s;
        const clearUnread = s.unread && !unreadBots.has(s.personaId ?? s.type === "dm");
        if (!clearUnread && !s.working && !s.awaitingInput && !s.subagents?.running && !s.subagents?.waiting) return s;
        return {
          ...s,
          working: false,
          awaitingInput: false,
          subagents: undefined,
          ...(clearUnread ? { unread: false, mentions: 0 } : {}),
        };
      });
      sessionsState.list = upsertSessions(refreshed, overview.sessions);
    }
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
  once: boolean;
  fetches: number;
  applied: number;
};
const treeRefreshes = new Map<string, TreeRefresh>();
let askingTrees: ReadonlySet<string> = new Set();

export function watchAskingTrees(roots: readonly string[]): void {
  const next = new Set(roots);
  const changed = [...new Set([...next, ...askingTrees])].filter((id) => next.has(id) !== askingTrees.has(id));
  askingTrees = next;
  for (const id of changed) {
    treeRefresh(id).once = true;
    refreshTree(id);
  }
}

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
  const seen = new Set<string>();
  for (
    let at: string | undefined = id;
    at && !seen.has(at);
    at = sessionsState.list.find((s) => s.id === at)?.parentSessionId
  ) {
    seen.add(at);
    if (visibleTree(at)) refreshTree(at);
  }
}

function treeRefresh(rootId: string): TreeRefresh {
  let t = treeRefreshes.get(rootId);
  if (!t)
    treeRefreshes.set(
      rootId,
      (t = { at: 0, timer: null, running: false, again: false, once: false, fetches: 0, applied: 0 }),
    );
  return t;
}

export function refreshTree(rootId: string): void {
  const t = treeRefresh(rootId);
  if (t.running) t.again = true;
  else if (!t.timer)
    t.timer = setTimeout(() => void runTreeRefresh(rootId, t), Math.max(0, t.at + TREE_REFRESH_MS - Date.now()));
}

function visibleTree(rootId: string): boolean {
  const panel = appState.botDetailsEl;
  return (
    askingTrees.has(rootId) ||
    openConversationIds().includes(rootId) ||
    (!!panel && !panel.hidden && panel.dataset.root === rootId)
  );
}

async function runTreeRefresh(rootId: string, t: TreeRefresh): Promise<void> {
  t.timer = null;
  const wanted = t.once;
  t.once = false;
  if (!wanted && !visibleTree(rootId)) return;
  t.running = true;
  t.at = Date.now();
  const epoch = sessionPatchEpoch;
  const request = ++t.fetches;
  try {
    const children = await fetchSessionChildren(rootId).catch(swallowAs("web-ui: load subagents", null));
    if (epoch !== sessionPatchEpoch) {
      t.again = true;
      t.once ||= wanted;
    }
    if (!children || request < t.applied || epoch !== sessionPatchEpoch || !(wanted || visibleTree(rootId))) return;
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

export function loadScopeSessions(scopeId: string): Promise<void> {
  return loadPage(scopePager(scopeId), false);
}

export async function loadScopeBots(scopeId: string): Promise<void> {
  const epoch = sessionPatchEpoch;
  const page = await fetchSessionPage({
    limit: SESSION_BATCH_SIZE,
    bot: BOT_OVERVIEW,
    scope: scopeId,
    ...(sessionsState.webOnly ? { surface: "web" } : {}),
  });
  if (epoch === sessionPatchEpoch) sessionsState.list = upsertSessions(sessionsState.list, page.sessions);
}

export async function loadScopePosts(
  scopeId: string,
  before: string | null = null,
): Promise<Awaited<ReturnType<typeof fetchChannelPosts>>> {
  const epoch = sessionPatchEpoch;
  const page = await fetchChannelPosts({
    limit: SESSION_BATCH_SIZE,
    scope: scopeId,
    before,
    ...(sessionsState.webOnly ? { surface: "web" } : {}),
  });
  if (epoch === sessionPatchEpoch)
    sessionsState.list = upsertSessions(
      sessionsState.list,
      page.sessions.map(({ post: _post, ...session }) => session),
    );
  return page;
}

async function loadSessionNeighbors(s: CoreSession): Promise<void> {
  const parentId = s.parentSessionId;
  const needsParent = Boolean(parentId) && !sessionsState.list.some((row) => row.id === parentId);
  const tree = treeRefresh(s.id);
  const request = ++tree.fetches;
  const listed = sessionsState.list.some((row) => row.id === s.id);
  const [children, parent, row] = await Promise.all([
    fetchSessionChildren(s.id).catch(swallowAs("web-ui: load subagents", null)),
    needsParent && parentId
      ? fetchSessionRow({ id: parentId }).catch(swallowAs("web-ui: load parent chat", null))
      : Promise.resolve(null),
    listed || !s.id ? null : fetchSessionRow({ id: s.id }).catch(swallowAs("web-ui: load opened chat", null)),
  ]);
  let list = sessionsState.list.some((row) => row.id === s.id)
    ? sessionsState.list
    : upsertSessions(sessionsState.list, [row ?? s]);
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
  const groupKey = s.personaId ? `persona:${s.personaId}` : s.scopeId;
  if (sessionsState.collapsedProjectScopes.delete(groupKey)) renderList();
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
      mountMeetingNote(
        host,
        sessionTitle(s),
        s.id,
        meeting,
        inPane,
        showMeetingsPage,
        () => {
          void refreshSessions({ silent: true });
          showMeetingsPage();
        },
        (prompt) => void startNewChat()?.state.agent?.prompt(userSendMessage(prompt)),
      ),
    );
    renderList();
    return true;
  }
  const started = Date.now();

  refreshSessionsOnOpen();
  void loadSessionNeighbors(s);

  transcriptPrefetch ??= takePeekedPage(s.id);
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
  if (s.canContinue === true && !(isLinkedRootConversation(s) && appState.me?.impersonatedBy)) {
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
    conv.setTranscriptWindow(page);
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
