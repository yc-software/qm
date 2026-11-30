import { html, type TemplateResult } from "lit";
import { Flame } from "lucide";
import { icon } from "./icons";
import { tip } from "./tooltip";

export const FIRE_AND_FORGET = "Fire and forget";
const PROMISE = "It gets done without asking you again. You hear back only if it's truly blocked.";

export function fireAndForgetEmptyTpl(): TemplateResult {
  return html`<div class="ephemeral-empty fire-empty">
    <span class="fire-ember" aria-hidden="true">${icon(Flame, 40)}</span>
    <h1 class="chat-cta">${FIRE_AND_FORGET}</h1>
    <p class="ephemeral-subtitle">Say what you want done, then walk away. ${PROMISE}</p>
  </div>`;
}

export function fireAndForgetBadge(): TemplateResult {
  return html`<span class="session-fork-badge fire-badge" ${tip(PROMISE)}
    >${icon(Flame, 12)}<span>${FIRE_AND_FORGET}</span></span
  >`;
}

export function fireAndForgetGlyph(): TemplateResult {
  return html`<span class="surface-glyph fire-glyph" ${tip(FIRE_AND_FORGET)}>${icon(Flame, 12)}</span>`;
}
