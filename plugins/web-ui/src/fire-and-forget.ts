import "./fire-and-forget.css";
import { html, render, type TemplateResult } from "lit";
import { ChevronsUp } from "lucide";
import { icon } from "./icons";
import { tip } from "./tooltip";
import { appState } from "./shell-state";

export const FIRE_AND_FORGET = "Fire and forget";

export const canFire = (): boolean => !appState.me?.impersonatedBy;

export function fireAndForgetHint(): TemplateResult {
  return html`<p class="ephemeral-subtitle fire-hint">
    ${icon(ChevronsUp, 13)}<strong>${FIRE_AND_FORGET}.</strong> Send it and walk away. It gets done without asking you,
    and you hear back only if it's truly blocked.
  </p>`;
}

export function fireAndForgetMark(): TemplateResult {
  return html`<span class="surface-glyph fire-mark" ${tip(FIRE_AND_FORGET)}>${icon(ChevronsUp, 12)}</span>`;
}

export function sentAt(x: number, y: number, side: "above" | "beside"): HTMLElement {
  const chip = document.createElement("div");
  chip.className = `fire-sent ${side}`;
  chip.setAttribute("role", "status");
  render(html`${icon(ChevronsUp, 13)}<span>Sent as fire and forget</span>`, chip);
  chip.style.left = `${x}px`;
  chip.style.top = `${y}px`;
  document.body.appendChild(chip);
  setTimeout(() => chip.remove(), 2000);
  return chip;
}

export function sentFrom(anchor: HTMLElement | null): HTMLElement | null {
  if (!anchor?.isConnected) return null;
  const rect = anchor.getBoundingClientRect();
  return sentAt(rect.right, rect.top - 8, "above");
}

export function nextPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}
