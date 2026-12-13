import { html, nothing, type TemplateResult } from "lit";
import { Bot, Check, MessageSquare, X } from "lucide";
import { botAvatarTpl } from "./bot-presence";
import type { PersonaView } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import { imeComposing } from "./composer-input";
import { setBotRouting } from "./core-bridge";
import { restoreDialogFocus } from "./dialog-focus";
import { api } from "./core-fetch";
import { icon } from "./icons";
import { optionRowTpl } from "./people-results";
import { personaById } from "./personas";
import { rankMatches } from "./search-match";
import { personasState } from "./shell-state";
import { hideTooltip, tip } from "./tooltip";
import { closeFormMenus, toggleFormMenu } from "./ui";

const TYPING_PAUSE_MS = 400;
const NO_BOT = "No bot";

let routeMenus = 0;

interface BotRoute {
  consider(draft: string, eligible: boolean): boolean;
  target(): PersonaView | null;
  button(): TemplateResult;
  notice(): TemplateResult | typeof nothing;
  reset(): void;
  choice(): BotChoice;
  restore(choice: BotChoice): void;
}

interface BotChoice {
  asked: string;
  nominated: string | null;
  chosen: string | null | undefined;
  declined: string | null;
}

const keepFocus = (e: Event): void => e.preventDefault();

export function createBotRoute(redraw: () => void, closeOtherMenus: () => void): BotRoute {
  const listId = `route-menu-${++routeMenus}`;
  const optionId = (bot: PersonaView | null): string => `${listId}-${bot?.id ?? "none"}`;
  let query = "";
  let highlighted = 0;
  let opener: HTMLElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = "";
  let request = 0;
  let nominated: string | null = null;
  let chosen: string | null | undefined;
  let declined: string | null = null;
  let switchedOff = false;
  let inflight: AbortController | undefined;

  function cancel(): number {
    clearTimeout(timer);
    inflight?.abort();
    inflight = undefined;
    return ++request;
  }

  function stop(): boolean {
    cancel();
    asked = "";
    const had = nominated !== null;
    nominated = null;
    return had;
  }

  async function ask(draft: string, mine: number): Promise<void> {
    let picked: string | null = null;
    const controller = new AbortController();
    inflight = controller;
    try {
      const out = await api<{ personaId: string | null }>("/api/personas/route", {
        method: "POST",
        body: JSON.stringify({ draft }),
        signal: controller.signal,
      });
      picked = out.personaId;
    } catch (error) {
      if (controller.signal.aborted) return;
      reportHandledError("bot_route", error);
    }
    if (mine !== request) return;
    const next = picked && personaById(picked) ? picked : null;
    if (next === nominated) return;
    nominated = next;
    redraw();
  }

  const target = (): PersonaView | null =>
    personaById((chosen === undefined ? nominated : chosen) ?? undefined) ?? null;

  const controlOf = (e: Event): HTMLElement | null => (e.currentTarget as HTMLElement).closest(".route-pick");

  const reveal = (control: HTMLElement): void =>
    control.querySelector(".slash-option.active")?.scrollIntoView({ block: "nearest" });

  const matches = (): Array<PersonaView | null> =>
    rankMatches([null, ...personasState.list], (bot) => bot?.name ?? NO_BOT, query).map(({ item }) => item);

  function heldFocus(): HTMLElement | null {
    const control = document.getElementById(listId)?.closest<HTMLElement>(".route-pick");
    return control?.contains(document.activeElement) ? control : null;
  }

  const messageBox = (control: HTMLElement): HTMLElement | null | undefined =>
    control.closest(".composer-wrap")?.querySelector<HTMLElement>(".composer-input");

  function choose(botId: string | null): void {
    const held = heldFocus();
    const suggested = chosen === undefined ? target() : null;
    declined = botId === null && suggested ? suggested.name : null;
    chosen = botId;
    stop();
    closeFormMenus();
    redraw();
    if (held) messageBox(held)?.focus();
  }

  function close(): void {
    const held = heldFocus();
    closeFormMenus();
    if (held) restoreDialogFocus(opener, () => messageBox(held));
  }

  function toggle(e: Event): void {
    hideTooltip();
    const control = controlOf(e);
    if (!control) return;
    if (control.classList.contains("open")) return close();
    const filter = control.querySelector<HTMLInputElement>(".route-filter input");
    const focused = document.activeElement;
    opener = focused instanceof HTMLElement && control.closest(".composer-wrap")?.contains(focused) ? focused : null;
    query = "";
    if (filter) filter.value = "";
    const picked = target()?.id ?? null;
    highlighted = Math.max(
      0,
      matches().findIndex((bot) => (bot?.id ?? null) === picked),
    );
    closeOtherMenus();
    redraw();
    toggleFormMenu(e);
    filter?.focus({ preventScroll: true });
    reveal(control);
  }

  function narrow(e: Event): void {
    query = (e.currentTarget as HTMLInputElement).value;
    highlighted = 0;
    redraw();
    const control = controlOf(e);
    if (control) reveal(control);
  }

  function hover(index: number): void {
    if (index === highlighted) return;
    highlighted = index;
    redraw();
  }

  function keys(e: KeyboardEvent): void {
    if (imeComposing(e)) return;
    const control = e.currentTarget as HTMLElement;
    const open = control.classList.contains("open");
    const arrow = e.key === "ArrowDown" || e.key === "ArrowUp";
    if (e.key === "Enter" && (e.target as HTMLElement).matches("input")) {
      e.preventDefault();
      if (open) control.querySelector<HTMLElement>(".slash-option.active")?.click();
      return;
    }
    if (!open) {
      if (!arrow) return;
      e.preventDefault();
      return toggle(e);
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return close();
    }
    if (e.key === "Tab") return void closeFormMenus();
    if (!arrow) return;
    e.preventDefault();
    const count = control.querySelectorAll(".slash-option").length;
    if (!count) return;
    highlighted = (Math.min(highlighted, count - 1) + (e.key === "ArrowDown" ? 1 : count - 1)) % count;
    redraw();
    reveal(control);
  }

  function switchOff(): void {
    setBotRouting(false);
    switchedOff = true;
    redraw();
  }

  return {
    consider(draft, eligible) {
      const text = draft.trim();
      if (chosen && !personaById(chosen)) chosen = undefined;
      if (!eligible || !text || chosen !== undefined) return stop();
      if (text === asked) return false;
      asked = text;
      const mine = cancel();
      timer = setTimeout(() => void ask(text, mine), TYPING_PAUSE_MS);
      return false;
    },
    target,
    button() {
      const bot = target();
      const label = bot ? `Sending to ${bot.name}. Choose another bot` : "Send to a bot";
      const shown = matches();
      const at = Math.min(highlighted, shown.length - 1);
      return html`<div class="route-pick form-menu-control" data-align="right" @keydown=${keys}>
        <button
          class="route-bot"
          type="button"
          data-picked=${bot ? "true" : "false"}
          aria-label=${label}
          aria-haspopup="listbox"
          aria-expanded="false"
          ${tip(bot ? "" : label)}
          @mousedown=${keepFocus}
          @click=${toggle}
        >
          ${bot ? botAvatarTpl(bot, 34) : icon(Bot, 17)}
        </button>
        ${
          bot
            ? html`<button
                class="route-bot-x"
                type="button"
                aria-label=${`Start a plain session instead of sending to ${bot.name}`}
                @mousedown=${keepFocus}
                @click=${() => choose(null)}
              >
                ${icon(X, 10)}
              </button>`
            : nothing
        }
        <div class="menu-popover route-menu" hidden>
          <div id=${listId} role="listbox" aria-label="Send to">
            ${shown.map((entry, index) => {
              const current = (entry?.id ?? null) === (bot?.id ?? null);
              return optionRowTpl({
                id: optionId(entry),
                active: index === at,
                lead: entry ? botAvatarTpl(entry, 20) : icon(MessageSquare, 15),
                label: entry?.name ?? NO_BOT,
                current,
                end: current ? icon(Check, 15) : undefined,
                hover: () => hover(index),
                pick: () => choose(entry?.id ?? null),
              });
            })}
          </div>
          ${shown.length ? nothing : html`<div class="slash-empty" role="status">No bots match “${query.trim()}”.</div>`}
          <label class="route-filter">
            <span class="sr-only">Send to</span>
            <input
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls=${listId}
              aria-autocomplete="list"
              aria-activedescendant=${shown.length ? optionId(shown[at] ?? null) : nothing}
              placeholder="Send to…"
              autocomplete="off"
              spellcheck="false"
              @input=${narrow}
            />
          </label>
        </div>
      </div>`;
    },
    notice() {
      const bot = target();
      if (bot) {
        const undo = chosen === undefined ? " Click X to start a plain session instead." : "";
        return html`<div class="route-note">Sending to ${bot.name}.${undo}</div>`;
      }
      if (switchedOff)
        return html`<div class="route-note">Bot suggestions are off. Turn them back on in Settings.</div>`;
      if (declined === null) return nothing;
      return html`<div class="route-note">
        <span>Not sending to ${declined}.</span>
        <button class="link-button" type="button" @mousedown=${keepFocus} @click=${switchOff}>
          Stop suggesting bots
        </button>
      </div>`;
    },
    reset() {
      stop();
      chosen = undefined;
      declined = null;
      switchedOff = false;
    },
    choice: () => ({ asked, nominated, chosen, declined }),
    restore(choice) {
      if (chosen !== undefined || declined !== null) return;
      if (!choice.nominated && choice.chosen === undefined && choice.declined === null) return;
      cancel();
      ({ asked, nominated, chosen, declined } = choice);
    },
  };
}
