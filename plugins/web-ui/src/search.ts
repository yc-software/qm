import "./search.css";
import { html, nothing, render, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { ChevronDown, MessageSquare, Search, Sparkles } from "lucide";
import { fetchSessionRow, userSendMessage, type CoreSession } from "./core-bridge";
import { api } from "./core-fetch";
import { activityOf, rowIndicators, sidebarSessions } from "./session-list";
import { isActiveRow, rowLead, sessionPeek, sessionsState, sessionTitle, startNewChat } from "./sessions";
import { mentionName } from "./mention-card";
import { plainMentions } from "./mention-wire";
import { slackWireToPlain, stripSlackDirectives } from "./slack-text";
import { openSessionAtMessage } from "./open-message";
import { destinations } from "./browse";
import { UI_BASE } from "./deep-link";
import {
  matchBots,
  matchFacts,
  matchResources,
  resourceResults,
  type ResourceHit,
  type ResourceSearchResponse,
} from "./search-resources";
import { personasState } from "./shell-state";
import { icon } from "./icons";
import { isMac, modKey } from "./composer-input";
import { swallow, swallowAs } from "../../chassis/src/errors.ts";
import { markedNear, plainText, whenLabel } from "./chat-row";
import { matchText } from "./search-match";
import { markRanges, markTerms, searchTerms, termRanges, type Range } from "./text-search";
import { peekTpl, stopPeekLoad, takePeekedPage, type PeekSubject } from "./chat-peek";
import { brandName } from "./ui";

interface ChatSearchHit {
  sessionId: string;
  title: string | null;
  scopeId: string;
  channelName?: string;
  surface?: string;
  seq: number;
  entryType: string;
  author?: string;
  snippet: string;
  createdAt: number;
  archived?: boolean;
}

interface ChatEntry {
  id: string;
  title: string;
  ranges: Range[];
  at: number;
  archived: boolean;
  session: CoreSession | null;
  context: string | null;
  slack: boolean;
  hits: ChatSearchHit[];
}

type Row =
  | { kind: "chat"; key: string; chat: ChatEntry }
  | { kind: "hit"; key: string; chat: ChatEntry; hit: ChatSearchHit }
  | { kind: "more"; key: string; chat: ChatEntry; count: number }
  | { kind: "page"; key: string }
  | { kind: "resource"; key: string; hit: ResourceHit }
  | { kind: "ask"; key: string };

const MIN_SERVER_QUERY = 2;
const DEBOUNCE_MS = 150;
const RESOURCES_PER_GROUP = 3;
const HITS_PER_CHAT = 1;
const PAGE_SIZE = 40;
const HIT_LEAD_CHARS = 24;

const searchState = {
  open: false,
  query: "",
  hits: [] as ChatSearchHit[],
  resources: [] as ResourceHit[],
  facts: [] as Array<{ text: string }>,
  factsFailed: false,
  resourceFailures: [] as string[],
  resourcesLoading: false,
  resourcesLimited: false,
  failed: false,
  loading: false,
  morePages: false,
  selKey: "",
  selChat: "",
  selectionMoved: false,
  previewKey: "",
  unfolded: new Set<string>(),
};

let host: HTMLDivElement | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let inflight: AbortController | null = null;
let fetchSeq = 0;
let rows: Row[] = [];

export function registerChatSearchHotkey(): void {
  document.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() === "k" && (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      if (searchState.open) closeChatSearch();
      else openChatSearch();
    }
  });
}

function clearResults(): void {
  searchState.hits = [];
  searchState.resources = [];
  searchState.resourceFailures = [];
  searchState.resourcesLimited = false;
  searchState.resourcesLoading = false;
  searchState.loading = false;
  searchState.failed = false;
  searchState.morePages = false;
  searchState.selKey = "";
  searchState.selChat = "";
  searchState.selectionMoved = false;
  searchState.unfolded.clear();
}

export function openChatSearch(): void {
  if (searchState.open) return;
  searchState.open = true;
  searchState.query = "";
  searchState.previewKey = "";
  clearResults();
  void loadFacts();
  draw();
  settlePreview();
  requestAnimationFrame(() => host?.querySelector<HTMLInputElement>(".chat-search-input")?.focus());
}

async function loadFacts(): Promise<void> {
  searchState.factsFailed = false;
  try {
    searchState.facts = (await api<{ facts?: Array<{ text: string }> }>("/api/memory")).facts ?? [];
  } catch (e) {
    swallow("web-ui: memory search", e);
    searchState.factsFailed = true;
  }
  if (searchState.open) draw();
}

function closeChatSearch(): void {
  if (!searchState.open) return;
  searchState.open = false;
  fetchSeq++;
  if (debounceTimer) clearTimeout(debounceTimer);
  if (previewTimer) clearTimeout(previewTimer);
  debounceTimer = null;
  previewTimer = null;
  inflight?.abort();
  inflight = null;
  stopPeekLoad();
  draw();
}

function ensureHost(): HTMLDivElement {
  if (!host) {
    host = document.createElement("div");
    host.className = "chat-search-host";
    document.body.appendChild(host);
  }
  return host;
}

function focusedRow(): HTMLElement | null {
  const active = document.activeElement;
  const row = active instanceof HTMLElement && active.classList.contains("chat-search-row");
  return row && host?.contains(active) ? active : null;
}

function draw(): void {
  rows = searchState.open ? buildRows() : [];
  const focused = focusedRow();
  const top = focused?.offsetTop;
  render(searchState.open ? paletteTpl() : nothing, ensureHost());
  if (focused?.isConnected) {
    focused.focus();
    if (focused.offsetTop !== top) focused.scrollIntoView({ block: "nearest" });
  } else if (focused) host?.querySelector<HTMLElement>(".chat-search-palette")?.focus();
}

function allResourceHits(): ResourceHit[] {
  const shortcuts = destinations().map((d) => ({
    title: d.label,
    description: d.blurb,
    group: "Go to",
    glyph: d.glyph,
    href: d.href,
  }));
  return [
    ...matchResources(shortcuts, searchState.query),
    ...matchBots(personasState.list, searchState.query, UI_BASE).hits,
    ...searchState.resources,
    ...matchFacts(searchState.facts, searchState.query, UI_BASE),
  ];
}

function resourceHits(): ResourceHit[] {
  const perGroup = new Map<string, number>();
  return allResourceHits().filter((hit) => {
    const n = (perGroup.get(hit.group) ?? 0) + 1;
    perGroup.set(hit.group, n);
    return n <= RESOURCES_PER_GROUP;
  });
}

function entryFor(session: CoreSession, ranges: Range[]): ChatEntry {
  return {
    id: session.id,
    title: sessionTitle(session),
    ranges,
    at: activityOf(session),
    archived: Boolean(session.archived),
    session,
    context: sessionPeek(session).meta[0] ?? null,
    slack: session.surface === "slack",
    hits: [],
  };
}

function localChats(q: string): ChatEntry[] {
  const listed = sidebarSessions(sessionsState.list).filter((s) => s.id);
  if (!q) {
    return listed
      .filter((s) => !s.archived && !isActiveRow(s))
      .sort((a, b) => activityOf(b) - activityOf(a))
      .map((s) => entryFor(s, []));
  }
  const scored = listed.flatMap((session) => {
    const entry = entryFor(session, []);
    const match = matchText(entry.title, q) ?? (entry.context && matchText(entry.context, q) ? { score: 0 } : null);
    if (!match) return [];
    return [{ entry: { ...entry, ranges: "ranges" in match ? match.ranges : [] }, score: match.score }];
  });
  return scored.sort((a, b) => b.score - a.score || b.entry.at - a.entry.at).map(({ entry }) => entry);
}

function chatEntries(): ChatEntry[] {
  const q = searchState.query.trim();
  const chats = localChats(q);
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  for (const hit of searchState.hits) {
    let chat = byId.get(hit.sessionId);
    if (!chat) {
      const session = sessionsState.list.find((s) => s.id === hit.sessionId) ?? null;
      const title = session ? sessionTitle(session) : hit.title?.trim() || hit.channelName || "Untitled chat";
      const ranges = termRanges(title, searchTerms(q));
      chat = session
        ? entryFor(session, ranges)
        : {
            id: hit.sessionId,
            title,
            ranges,
            at: hit.createdAt,
            archived: Boolean(hit.archived),
            session: null,
            context: hit.channelName ?? null,
            slack: hit.surface === "slack",
            hits: [],
          };
      byId.set(chat.id, chat);
      chats.push(chat);
    }
    if (hit.entryType !== "title") chat.hits.push(hit);
  }
  return chats.sort((a, b) => Number(a.archived) - Number(b.archived));
}

function buildRows(): Row[] {
  const chats = chatEntries().flatMap((chat): Row[] => {
    const shown = searchState.unfolded.has(chat.id) ? chat.hits : chat.hits.slice(0, HITS_PER_CHAT);
    const folded = chat.hits.length - shown.length;
    return [
      { kind: "chat", key: `chat:${chat.id}`, chat },
      ...shown.map((hit): Row => ({ kind: "hit", key: `hit:${chat.id}:${hit.seq}:${hit.entryType}`, chat, hit })),
      ...(folded ? [{ kind: "more", key: `more:${chat.id}`, chat, count: folded } satisfies Row] : []),
    ];
  });
  const page: Row[] = searchState.morePages ? [{ kind: "page", key: "page" }] : [];
  const resources = resourceHits().map((hit): Row => ({ kind: "resource", key: `resource:${hit.href}`, hit }));
  const ask: Row[] = searchState.query.trim() ? [{ kind: "ask", key: "ask" }] : [];
  if (!matchBots(personasState.list, searchState.query, UI_BASE).named)
    return [...chats, ...page, ...resources, ...ask];
  const isBot = (row: Row) => row.kind === "resource" && row.hit.group === "Bots";
  return [...resources.filter(isBot), ...chats, ...page, ...resources.filter((row) => !isBot(row)), ...ask];
}

function selIndex(): number {
  const key = focusedRow()?.dataset.key;
  const focused = key ? rows.findIndex((row) => row.key === key) : -1;
  if (focused >= 0) return focused;
  if (!searchState.selectionMoved) return 0;
  const exact = rows.findIndex((row) => row.key === searchState.selKey);
  if (exact >= 0) return exact;
  return Math.max(0, chatIndex(searchState.selChat));
}

function chatIndex(id: string): number {
  return rows.findIndex((row) => "chat" in row && row.chat.id === id);
}

function select(index: number): void {
  const row = rows[index];
  searchState.selectionMoved = true;
  searchState.selKey = row?.key ?? "";
  searchState.selChat = row && "chat" in row ? row.chat.id : "";
  settlePreview();
}

function settlePreview(): void {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    previewTimer = null;
    const pane = host?.querySelector(".chat-search-preview");
    const shown = pane && getComputedStyle(pane).display !== "none";
    const key = shown ? (rows[selIndex()]?.key ?? "") : "";
    if (!searchState.open || key === searchState.previewKey) return;
    searchState.previewKey = key;
    draw();
  }, DEBOUNCE_MS);
}

function onQueryInput(e: InputEvent): void {
  searchState.query = (e.currentTarget as HTMLInputElement).value;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  fetchSeq++;
  inflight?.abort();
  inflight = null;
  clearResults();
  const q = searchState.query.trim();
  if (q.length >= MIN_SERVER_QUERY) {
    searchState.loading = true;
    searchState.resourcesLoading = true;
    debounceTimer = setTimeout(() => void runSearch(q), DEBOUNCE_MS);
  }
  draw();
  settlePreview();
}

function searchPath(q: string, offset = 0): string {
  return `/api/search?q=${encodeURIComponent(q)}&limit=${PAGE_SIZE}${offset ? `&offset=${offset}` : ""}`;
}

async function runSearch(q: string): Promise<void> {
  inflight?.abort();
  const ctl = new AbortController();
  inflight = ctl;
  const seq = ++fetchSeq;
  void runResourceSearch(q, ctl, seq);
  void runChatSearch(`${searchPath(q)}&titles=1`, ctl, seq, false);
  await runChatSearch(searchPath(q), ctl, seq, true);
}

async function runChatSearch(
  path: string,
  ctl: AbortController,
  seq: number,
  complete: boolean,
  append = false,
): Promise<void> {
  try {
    const r = await api<{ hits: ChatSearchHit[] }>(path, { signal: ctl.signal });
    if (seq !== fetchSeq || !searchState.open || (!complete && !searchState.loading)) return;
    const hits = r.hits ?? [];
    searchState.hits = append ? [...searchState.hits, ...messageHits(hits)] : hits;
    if (complete) searchState.morePages = messageHits(hits).length >= PAGE_SIZE;
    searchState.failed = false;
  } catch (e) {
    if (seq !== fetchSeq || ctl.signal.aborted) return;
    swallow(complete ? "web-ui: chat search" : "web-ui: chat title search", e);
    if (complete) searchState.failed = true;
  }
  if (complete) searchState.loading = false;
  draw();
  settlePreview();
}

function messageHits(hits: ChatSearchHit[]): ChatSearchHit[] {
  return hits.filter((hit) => hit.entryType !== "title");
}

function loadNextPage(): void {
  const ctl = new AbortController();
  inflight = ctl;
  searchState.morePages = false;
  searchState.loading = true;
  draw();
  const offset = messageHits(searchState.hits).length;
  void runChatSearch(searchPath(searchState.query.trim(), offset), ctl, fetchSeq, true, true);
}

async function runResourceSearch(q: string, ctl: AbortController, seq: number): Promise<void> {
  try {
    const response = await api<ResourceSearchResponse>(`/api/resources/search?q=${encodeURIComponent(q)}`, {
      signal: ctl.signal,
    });
    if (seq !== fetchSeq || !searchState.open) return;
    const result = resourceResults(response, UI_BASE);
    searchState.resources = result.hits;
    searchState.resourcesLimited = Boolean(response.limited?.length);
    searchState.resourceFailures = result.failed;
  } catch (e) {
    if (seq !== fetchSeq || ctl.signal.aborted) return;
    swallow("web-ui: resource search", e);
    searchState.resourceFailures = ["resources"];
  }
  searchState.resourcesLoading = false;
  draw();
}

function onPaletteKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    e.preventDefault();
    closeChatSearch();
  }
  if (e.key === "Tab" && e.target === e.currentTarget) {
    e.preventDefault();
    host?.querySelector<HTMLInputElement>(".chat-search-input")?.focus();
  }
}

function onPaletteFocus(): void {
  render(paletteTpl(), ensureHost());
  settlePreview();
}

function onInputKeydown(e: KeyboardEvent): void {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!rows.length) return;
    select((selIndex() + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
    draw();
    host?.querySelector(".chat-search-row.selected")?.scrollIntoView({ block: "nearest" });
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) return askQm();
    const row = rows[selIndex()];
    if (row?.kind === "ask" && (searchState.loading || searchState.resourcesLoading)) return;
    if (row) activate(row);
  }
}

function matchedSeq(row: Row): number | null {
  if (row.kind === "hit") return row.hit.seq;
  if (row.kind !== "chat" || row.chat.ranges.length) return null;
  return row.chat.hits[0]?.seq ?? null;
}

function enterHint(row: Row | undefined): string {
  if (row?.kind === "more" || row?.kind === "page") return "show more";
  if (row?.kind === "ask") return "ask in a new chat";
  return row && matchedSeq(row) !== null ? "open at message" : "open";
}

function activate(row: Row): void {
  if (row.kind === "ask") return askQm();
  if (row.kind === "page") return loadNextPage();
  if (row.kind === "more") {
    searchState.unfolded.add(row.chat.id);
    rows = buildRows();
    select(chatIndex(row.chat.id) + HITS_PER_CHAT + 1);
    draw();
    return host?.querySelector<HTMLInputElement>(".chat-search-input")?.focus();
  }
  if (row.kind === "resource") {
    closeChatSearch();
    return location.assign(row.hit.href);
  }
  const id = row.chat.id;
  const previewed = takePeekedPage(id);
  closeChatSearch();
  void openSessionAtMessage(
    id,
    matchedSeq(row),
    () => fetchSessionRow({ id }).catch(swallowAs("web-ui: open search hit", null)),
    "push",
    previewed,
  );
}

function askQm(): void {
  const q = searchState.query.trim();
  if (!q) return;
  closeChatSearch();
  const conv = startNewChat();
  void conv?.state.agent?.prompt(
    userSendMessage(
      `Find the chat, skill, cron, app, or other resource matching this search query and give me a link: ${q}`,
    ),
  );
}

function hitSnippet(hit: ChatSearchHit): string {
  return plainText(
    hit.surface === "slack"
      ? slackWireToPlain(stripSlackDirectives(hit.snippet))
      : plainMentions(hit.snippet, mentionName),
  );
}

function hitWho(hit: ChatSearchHit): string {
  return hit.entryType === "user" ? (hit.author ?? "You") : brandName();
}

function hover(i: number): void {
  if (selIndex() === i || focusedRow()) return;
  select(i);
  draw();
}

function follow(i: number, from: EventTarget | null): void {
  if (!host?.contains(from as Node | null)) return;
  if (searchState.selectionMoved ? searchState.selKey !== rows[i]!.key : i > 0) select(i);
}

function rowButton(i: number, kind: string, body: TemplateResult): TemplateResult {
  const row = rows[i]!;
  return html`<button
    type="button"
    role="option"
    aria-selected=${i === selIndex() ? "true" : "false"}
    class="chat-search-row ${kind} ${i === selIndex() ? "selected" : ""}"
    data-key=${row.key}
    @click=${() => activate(row)}
    @pointermove=${() => hover(i)}
    @focus=${(e: FocusEvent) => follow(i, e.relatedTarget)}
  >
    ${body}
  </button>`;
}

function chatLead(chat: ChatEntry): TemplateResult {
  const lead = chat.session ? rowLead(chat.session, rowIndicators(chat.session, null)) : nothing;
  return lead === nothing ? icon(MessageSquare, 14) : lead;
}

function rowTpl(row: Row, i: number): TemplateResult {
  if (row.kind === "chat") {
    const { chat } = row;
    return rowButton(
      i,
      chat.archived ? "chat archived" : "chat",
      html`<span class="row-lead">${chatLead(chat)}</span>
        <span class="chat-search-title" dir="auto">${markRanges(chat.title, chat.ranges)}</span>
        ${chat.archived ? html`<em class="chat-search-tag">Archived</em>` : nothing}
        ${chat.context ? html`<span class="row-context">${chat.context}</span>` : nothing}
        <span class="row-when">${whenLabel(chat.at)}</span>`,
    );
  }
  if (row.kind === "hit") {
    const { hit } = row;
    const snippet = hitSnippet(hit);
    return rowButton(
      i,
      "hit",
      html`<span class="chat-search-who ${hit.entryType === "user" ? "user" : "agent"}"><bdi>${hitWho(hit)}</bdi></span>
        <span class="chat-search-snippet" dir="auto">${markedNear(snippet, searchState.query, HIT_LEAD_CHARS)}</span>`,
    );
  }
  if (row.kind === "more")
    return rowButton(
      i,
      "hit more",
      html`<span class="chat-search-who"></span>${row.count} more ${row.count === 1 ? "match" : "matches"} in this chat
        ${icon(ChevronDown, 12)}`,
    );
  if (row.kind === "page")
    return rowButton(i, "hit more", html`<span class="chat-search-who"></span>More results ${icon(ChevronDown, 12)}`);
  if (row.kind === "resource") {
    const { hit } = row;
    return rowButton(
      i,
      "resource",
      html`<span class="row-lead">${icon(hit.glyph, 14)}</span>
        <span class="chat-search-title">${markTerms(hit.title, searchTerms(searchState.query))}</span>
        <span class="chat-search-desc">${hit.description}</span>`,
    );
  }
  return rowButton(
    i,
    "chat-search-ask",
    html`<span class="row-lead">${icon(Sparkles, 14)}</span>
      <span class="chat-search-title">Ask ${brandName()} to find <b dir="auto">“${searchState.query.trim()}”</b></span>
      <span class="chat-search-kbd">${modKey}↵</span>`,
  );
}

function listTpl(): TemplateResult {
  const q = searchState.query.trim();
  const chatsLabel = q ? "Chats" : "Recent";
  const parts: [string, TemplateResult][] = [];
  let group = "";
  rows.forEach((row, i) => {
    if (row.kind === "ask") return;
    const next = row.kind === "resource" ? row.hit.group : chatsLabel;
    if (next !== group) parts.push([`group:${next}`, html`<div class="chat-search-group">${next}</div>`]);
    group = next;
    parts.push([row.key, rowTpl(row, i)]);
  });
  const settled = !searchState.loading && !searchState.resourcesLoading && !searchState.failed;
  const empty = settled && q.length >= MIN_SERVER_QUERY && rows.every((row) => row.kind === "ask");
  const failures = [...searchState.resourceFailures, ...(q && searchState.factsFailed ? ["Memory"] : [])];
  return html`
    ${repeat(
      parts,
      ([key]) => key,
      ([, part]) => part,
    )}
    ${searchState.loading ? html`<div class="chat-search-empty">Searching messages…</div>` : nothing}
    ${searchState.failed ? html`<div class="chat-search-empty chat-search-failed">Search failed. Try again.</div>` : nothing}
    ${empty ? html`<div class="chat-search-empty">No results match “${q}”.</div>` : nothing}
    ${failures.length ? html`<div class="chat-search-empty chat-search-failed">Could not search: ${failures.join(", ")}. Try searching again.</div>` : nothing}
    ${searchState.resourcesLimited || resourceHits().length < allResourceHits().length ? html`<div class="chat-search-empty">Refine your search to see more resource matches.</div>` : nothing}
  `;
}

function subjectOf(chat: ChatEntry): PeekSubject {
  if (chat.session) return sessionPeek(chat.session);
  return {
    id: chat.id,
    title: chat.title,
    meta: [chat.context, whenLabel(chat.at)],
    slack: chat.slack,
    agent: brandName(),
  };
}

function previewTpl(): TemplateResult | typeof nothing {
  const row = rows.find((candidate) => candidate.key === searchState.previewKey);
  if (!row) return nothing;
  if (row.kind === "ask")
    return html`<div class="peek-title">Ask ${brandName()} to find it</div>
      <div class="peek-meta">
        Starts a new chat where ${brandName()} looks for the matching chat, skill, cron or app and links it.
      </div>`;
  if (row.kind === "more" || row.kind === "page") return nothing;
  if (row.kind === "resource")
    return html`<div class="peek-title">${row.hit.title}</div>
      <div class="peek-meta">${row.hit.group}</div>
      <div class="peek-lines"><div class="peek-text">${row.hit.description}</div></div>`;
  if (row.kind !== "hit") return peekTpl(subjectOf(row.chat), draw, true, { query: searchState.query });
  const snippet = hitSnippet(row.hit);
  return peekTpl(subjectOf(row.chat), draw, true, {
    seq: row.hit.seq,
    query: searchState.query,
    fallback: html`<div class="peek-line match">
      <div class="peek-who"><bdi>${hitWho(row.hit)}</bdi> · ${whenLabel(row.hit.createdAt)}</div>
      <div class="peek-text" dir="auto">${markTerms(snippet, searchTerms(searchState.query))}</div>
    </div>`,
  });
}

function paletteTpl(): TemplateResult {
  const ask = rows.findIndex((row) => row.kind === "ask");
  return html`
    <div
      class="chat-search-overlay"
      @pointerdown=${(e: PointerEvent) => {
        if (e.target === e.currentTarget) closeChatSearch();
      }}
    >
      <div
        class="chat-search-palette"
        role="dialog"
        aria-label="Search QM"
        tabindex="-1"
        @keydown=${onPaletteKeydown}
        @focusin=${onPaletteFocus}
      >
        <div class="chat-search-inputrow">
          ${icon(Search, 16)}
          <input
            class="chat-search-input"
            type="text"
            placeholder="Jump to a chat, or search everything…"
            autocomplete="off"
            spellcheck="false"
            .value=${searchState.query}
            @input=${onQueryInput}
            @keydown=${onInputKeydown}
          />
          <span class="chat-search-kbd">esc</span>
          <button class="chat-search-cancel" type="button" @click=${closeChatSearch}>Cancel</button>
        </div>
        <div class="chat-search-body">
          <div class="chat-search-results" role="listbox" aria-label="Results">${listTpl()}</div>
          <aside class="chat-search-preview">${previewTpl()}</aside>
        </div>
        <div class="chat-search-foot">
          <span><span class="chat-search-kbd">↑↓</span> navigate</span>
          <span><span class="chat-search-kbd">↵</span> ${enterHint(rows[selIndex()])}</span>
          ${ask >= 0 ? rowTpl(rows[ask]!, ask) : nothing}
        </div>
      </div>
    </div>
  `;
}
