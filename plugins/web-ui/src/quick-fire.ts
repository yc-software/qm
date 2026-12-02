import { html, nothing, render } from "lit";
import { fireTurn } from "./core-bridge";
import { onModifierHeld } from "./composer-input";
import { embeddedComposer } from "./embedded-composer";
import { sentAt } from "./fire-and-forget";
import { appState, can, freshThreadRef } from "./shell-state";

const WIDTH = 560;
const NOTE = "Carry out a task to completion. You'll hear back only if truly blocked.";
const MENUS = '.slash-popover, [role="menu"]';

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
  render(nothing, panel);
  panel.remove();
  stepBack(false);
  document.removeEventListener("pointerdown", onOutside, true);
  document.removeEventListener("keydown", onEscape, true);
  window.removeEventListener("resize", closeQuickFire);
  onToggle();
}

function onOutside(event: Event): void {
  const target = event.target as Node;
  if (open && target.isConnected && !open.panel.contains(target) && !open.anchor.contains(target)) closeQuickFire();
}

function onEscape(event: KeyboardEvent): void {
  if (event.key !== "Escape" || open?.panel.querySelector(MENUS)) return;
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

export function openQuickFire(anchor: HTMLElement, onToggle: () => void): void {
  const reopening = open?.anchor === anchor;
  closeQuickFire();
  if (reopening) return;
  const panel = document.createElement("div");
  panel.className = "quick-fire";
  document.body.appendChild(panel);
  render(
    html`${embeddedComposer(`quick-fire:${appState.me?.user ?? "anon"}`, {
        placeholder: "What should get done?",
        fire: true,
        prepareSubmit: () => {
          const chip = sentAt(panel.getBoundingClientRect().left, open?.rowLine ?? 0, "beside");
          if (open?.panel === panel) closeQuickFire();
          return async (text, selection) => {
            try {
              await fireTurn(freshThreadRef(), text, selection);
            } catch (error) {
              chip.remove();
              setTimeout(() => {
                if (anchor.isConnected && !open) openQuickFire(anchor, onToggle);
              }, 0);
              throw error;
            }
          };
        },
      })}
      <div class="quick-fire-note">${NOTE}</div>`,
    panel,
  );
  open = { panel, anchor, rowLine: place(panel, anchor), onToggle };
  stepBack(true);
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onEscape, true);
  window.addEventListener("resize", closeQuickFire);
  onToggle();
  panel.querySelector("textarea")!.focus();
}
