import { ChevronsUp } from "lucide";
import { html, render } from "lit";
import { fireTurn } from "./core-bridge";
import { imeComposing, onModifierHeld } from "./composer-input";
import { FIRE_AND_FORGET, launchFrom, sentAt } from "./fire-and-forget";
import { icon } from "./icons";
import { can, freshThreadRef } from "./shell-state";

const WIDTH = 480;
const NOTE = "Runs without asking. You hear back only if it's blocked.";

interface OpenPanel {
  panel: HTMLElement;
  anchor: HTMLElement;
  rowLine: number;
  onToggle: () => void;
}

let open: OpenPanel | null = null;
let held = false;

export function trackQuickFireKey(onChange: () => void): void {
  onModifierHeld((down) => {
    const next = down && can("fire_and_forget");
    if (next === held) return;
    held = next;
    onChange();
  });
}

export function quickFireOpen(): boolean {
  return open !== null;
}

export function quickFireShown(): boolean {
  return held || open !== null;
}

function stepBack(on: boolean): void {
  document.getElementById("main")?.classList.toggle("quick-fire-behind", on);
}

export function closeQuickFire(): void {
  if (!open) return;
  const { panel, onToggle } = open;
  open = null;
  panel.remove();
  stepBack(false);
  document.removeEventListener("pointerdown", onOutside, true);
  document.removeEventListener("keydown", onEscape, true);
  window.removeEventListener("resize", closeQuickFire);
  onToggle();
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

function place(panel: HTMLElement, anchor: HTMLElement): number {
  const row = anchor.getBoundingClientRect();
  const rowLine = row.top + row.height / 2;
  const edge = (anchor.closest(".sidebar") ?? anchor).getBoundingClientRect().right;
  const width = Math.min(WIDTH, window.innerWidth - 24);
  const beside = edge + 12 + width <= window.innerWidth - 12;
  const input = panel.querySelector("textarea")!;
  const firstLine = input.offsetTop + input.offsetHeight / 2;
  panel.style.width = `${width}px`;
  panel.style.left = `${beside ? edge + 12 : 12}px`;
  panel.style.top = `${beside ? Math.max(12, rowLine - firstLine) : row.bottom + 8}px`;
  return rowLine;
}

async function fire(panel: HTMLElement): Promise<void> {
  const input = panel.querySelector("textarea")!;
  const text = input.value.trim();
  if (!text || panel.classList.contains("sending")) return;
  const left = panel.getBoundingClientRect().left;
  const rowLine = open?.rowLine ?? 0;
  panel.classList.add("sending");
  input.readOnly = true;
  launchFrom(panel.querySelector<HTMLElement>(".send-btn"));
  try {
    await fireTurn(freshThreadRef(), text);
    if (open?.panel === panel) closeQuickFire();
    sentAt(left, rowLine, "beside");
  } catch (error) {
    panel.classList.remove("sending");
    input.readOnly = false;
    const note = panel.querySelector<HTMLElement>(".quick-fire-note")!;
    note.textContent = error instanceof Error ? error.message : "Could not send.";
    note.classList.add("error");
    input.focus();
  }
}

export function openQuickFire(anchor: HTMLElement, onToggle: () => void): void {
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
      <textarea
        dir="auto"
        rows="1"
        placeholder="What should get done?"
        aria-label=${FIRE_AND_FORGET}
        @input=${onInput}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === "Enter" && !event.shiftKey && !imeComposing(event)) submit(event);
        }}
      ></textarea>
      <div class="quick-fire-foot">
        <span class="quick-fire-note">${NOTE}</span>
        <button class="send-btn fire-btn" type="submit" disabled aria-label=${FIRE_AND_FORGET}>
          ${icon(ChevronsUp, 16)}
        </button>
      </div>
    </form>`,
    panel,
  );
  document.body.appendChild(panel);
  open = { panel, anchor, rowLine: place(panel, anchor), onToggle };
  stepBack(true);
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onEscape, true);
  window.addEventListener("resize", closeQuickFire);
  onToggle();
  panel.querySelector("textarea")!.focus();
}
