import "./bots.css";
import { html, type TemplateResult } from "lit";
import { Hash, User, Users } from "lucide";
import { botTintStyle } from "./bot-presence";
import type { CoreContext, ProjectIcon } from "./core-bridge";
import { icon } from "./icons";
import { projectIconTpl, projectIconUrl } from "./project-icon";

export function tileTintStyle(key: string, value: ProjectIcon | undefined): string {
  return botTintStyle({ id: key, icon: value });
}

export function contextTintStyle(context: CoreContext): string {
  return tileTintStyle(context.project?.id ?? context.scopeId, context.project?.icon);
}

export function monogram(name: string): string {
  const first = [...name.trim()][0];
  return first ? first.toLocaleUpperCase() : "?";
}

export function tileTpl(
  tint: string,
  value: ProjectIcon | undefined,
  fallback: TemplateResult,
  size: number,
): TemplateResult {
  const unresolved = value?.kind === "custom" && !projectIconUrl(value);
  const glyph = unresolved ? null : projectIconTpl(value, Math.round(size * 0.56));
  return html`<span class="bot-avatar project-tile" style=${`${tint};--bot-size:${size}px`}>
    <span class="bot-avatar-tile">${glyph ?? fallback}</span>
  </span>`;
}

export function contextTileTpl(context: CoreContext, size: number): TemplateResult {
  const glyphSize = Math.round(size * 0.46);
  let fallback = html`<span class="project-tile-letter" aria-hidden="true"
    >${monogram(context.project?.name ?? "")}</span
  >`;
  if (!context.project) {
    let glyph = Hash;
    if (context.kind === "personal") glyph = User;
    else if (context.kind === "group") glyph = Users;
    fallback = html`<span class="project-tile-glyph">${icon(glyph, glyphSize)}</span>`;
  }
  return tileTpl(contextTintStyle(context), context.project?.icon, fallback, size);
}
