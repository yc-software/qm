import { html, render, type TemplateResult } from "lit";
import { Check, ChevronsUp } from "lucide";
import { icon } from "./icons";
import { appState } from "./shell-state";
import { tip } from "./tooltip";

export const FIRE_AND_FORGET = "Fire and forget";

export function fireAndForgetHint(): TemplateResult {
  return html`<p class="ephemeral-subtitle fire-hint">
    ${icon(ChevronsUp, 13)}<strong>${FIRE_AND_FORGET}.</strong> Send it and walk away. It gets done without asking you,
    and you hear back only if it's truly blocked.
  </p>`;
}

export function fireAndForgetMark(): TemplateResult {
  return html`<span class="surface-glyph fire-mark" ${tip(FIRE_AND_FORGET)}>${icon(ChevronsUp, 12)}</span>`;
}

export function freshThreadRef(): string {
  return `web:${appState.me?.user ?? "anon"}:${crypto.randomUUID()}`;
}

export function sentAt(left: number, top: number, centered = false): void {
  const chip = document.createElement("div");
  chip.className = centered ? "fire-sent centered" : "fire-sent";
  chip.setAttribute("role", "status");
  render(html`${icon(Check, 13)}<span>Sent</span>`, chip);
  chip.style.left = `${left}px`;
  chip.style.top = `${top}px`;
  document.body.appendChild(chip);
  setTimeout(() => chip.remove(), 2000);
}

export function sentFrom(anchor: HTMLElement | null): void {
  if (!anchor?.isConnected) return;
  const rect = anchor.getBoundingClientRect();
  sentAt(rect.left + rect.width / 2, rect.top - 8, true);
}

export function launchFrom(button: HTMLElement | null): void {
  const glyph = button?.querySelector("svg");
  if (!button?.isConnected || !glyph || typeof glyph.animate !== "function") return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const rect = glyph.getBoundingClientRect();
  const flyer = glyph.cloneNode(true) as SVGElement;
  flyer.classList.add("send-launch");
  flyer.style.left = `${rect.left}px`;
  flyer.style.top = `${rect.top}px`;
  document.body.appendChild(flyer);
  flyer
    .animate(
      [
        { transform: "translateY(0) scale(1)", opacity: 1 },
        { transform: "translateY(-72px) scale(0.9, 1.7)", opacity: 0 },
      ],
      { duration: 460, easing: "cubic-bezier(0.5, 0, 0.2, 1)" },
    )
    .finished.finally(() => flyer.remove());
}
