import { ChevronsUp } from "lucide";
import { html, render } from "lit";
import { fireTurn } from "./core-bridge";
import { FIRE_AND_FORGET, freshThreadRef, launchFrom, sentAt } from "./fire-and-forget";
import { icon } from "./icons";

const WIDTH = 480;
const NOTE = "Runs without asking. You hear back only if it's blocked.";

let open: { panel: HTMLElement; anchor: HTMLElement; onToggle: (open: boolean) => void } | null = null;

export function closeQuickFire(): void {
  if (!open) return;
  const { panel, onToggle } = open;
  open = null;
  panel.remove();
  document.removeEventListener("pointerdown", onOutside, true);
  document.removeEventListener("keydown", onEscape, true);
  window.removeEventListener("resize", closeQuickFire);
  onToggle(false);
}

function onOutside(event: Event): void {
  const target = event.target as Node;
  if (open && !open.panel.contains(target) && !open.anchor.contains(target)) closeQuickFire();
}

function onEscape(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  event.stopPropagation();
  closeQuickFire();
}

function place(panel: HTMLElement, anchor: HTMLElement): void {
  const row = anchor.getBoundingClientRect();
  const nav = (anchor.closest(".new-chat-nav") ?? anchor).getBoundingClientRect();
  const width = Math.min(WIDTH, window.innerWidth - 24);
  const beside = nav.right + 14 + width <= window.innerWidth - 12;
  panel.style.width = `${width}px`;
  panel.style.left = `${beside ? nav.right + 14 : 12}px`;
  panel.style.top = `${beside ? row.top - 6 : row.bottom + 8}px`;
}

async function fire(panel: HTMLElement): Promise<void> {
  const input = panel.querySelector("textarea")!;
  const text = input.value.trim();
  if (!text || panel.classList.contains("sending")) return;
  const { left, top } = panel.getBoundingClientRect();
  panel.classList.add("sending");
  input.readOnly = true;
  launchFrom(panel.querySelector<HTMLElement>(".send-btn"));
  try {
    await fireTurn(freshThreadRef(), text);
    if (open?.panel === panel) closeQuickFire();
    sentAt(left, top + 8);
  } catch (error) {
    panel.classList.remove("sending");
    input.readOnly = false;
    const note = panel.querySelector<HTMLElement>(".quick-fire-note")!;
    note.textContent = error instanceof Error ? error.message : "Could not send.";
    note.classList.add("error");
    input.focus();
  }
}

export function openQuickFire(anchor: HTMLElement, onToggle: (open: boolean) => void): void {
  const reopening = open?.anchor === anchor;
  closeQuickFire();
  if (reopening) return;
  const panel = document.createElement("div");
  panel.className = "quick-fire";
  const submit = (event: Event): void => {
    event.preventDefault();
    void fire(panel);
  };
  const onInput = (event: Event): void => {
    const input = event.currentTarget as HTMLTextAreaElement;
    input.style.height = "auto";
    if (input.scrollHeight) input.style.height = `${input.scrollHeight}px`;
    panel.querySelector<HTMLButtonElement>(".send-btn")!.disabled = !input.value.trim();
    const note = panel.querySelector<HTMLElement>(".quick-fire-note")!;
    note.textContent = NOTE;
    note.classList.remove("error");
  };
  render(
    html`<form @submit=${submit}>
      <label class="quick-fire-entry">
        <textarea
          rows="1"
          placeholder="What should get done?"
          aria-label=${FIRE_AND_FORGET}
          @input=${onInput}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === "Enter" && !event.shiftKey && !event.isComposing) submit(event);
          }}
        ></textarea>
        <button class="send-btn fire-btn" type="submit" disabled aria-label=${FIRE_AND_FORGET}>
          ${icon(ChevronsUp, 16)}
        </button>
      </label>
      <div class="quick-fire-foot"><span class="quick-fire-note">${NOTE}</span><kbd aria-hidden="true">↵</kbd></div>
    </form>`,
    panel,
  );
  place(panel, anchor);
  document.body.appendChild(panel);
  open = { panel, anchor, onToggle };
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onEscape, true);
  window.addEventListener("resize", closeQuickFire);
  onToggle(true);
  panel.querySelector("textarea")!.focus();
}
