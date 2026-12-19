import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { html, nothing, type TemplateResult } from "lit";
import { botKeyIn, railBotOf, type RailBot } from "./bot-details";
import { BOT_STATE_LABELS } from "./bot-presence";
import { channelBotAvatar } from "./channels";
import { sessionsState } from "./sessions";
import { botRailLayout } from "./shell-state";
import { samePrincipal } from "./speaker-layout";

export type TurnState = "working" | "waiting" | null;

export function transcriptBot(sessionId: string | null, personaId: string | undefined): RailBot | undefined {
  if (!botRailLayout()) return undefined;
  const session = sessionsState.list.find((row) => row.id === sessionId);
  const key = personaId ?? (session && botKeyIn(session));
  return key ? railBotOf(key) : undefined;
}

export function askerBefore(
  messages: readonly AgentMessage[],
  message: AgentMessage,
  viewer: string | undefined,
): string {
  const at = messages.lastIndexOf(message);
  for (let i = (at < 0 ? messages.length : at) - 1; i >= 0; i--) {
    const { role, speaker, speakerId } = messages[i] as { role?: string; speaker?: string; speakerId?: string };
    if (role !== "user" && role !== "user-with-attachments") continue;
    if (samePrincipal(speakerId, viewer)) return "you";
    return speaker?.trim().split(" ")[0] ?? "";
  }
  return "";
}

export function botSpeakerTpl(bot: RailBot, state: TurnState): TemplateResult {
  return html`${channelBotAvatar({ bot, state: state ?? "resting" }, 18)}<span dir="auto">${bot.name}</span
    ><span class="bot-tag">Bot</span>`;
}

export function turnStateTpl(state: TurnState, asker: string): TemplateResult | typeof nothing {
  if (!state) return nothing;
  const label = state === "working" && asker ? `${BOT_STATE_LABELS.working} for ${asker}` : BOT_STATE_LABELS[state];
  return html`<span class="bot-turn-state" data-state=${state}>${label}</span>`;
}
