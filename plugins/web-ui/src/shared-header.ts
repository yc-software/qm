import { html, nothing, type TemplateResult } from "lit";
import { Lock, X } from "lucide";
import { botDetailsShown, botKeyIn, railBotOf, showBotDetails } from "./bot-details";
import { channelPeople, headerBots } from "./channel-details";
import { postAsker } from "./channel-timeline";
import {
  channelBotAvatar,
  channelGlyph,
  channelTitle,
  currentChannels,
  sessionBotAvatar,
  type Channel,
} from "./channels";
import type { CoreSession } from "./core-bridge";
import { groupAvatarStackTpl } from "./group-avatars";
import { icon } from "./icons";
import { chatRoom, openMembersDialog, type ChatMember } from "./members";
import { liveThreads, sessionTitle } from "./sessions";
import { tip } from "./tooltip";

const HEADER_BOTS = 3;
const HEADER_PEOPLE = 3;

export function channelHeadKey(channel: Channel): string {
  const bots = headerBots(channel).map((entry) => `${entry.bot.key}:${entry.state}`);
  const people = channelPeople(channel).map((person) => person.principalId);
  return `${channelTitle(channel)}|${channel.isPrivate ? "private" : ""}|${bots.join(",")}|${people.join(",")}|${botDetailsShown()}`;
}

function toggleDetails(event: Event): void {
  event.stopPropagation();
  showBotDetails(!botDetailsShown());
}

function chipTpl(label: string, faces: unknown, text: string): TemplateResult {
  return html`<button
    class="channel-chip"
    type="button"
    aria-label=${label}
    aria-expanded=${botDetailsShown() ? "true" : "false"}
    aria-controls="bot-details"
    ${tip(botDetailsShown() ? "Hide details" : "Show details")}
    @pointerdown=${(event: Event) => event.stopPropagation()}
    @click=${toggleDetails}
  >
    <span class="channel-chip-faces">${faces}</span><span>${text}</span>
  </button>`;
}

function peopleChipTpl(channel: Channel, people: readonly ChatMember[]): TemplateResult {
  const count = people.length;
  const faces = groupAvatarStackTpl(people.slice(0, HEADER_PEOPLE));
  if (!chatRoom(channel.scopeId, channel.sessions[0]?.id ?? null))
    return chipTpl(`${count} ${count === 1 ? "person has" : "people have"} posted here`, faces, String(count));
  const label = `${count} ${count === 1 ? "person" : "people"} here. View members`;
  return html`<button
    class="channel-chip"
    type="button"
    aria-label=${label}
    aria-haspopup="dialog"
    ${tip("View members")}
    @pointerdown=${(event: Event) => event.stopPropagation()}
    @click=${(event: Event) => {
      event.stopPropagation();
      openMembersDialog(channel.scopeId, { sessionId: channel.sessions[0]?.id ?? null, title: channelTitle(channel) });
    }}
  >
    <span class="channel-chip-faces">${faces}</span><span>${count}</span>
  </button>`;
}

export function channelHeadTpl(channel: Channel): TemplateResult {
  const bots = headerBots(channel);
  const people = channelPeople(channel);
  return html`<span class="channel-head">
    <span class="channel-head-glyph">${channelGlyph(channel, 17)}</span>
    <b class="channel-head-name" dir="auto">${channelTitle(channel)}</b>
    ${channel.isPrivate ? html`<span class="context-lock" ${tip("Private channel")}>${icon(Lock, 13)}</span>` : nothing}
    <span class="channel-head-chips">
      ${
        bots.length
          ? chipTpl(
              `${bots.length} ${bots.length === 1 ? "bot" : "bots"} here`,
              bots.slice(0, HEADER_BOTS).map((entry) => channelBotAvatar(entry, 18)),
              `${bots.length} ${bots.length === 1 ? "bot" : "bots"}`,
            )
          : nothing
      }
      ${people.length ? peopleChipTpl(channel, people) : nothing}
    </span>
  </span>`;
}

export function threadHeadKey(session: CoreSession | undefined): string {
  if (!session) return "";
  return `${session.id}|${sessionTitle(session)}|${session.personaId ?? ""}|${postAsker(session)}|${session.working ? "w" : ""}${session.awaitingInput ? "a" : ""}`;
}

export function threadHeadTpl(session: CoreSession | undefined, close: () => void): TemplateResult {
  const channel = session && currentChannels().find((candidate) => candidate.scopeId === session.scopeId);
  const asker = session ? postAsker(session) : "";
  const parent = session?.parentSessionId
    ? channel?.work.find((candidate) => candidate.id === session.parentSessionId)
    : undefined;
  const from = parent ? sessionTitle(parent) : channel && channelTitle(channel);
  const glyph =
    channel && !parent ? html`<span class="thread-head-glyph">${channelGlyph(channel, 11)}</span>` : nothing;
  return html`<span class="thread-head">
    ${session ? sessionBotAvatar(session, liveThreads(), 32) : nothing}
    <span class="thread-head-text">
      <b class="thread-head-title" dir="auto">${session ? sessionTitle(session) : "Session"}</b>
      <span class="thread-head-crumb" dir="auto"
        >${session ? railBotOf(botKeyIn(session)).name : nothing}${asker ? ` · for ${asker}` : nothing}${
          from ? " · from " : nothing
        }${glyph}${from ?? nothing}</span
      >
    </span>
    <button
      class="icon-btn subtle thread-head-close"
      type="button"
      aria-label="Close session"
      ${tip("Close")}
      @pointerdown=${(event: Event) => event.stopPropagation()}
      @click=${(event: Event) => {
        event.stopPropagation();
        close();
      }}
    >
      ${icon(X, 17)}
    </button>
  </span>`;
}
