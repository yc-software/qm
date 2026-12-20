import "./shared-feed.css";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { PanelRightOpen, Square } from "lucide";
import { errMessage } from "../../chassis/src/errors";
import { asksViewer, botKeyIn, railBotOf } from "./bot-details";
import { BOT_STATE_LABELS, botState, type BotState } from "./bot-presence";
import { reportHandledError } from "./browser-errors";
import { channelBotAvatar, channelTitle, currentChannels, startsSessions, type Channel } from "./channels";
import { allConversations } from "./conversations";
import { liveTimer } from "./chat-row";
import { stopThreadRun, type CoreSession, type SessionPost } from "./core-bridge";
import { icon } from "./icons";
import { chatRoom } from "./members";
import { markdown } from "./message-markdown";
import { formatMessageTime } from "./message-time.ts";
import { activityOf, rowIndicators } from "./session-list";
import {
  liveThreads,
  loadScopePosts,
  openSession,
  renderList,
  sessionTitle,
  showsUnread,
  workingMark,
} from "./sessions";
import { appState, botRailLayout } from "./shell-state";
import { speakerAvatar } from "./speaker-avatars";
import { samePrincipal } from "./speaker-layout";
import { tip } from "./tooltip";
import { avatarTpl } from "./ui";

const REFRESH_MS = 1500;
const FACES = 3;

interface Timeline {
  posts: Map<string, SessionPost>;
  stamp: string | null;
  loading: boolean;
  queued: boolean;
  error: string;
  next: string | null;
  earlier: boolean;
}

const timelines = new Map<string, Timeline>();
const stopping = new Set<string>();

export function resetChannelTimelines(): void {
  timelines.clear();
  stopping.clear();
}

function redraw(): void {
  for (const conversation of allConversations()) if (conversation.state.host) conversation.redraw();
}

export function timelineKey(channel: Channel): string {
  const timeline = timelines.get(channel.scopeId);
  const posts = [...(timeline?.posts ?? [])].map(([id, post]) => `${id}:${post.replies}:${post.reply?.at ?? 0}`);
  return `${stampOf(channel, liveThreads())}|${posts.join(",")}|${[...stopping].join(",")}|${timeline?.loading}`;
}

export function timelineChannel(scopeId: string | null | undefined): Channel | undefined {
  if (!scopeId || !botRailLayout()) return undefined;
  const channel = currentChannels().find((candidate) => candidate.scopeId === scopeId);
  return channel && startsSessions(channel) ? channel : undefined;
}

export function notePosted(session: CoreSession, opening: { text: string; at: number }): void {
  const timeline = timelineOf(session.scopeId);
  if (timeline.posts.has(session.id)) return;
  const me = appState.me;
  timeline.posts.set(session.id, {
    opening: {
      ...opening,
      ...(me?.user ? { speakerId: me.user } : {}),
      ...(me?.displayName ? { speaker: me.displayName } : {}),
    },
    replies: 0,
    repliers: [],
  });
}

function timelineOf(scopeId: string): Timeline {
  let timeline = timelines.get(scopeId);
  if (!timeline) {
    timeline = { posts: new Map(), stamp: null, loading: false, queued: false, error: "", next: null, earlier: false };
    timelines.set(scopeId, timeline);
  }
  return timeline;
}

function stampOf(channel: Channel, live: ReadonlySet<string>): string {
  return channel.sessions
    .map((session) => {
      const mark = rowIndicators(session, live);
      return `${session.id}:${activityOf(session)}:${mark.working ? 1 : 0}${mark.awaiting ? 1 : 0}`;
    })
    .join("|");
}

async function load(channel: Channel, timeline: Timeline, before: string | null = null): Promise<void> {
  const user = appState.me?.user;
  timeline.loading = true;
  try {
    const page = await loadScopePosts(channel.scopeId, before);
    if (timelines.get(channel.scopeId) !== timeline) return;
    if (appState.me?.user !== user) {
      timeline.stamp = null;
      return;
    }
    for (const session of page.sessions) if (session.post) timeline.posts.set(session.id, session.post);
    if (before || timeline.next === null || !timeline.earlier) timeline.next = page.nextCursor;
    timeline.error = "";
  } catch (error) {
    reportHandledError("web:channel_timeline", error);
    if (timelines.get(channel.scopeId) === timeline) timeline.error = errMessage(error, "Couldn't load this channel.");
  } finally {
    timeline.loading = false;
    if (timelines.get(channel.scopeId) === timeline) {
      renderList();
      redraw();
    }
  }
}

function sync(channel: Channel, live: ReadonlySet<string>): Timeline {
  const timeline = timelineOf(channel.scopeId);
  const stamp = stampOf(channel, live);
  if (timeline.stamp === stamp || timeline.loading || !appState.me) return timeline;
  if (timeline.stamp === null) {
    timeline.stamp = stamp;
    void load(channel, timeline);
    return timeline;
  }
  if (timeline.queued) return timeline;
  timeline.queued = true;
  window.setTimeout(() => {
    timeline.queued = false;
    if (timelines.get(channel.scopeId) !== timeline) return;
    const current = timelineChannel(channel.scopeId);
    if (!current) return;
    timeline.stamp = stampOf(current, liveThreads());
    void load(current, timeline);
  }, REFRESH_MS);
  return timeline;
}

function dayLabel(at: number, now = Date.now()): string {
  const day = new Date(at);
  const today = new Date(now);
  if (day.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return "Yesterday";
  return day.toLocaleDateString([], {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(day.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
  });
}

function faceTpl(person: { id?: string; name: string }, channel: Channel): TemplateResult {
  const member = channel.members.find((candidate) => samePrincipal(candidate.principalId, person.id));
  return avatarTpl({
    key: person.id ?? person.name,
    name: person.name,
    avatarUrl: member?.avatarUrl ?? (person.id ? speakerAvatar(person.id) : undefined),
  });
}

function nameOf(channel: Channel, session: CoreSession, id: string | undefined, name: string | undefined): string {
  if (name?.trim()) return name.trim();
  if (samePrincipal(id, appState.me?.user)) return appState.me?.displayName || "You";
  const people = chatRoom(channel.scopeId, session.id)?.members ?? [];
  return (
    people.find((person) => samePrincipal(person.principalId, id))?.displayName ??
    channel.members.find((member) => samePrincipal(member.principalId, id))?.displayName ??
    "Someone"
  );
}

export function postAsker(session: CoreSession): string {
  return askerOf(timelines.get(session.scopeId)?.posts.get(session.id));
}

function askerOf(post: SessionPost | undefined): string {
  if (!post?.opening) return "";
  if (samePrincipal(post.opening.speakerId, appState.me?.user)) return "you";
  return post.opening.speaker?.trim().split(" ")[0] ?? "";
}

function stateOf(session: CoreSession, live: ReadonlySet<string>): { state: BotState; label: string } | null {
  const mark = rowIndicators(session, live);
  if (mark.working) return { state: "working", label: BOT_STATE_LABELS.working };
  if (!mark.awaiting) return null;
  return asksViewer(session)
    ? { state: "waiting", label: BOT_STATE_LABELS.waiting }
    : { state: "resting", label: "Waiting on someone" };
}

async function stop(session: CoreSession): Promise<void> {
  if (stopping.has(session.id)) return;
  stopping.add(session.id);
  redraw();
  try {
    await stopThreadRun(session.threadRef);
  } catch (error) {
    reportHandledError("web:channel_stop_session", error);
  } finally {
    stopping.delete(session.id);
    redraw();
  }
}

function workTpl(session: CoreSession): TemplateResult {
  return html`<div class="feed-work">
    <div class="feed-work-top">
      <span class="feed-work-pulse" aria-hidden="true"></span>
      <b dir="auto">${sessionTitle(session)}</b><span class="feed-work-kind">· session</span>
      ${liveTimer(true, session.workingSince ?? activityOf(session))}
    </div>
    ${session.purpose ? html`<p class="feed-work-step" dir="auto">${session.purpose}</p>` : nothing}
    <div class="feed-work-actions">
      <button class="btn" type="button" @click=${() => void openSession(session)}>
        ${icon(PanelRightOpen, 13)}<span>Open session</span>
      </button>
      ${
        session.canContinue
          ? html`<button
                class="btn"
                type="button"
                ?disabled=${stopping.has(session.id)}
                @click=${() => void stop(session)}
              >
                ${icon(Square, 12)}<span>Stop</span></button
              ><span class="feed-work-note">Anyone here can steer or stop</span>`
          : nothing
      }
    </div>
  </div>`;
}

function threadTpl(
  channel: Channel,
  session: CoreSession,
  post: SessionPost | undefined,
  state: ReturnType<typeof stateOf>,
  bot: TemplateResult | typeof nothing,
  collapsed: boolean,
  cut: boolean,
): TemplateResult | typeof nothing {
  const replies = post?.replies ?? 0;
  const linked = replies > 1 || state?.state === "waiting" || (cut && replies > 0);
  if (collapsed ? !replies && !state : state?.state === "working" || !linked) return nothing;
  const faces = (post?.repliers ?? [])
    .slice(0, FACES)
    .map((person) => faceTpl({ id: person.id, name: nameOf(channel, session, person.id, person.name) }, channel));
  return html`<button class="feed-thread" type="button" @click=${() => void openSession(session)}>
    <span class="feed-thread-faces">${bot}${faces}</span>
    ${replies ? html`<span class="feed-thread-count">${replies} ${replies === 1 ? "reply" : "replies"}</span>` : nothing}
    ${
      state && state.state !== "resting"
        ? html`<span class="feed-thread-state" data-state=${state.state}
            >${state.label} · ${sessionTitle(session)}</span
          >`
        : nothing
    }
    ${
      (!state || state.state === "resting") && post?.lastReplyAt
        ? html`<span class="feed-thread-when">Last reply ${formatMessageTime(post.lastReplyAt)}</span>`
        : nothing
    }
  </button>`;
}

function openTpl(session: CoreSession): TemplateResult {
  return html`<span class="feed-post-actions">
    <button
      class="session-menu-btn"
      type="button"
      aria-label=${`Open session ${sessionTitle(session)}`}
      ${tip("Open session")}
      @click=${() => void openSession(session)}
    >
      ${icon(PanelRightOpen, 15)}
    </button>
  </span>`;
}

function leadOf(text: string): { lead: string; cut: boolean } {
  const whole = text.trim();
  const lead = whole.split("\n\n")[0]!.trimEnd();
  return { lead, cut: lead.length < whole.length };
}

function botBodyTpl(
  session: CoreSession,
  post: SessionPost | undefined,
  working: boolean,
): TemplateResult | typeof nothing {
  if (working) return workTpl(session);
  if (post?.reply)
    return html`<div class="feed-text feed-reply" dir="auto">${markdown(leadOf(post.reply.text).lead)}</div>`;
  return post?.opening ? nothing : html`<div class="feed-text" dir="auto">${sessionTitle(session)}</div>`;
}

function postTpl(
  channel: Channel,
  session: CoreSession,
  post: SessionPost | undefined,
  live: ReadonlySet<string>,
  open: boolean,
): TemplateResult {
  const state = stateOf(session, live);
  const mark = rowIndicators(session, live);
  const bot = railBotOf(botKeyIn(session));
  const presence = botState(mark.working, state?.state === "waiting", false);
  const opening = post?.opening;
  const asker = askerOf(post);
  const chip =
    state && state.state !== "waiting"
      ? html`<span class="bot-turn-state" data-state=${state.state}
          >${state.state === "working" && asker ? `${state.label} for ${asker}` : state.label}</span
        >`
      : nothing;
  const replied = mark.working || Boolean(post?.reply) || Boolean(state);
  const collapsed = open && Boolean(opening);
  const mini = replied ? channelBotAvatar({ bot, state: presence }, 18) : nothing;
  const cut = !mark.working && Boolean(post?.reply) && leadOf(post!.reply!.text).cut;
  const thread = threadTpl(channel, session, post, state, mini, collapsed, cut);
  const author = opening ? nameOf(channel, session, opening.speakerId, opening.speaker) : "";
  return html`<section
    class="feed-post ${open ? "active" : ""}"
    data-session-id=${session.id}
    aria-label=${sessionTitle(session)}
  >
    ${openTpl(session)}
    ${
      opening
        ? html`<article class="feed-row">
            ${faceTpl({ id: opening.speakerId, name: author }, channel)}
            <div class="feed-body">
              <div class="feed-who"><b dir="auto">${author}</b><time>${formatMessageTime(opening.at)}</time></div>
              <div class="feed-text" dir="auto">${markdown(opening.text)}</div>
              ${replied && !collapsed ? nothing : thread}
            </div>
          </article>`
        : nothing
    }
    ${
      (replied || !opening) && !collapsed
        ? html`<article class="feed-row">
            ${channelBotAvatar({ bot, state: presence }, 36)}
            <div class="feed-body">
              <div class="feed-who">
                <b dir="auto">${bot.name}</b><span class="bot-tag">Bot</span
                ><time>${formatMessageTime(post?.reply?.at ?? activityOf(session))}</time>${chip}
              </div>
              ${botBodyTpl(session, post, mark.working)} ${thread}
            </div>
          </article>`
        : nothing
    }
  </section>`;
}

export function timelinePeople(channel: Channel): Array<{ principalId: string; displayName: string }> {
  const seen = new Map<string, { principalId: string; displayName: string }>();
  const add = (session: CoreSession, id: string | undefined, name: string | undefined): void => {
    if (id && !seen.has(id)) seen.set(id, { principalId: id, displayName: nameOf(channel, session, id, name) });
  };
  const posts = timelines.get(channel.scopeId)?.posts;
  for (const session of channel.sessions) {
    const post = posts?.get(session.id);
    add(session, post?.opening?.speakerId, post?.opening?.speaker);
    for (const person of post?.repliers ?? []) add(session, person.id, person.name);
  }
  return [...seen.values()];
}

export function threadPlaceholder(session: CoreSession | undefined): string {
  if (!session || !rowIndicators(session, liveThreads()).working) return "Reply…";
  return `Reply, or steer ${railBotOf(botKeyIn(session)).name}…`;
}

export function channelWorkStripTpl(channel: Channel): TemplateResult | typeof nothing {
  const live = liveThreads();
  const working = channel.sessions
    .filter((session) => session.id && rowIndicators(session, live).working)
    .sort((a, b) => activityOf(b) - activityOf(a));
  if (!working.length) return nothing;
  return html`<section class="bg-activity subagent-activity expanded channel-strip">
    <div class="subagent-list ${working.length === 1 ? "single" : "bg-panel"}">
      ${working.map((session) => {
        const asker = postAsker(session);
        return html`<div class="subagent-row working">
          <button type="button" class="subagent-row-head" @click=${() => void openSession(session)}>
            ${workingMark()}<span class="subagent-row-title" dir="auto">${sessionTitle(session)}</span>
            <span class="subagent-row-purpose" dir="auto"
              >${railBotOf(botKeyIn(session)).name}${asker ? ` for ${asker}` : nothing}</span
            >
            ${liveTimer(true, session.workingSince ?? activityOf(session))}
          </button>
          ${
            session.canContinue
              ? html`<button
                  type="button"
                  class="subagent-row-action"
                  ?disabled=${stopping.has(session.id)}
                  @click=${() => void stop(session)}
                >
                  Stop
                </button>`
              : nothing
          }
        </div>`;
      })}
    </div>
  </section>`;
}

export function channelTimelineTpl(channel: Channel, openSessionId: string | null): TemplateResult {
  const live = liveThreads();
  const timeline = sync(channel, live);
  const at = (session: CoreSession): number => timeline.posts.get(session.id)?.opening?.at ?? session.createdAt;
  const sessions = channel.sessions.filter((session) => session.id && !session.archived).sort((a, b) => at(a) - at(b));
  const firstUnread = sessions.findIndex(showsUnread);
  let day = "";
  const rows = sessions.map((session, index) => {
    const label = dayLabel(at(session));
    const divider = label === day ? nothing : html`<div class="feed-day" role="separator">${label}</div>`;
    day = label;
    return {
      session,
      tpl: html`${divider}${
        index === firstUnread && index > 0 ? html`<div class="feed-new" role="separator">New</div>` : nothing
      }${postTpl(channel, session, timeline.posts.get(session.id), live, session.id === openSessionId)}`,
    };
  });
  const loadEarlier = (): void => {
    timeline.earlier = true;
    void load(channel, timeline, timeline.next);
    redraw();
  };
  return html`<div
    class="channel-feed"
    role="feed"
    aria-label=${`${channelTitle(channel)} timeline`}
    aria-busy=${timeline.loading}
  >
    ${
      timeline.next
        ? html`<button
            class="link-button feed-earlier"
            type="button"
            ?disabled=${timeline.loading}
            @click=${loadEarlier}
          >
            Show earlier
          </button>`
        : nothing
    }
    ${repeat(
      rows,
      (row) => row.session.id,
      (row) => row.tpl,
    )}
    ${
      !rows.length && !timeline.loading
        ? html`<p class="feed-empty">Nothing has been posted in ${channelTitle(channel)} yet.</p>`
        : nothing
    }
    ${timeline.error ? html`<p class="status" role="alert">${timeline.error}</p>` : nothing}
  </div>`;
}
