import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { html, nothing, type TemplateResult } from "lit";
import { asksViewer, botKeyIn, railBotOf, type RailBot } from "./bot-details";
import { BOT_STATE_LABELS } from "./bot-presence";
import { channelBotAvatar } from "./channels";
import { projectIconUrl } from "./project-icon";
import { sessionsState } from "./sessions";
import { botRailLayout, personasState } from "./shell-state";
import { samePrincipal } from "./speaker-layout";

export type TurnState = "working" | "waiting" | null;

let resolved: { key: readonly unknown[]; bot: RailBot | undefined; asks: boolean } | null = null;

function openSession(sessionId: string | null, personaId: string | undefined): NonNullable<typeof resolved> {
  const key = [sessionId, personaId, sessionsState.list, personasState.list];
  if (resolved?.key.every((part, i) => part === key[i])) return resolved;
  const session = sessionsState.list.find((row) => row.id === sessionId);
  const bot = personaId ?? (session && botKeyIn(session));
  resolved = { key, bot: bot ? railBotOf(bot) : undefined, asks: !session || asksViewer(session) };
  return resolved;
}

export function transcriptBot(sessionId: string | null, personaId: string | undefined): RailBot | undefined {
  return botRailLayout() ? openSession(sessionId, personaId).bot : undefined;
}

export function asksViewerHere(sessionId: string | null): boolean {
  return openSession(sessionId, undefined).asks;
}

export function botIconUrl(bot: RailBot | undefined): string | null {
  return bot?.persona?.icon ? projectIconUrl(bot.persona.icon) : null;
}

export function askerBefore(
  messages: readonly AgentMessage[],
  message: AgentMessage,
  viewer: string | undefined,
): string {
  const at = messages.lastIndexOf(message);
  for (let i = (at < 0 ? messages.length : at) - 1; i >= 0; i--) {
    const { role, speaker, speakerId, overheard, entrySeq } = messages[i] as {
      role?: string;
      speaker?: string;
      speakerId?: string;
      overheard?: boolean;
      entrySeq?: number;
    };
    if ((role !== "user" && role !== "user-with-attachments") || overheard) continue;
    if (samePrincipal(speakerId, viewer) || (!speakerId && entrySeq === undefined)) return "you";
    return speaker?.trim().split(" ")[0] ?? "";
  }
  return "";
}

export function botSpeakerTpl(bot: RailBot, state: TurnState, size = 18): TemplateResult {
  return html`${channelBotAvatar({ bot, state: state ?? "resting" }, size)}<span dir="auto">${bot.name}</span
    ><span class="bot-tag">Bot</span>`;
}

export function turnStateTpl(state: TurnState, asker: string): TemplateResult | typeof nothing {
  if (!state) return nothing;
  const label = state === "working" && asker ? `${BOT_STATE_LABELS.working} for ${asker}` : BOT_STATE_LABELS[state];
  return html`<span class="bot-turn-state" data-state=${state}>${label}</span>`;
}
