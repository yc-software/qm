import { html, type TemplateResult } from "lit";
import type { MentionSource } from "./emoji-completion";
import { slackMark } from "./slack-mark";

export interface SlackSkin {
  label: string;
  mentions: MentionSource;
}

export function slackHint(slack: SlackSkin): TemplateResult {
  return html`<div class="composer-slack-hint">${slackMark(11)}<span>Posts to Slack as ${slack.label}</span></div>`;
}

export function slackInput(slack: SlackSkin): { label: string; maxLength: number; mentions: MentionSource } {
  return { label: `Reply in Slack as ${slack.label}`, maxLength: 4000, mentions: slack.mentions };
}
