import { html, type TemplateResult } from "lit";
import { ChevronsUp } from "lucide";
import { icon } from "./icons";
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
