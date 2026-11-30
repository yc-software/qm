import { ChevronsUp } from "lucide";
import { html, render } from "lit";
import { api } from "./core-bridge";
import { FIRE_AND_FORGET, launchFrom } from "./fire-and-forget";
import { icon } from "./icons";
import { appState } from "./shell-state";

let open: HTMLElement | null = null;

function close(): void {
  open?.remove();
  open = null;
  document.removeEventListener("pointerdown", onOutside, true);
}

function onOutside(event: Event): void {
  if (open && !open.contains(event.target as Node)) close();
}

async function fire(input: HTMLTextAreaElement, onFired: () => void): Promise<void> {
  const text = input.value.trim();
  if (!text || !open) return;
  const panel = open;
  input.disabled = true;
  launchFrom(panel.querySelector<HTMLElement>(".send-btn"));
  try {
    await api("/api/turn", {
      method: "POST",
      body: JSON.stringify({
        text,
        threadRef: `web:${appState.me?.user ?? "anon"}:${crypto.randomUUID()}`,
        fireAndForget: true,
        idempotencyKey: crypto.randomUUID(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
    });
    close();
    onFired();
  } catch (error) {
    input.disabled = false;
    panel.querySelector(".quick-fire-note")!.textContent = error instanceof Error ? error.message : "Could not send.";
    input.focus();
  }
}

export function openQuickFire(anchor: HTMLElement, onFired: () => void): void {
  close();
  const panel = document.createElement("div");
  panel.className = "quick-fire";
  panel.setAttribute("popover", "manual");
  const rect = anchor.getBoundingClientRect();
  panel.style.left = `${rect.left}px`;
  panel.style.top = `${rect.bottom + 6}px`;
  const submit = (event: Event): void => {
    event.preventDefault();
    void fire(panel.querySelector("textarea")!, onFired);
  };
  render(
    html`<form @submit=${submit}>
      <textarea
        rows="2"
        placeholder="What should get done?"
        aria-label=${FIRE_AND_FORGET}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === "Escape") close();
          else if (event.key === "Enter" && !event.shiftKey) submit(event);
        }}
      ></textarea>
      <div class="quick-fire-foot">
        <span class="quick-fire-note">Gets done without asking you. You hear back only if it's blocked.</span>
        <button class="send-btn fire-btn" type="submit" aria-label=${FIRE_AND_FORGET}>${icon(ChevronsUp, 16)}</button>
      </div>
    </form>`,
    panel,
  );
  document.body.appendChild(panel);
  panel.showPopover?.();
  open = panel;
  document.addEventListener("pointerdown", onOutside, true);
  panel.querySelector("textarea")!.focus();
}
