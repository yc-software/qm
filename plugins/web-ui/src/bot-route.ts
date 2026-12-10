import { html, nothing, type TemplateResult } from "lit";
import { Bot, Check, MessageSquare, X } from "lucide";
import { botAvatarTpl } from "./bot-presence";
import type { PersonaView } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import { imeComposing } from "./composer-input";
import { setBotRouting } from "./core-bridge";
import { api } from "./core-fetch";
import { icon } from "./icons";
import { personaById } from "./personas";
import { matchText } from "./search-match";
import { personasState } from "./shell-state";
import { hideTooltip, tip } from "./tooltip";
import { closeFormMenus, toggleFormMenu } from "./ui";
import { isTouch } from "./viewport";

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

export function createBotRoute(
  redraw: () => void,
  closeOtherMenus: () => boolean,
  focusComposer: () => void,
): BotRoute {
  const listId = `route-menu-${++routeMenus}`;
  let query = "";
  let highlighted = 0;
  let opener: Element | null = null;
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
    control.querySelector(".menu-option.active")?.scrollIntoView({ block: "nearest" });

  function matches(): Array<PersonaView | null> {
    return [null, ...personasState.list]
      .flatMap((bot) => {
        const match = matchText(bot?.name ?? NO_BOT, query);
        return match ? [{ bot, score: match.score }] : [];
      })
      .sort((a, b) => b.score - a.score)
      .map(({ bot }) => bot);
  }

  function choose(botId: string | null, e: Event): void {
    const within = controlOf(e)?.contains(document.activeElement);
    const suggested = chosen === undefined ? target() : null;
    declined = botId === null && suggested ? suggested.name : null;
    chosen = botId;
    stop();
    closeFormMenus();
    redraw();
    if (within) focusComposer();
  }

  function close(): void {
    closeFormMenus();
    const back = opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : null;
    opener = null;
    if (back) back.focus();
    else focusComposer();
  }

  function toggle(e: Event): void {
    hideTooltip();
    const control = controlOf(e);
    if (!control) return;
    if (control.classList.contains("open")) return close();
    const filter = control.querySelector<HTMLInputElement>(".route-filter input");
    opener = document.activeElement;
    query = "";
    if (filter) filter.value = "";
    highlighted = Math.max(
      0,
      matches().findIndex((bot) => (bot?.id ?? null) === (target()?.id ?? null)),
    );
    closeOtherMenus();
    redraw();
    toggleFormMenu(e);
    if (!isTouch()) filter?.focus();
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
    const control = e.currentTarget as HTMLElement;
    const arrow = e.key === "ArrowDown" || e.key === "ArrowUp";
    if (!control.classList.contains("open")) {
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
    const shown = matches();
    const at = Math.min(highlighted, shown.length - 1);
    if (e.key === "Enter") {
      e.preventDefault();
      const bot = shown[at];
      if (bot !== undefined && !imeComposing(e)) choose(bot?.id ?? null, e);
      return;
    }
    if (!arrow) return;
    e.preventDefault();
    if (!shown.length) return;
    highlighted = (at + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
    redraw();
    reveal(control);
  }

  function option(bot: PersonaView | null, index: number, active: boolean): TemplateResult {
    const picked = (bot?.id ?? null) === (target()?.id ?? null);
    return html`<button
      class="menu-option ${active ? "active" : ""}"
      id=${`${listId}-${index}`}
      type="button"
      role="option"
      tabindex="-1"
      aria-selected=${active ? "true" : "false"}
      aria-current=${picked ? "true" : nothing}
      @mousedown=${keepFocus}
      @pointermove=${() => hover(index)}
      @click=${(e: Event) => choose(bot?.id ?? null, e)}
    >
      <span class="route-menu-icon" aria-hidden="true">${bot ? botAvatarTpl(bot, 20) : icon(MessageSquare, 15)}</span>
      <span class="menu-option-copy"><span class="menu-option-label" dir="auto">${bot ? bot.name : NO_BOT}</span></span>
      ${picked ? icon(Check, 15) : nothing}
    </button>`;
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
                @click=${(e: Event) => choose(null, e)}
              >
                ${icon(X, 10)}
              </button>`
            : nothing
        }
        <div class="menu-popover route-menu" hidden>
          <div id=${listId} role="listbox" aria-label="Send to">
            ${
              shown.length
                ? shown.map((entry, index) => option(entry, index, index === at))
                : html`<div class="loadout-empty">No bots match “${query.trim()}”.</div>`
            }
          </div>
          <label class="route-filter">
            <span class="sr-only">Send to</span>
            <input
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls=${listId}
              aria-autocomplete="list"
              aria-activedescendant=${shown.length ? `${listId}-${at}` : nothing}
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
