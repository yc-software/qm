import { html, nothing, type TemplateResult } from "lit";
import { ChevronLeft, ChevronRight, Download, ExternalLink, X } from "lucide";
import { icon } from "./icons";
import { tip } from "./tooltip";

export const VIEWER_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";

export function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface BarOptions {
  name: string;
  facts: readonly string[];
  href?: string;
  actions?: TemplateResult;
  close: () => void;
}

export function viewerBar(o: BarOptions): TemplateResult {
  return html`<header class="mv-bar">
    <div class="mv-title">
      <strong dir="auto">${o.name}</strong>${o.facts.length ? html`<small>${o.facts.join(" · ")}</small>` : nothing}
    </div>
    <div class="mv-actions">
      ${o.actions ?? nothing}${
        o.href
          ? html`<a class="mv-btn" href=${o.href} download=${o.name} aria-label="Download ${o.name}" ${tip("Download")}
                >${icon(Download, 18)}</a
              ><a
                class="mv-btn"
                href=${o.href}
                target="_blank"
                rel="noreferrer"
                aria-label="Open ${o.name} in a new tab"
                ${tip("Open in new tab")}
                >${icon(ExternalLink, 18)}</a
              >`
          : nothing
      }
      <button type="button" class="mv-btn" aria-label="Close" ${tip("Close")} @click=${o.close}>${icon(X, 18)}</button>
    </div>
  </header>`;
}

export function viewerNav(
  index: number,
  count: number,
  show: (index: number) => void,
): TemplateResult | typeof nothing {
  if (count < 2) return nothing;
  return html`<button
      type="button"
      class="mv-nav mv-prev"
      aria-label="Previous"
      ?disabled=${index === 0}
      @click=${() => show(index - 1)}
    >
      ${icon(ChevronLeft, 22)}</button
    ><button
      type="button"
      class="mv-nav mv-next"
      aria-label="Next"
      ?disabled=${index === count - 1}
      @click=${() => show(index + 1)}
    >
      ${icon(ChevronRight, 22)}
    </button>`;
}

export function leaveViewer(dialog: HTMLElement, leaving: Animation | null, done: () => void): void {
  dialog.classList.add("closing");
  if (leaving) return void leaving.finished.then(done, done);
  dialog.classList.add("fading");
  setTimeout(done, reducedMotion() ? 0 : 180);
}

export function mountViewer(
  dialog: HTMLDialogElement,
  count: number,
  close: () => void,
  step: (by: number) => void,
): void {
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (count < 2 || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    if ((event.target as Element).closest(".cm-editor, input, textarea, [role='slider']")) return;
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  });
  document.body.append(dialog);
  dialog.showModal();
  dialog.focus({ preventScroll: true });
}
