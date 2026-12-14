import { html, nothing, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { Bot, Check, MessageSquare, X } from "lucide";
import { botAvatarTpl } from "./bot-presence";
import type { PersonaView } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import { imeComposing } from "./composer-input";
import { setBotRouting } from "./core-bridge";
import { api } from "./core-fetch";
import { icon } from "./icons";
import { enterKeyTpl } from "./people-results";
import { personaById } from "./personas";
import { sessionsState } from "./sessions";
import { personasState } from "./shell-state";
import { hideTooltip, tip } from "./tooltip";
import { closeFormMenus, formMenuKeys, toggleFormMenu } from "./ui";

const TYPING_PAUSE_MS = 400;
const RECENT_BOTS = 3;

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

function lastUsed(): Map<string, number> {
  const used = new Map<string, number>();
  for (const session of sessionsState.list) {
    const at = session.lastActivityAt ?? session.createdAt;
    if (session.personaId && at > (used.get(session.personaId) ?? 0)) used.set(session.personaId, at);
  }
  return used;
}

function sections(query: string): [string, PersonaView[]][] {
  const used = lastUsed();
  const latest = (a: PersonaView, b: PersonaView): number => (used.get(b.id) ?? 0) - (used.get(a.id) ?? 0);
  const bots = personasState.list;
  if (query) {
    const name = (bot: PersonaView): string => ` ${bot.name.toLocaleLowerCase()}`;
    const midWord = (bot: PersonaView): number => (name(bot).includes(` ${query}`) ? 0 : 1);
    const found = bots.filter((bot) => name(bot).includes(query));
    return [["", found.sort((a, b) => midWord(a) - midWord(b) || latest(a, b))]];
  }
  const recent = bots
    .filter((bot) => used.has(bot.id))
    .sort(latest)
    .slice(0, RECENT_BOTS);
  const rest = bots.filter((bot) => !recent.includes(bot));
  return recent.length && rest.length
    ? [
        ["Recent", recent],
        ["Other bots", rest],
      ]
    : [["", [...recent, ...rest]]];
}

export function createBotRoute(redraw: () => void, closeOtherMenus: () => boolean, focusDraft: () => void): BotRoute {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = "";
  let query = "";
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

  function choose(botId: string | null, e: Event): void {
    const from = e.currentTarget as HTMLElement;
    const trigger = from.closest(".route-pick")?.querySelector<HTMLElement>(".route-bot");
    const suggested = chosen === undefined ? target() : null;
    declined = botId === null && suggested ? suggested.name : null;
    chosen = botId;
    stop();
    closeFormMenus();
    redraw();
    if (from.closest(".route-menu")) focusDraft();
    else if ((e as MouseEvent).detail === 0) trigger?.focus();
  }

  const needle = (): string => query.trim().toLocaleLowerCase();

  function shown(): (PersonaView | null)[] {
    const bots = sections(needle()).flatMap(([, group]) => group);
    return needle() ? bots : [...bots, null];
  }

  function menuList(top: PersonaView | null | undefined): TemplateResult {
    const groups = sections(needle());
    if (needle() && !groups[0]?.[1].length) return html`<div class="loadout-empty">No bots found</div>`;
    return html`${groups.map(
      ([label, bots]) =>
        html`${label ? html`<div class="route-menu-head" role="presentation">${label}</div>` : nothing}${bots.map(
          (bot) => option(bot, bot === top),
        )}`,
    )}${
      needle()
        ? nothing
        : html`${personasState.list.length ? html`<div class="route-menu-sep" role="separator"></div>` : nothing}${option(
            null,
            top === null,
          )}`
    }`;
  }

  function opening(): void {
    const searched = query !== "";
    query = "";
    if (closeOtherMenus() || searched) redraw();
  }

  function keys(e: KeyboardEvent): void {
    formMenuKeys(e, opening);
  }

  function search(): TemplateResult {
    return html`<label class="loadout-search"
      ><span class="sr-only">Search bots</span
      ><input
        type="search"
        placeholder="Search bots…"
        .value=${live(query)}
        @input=${(e: InputEvent) => {
          query = (e.currentTarget as HTMLInputElement).value;
          redraw();
        }}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key !== "Enter" || imeComposing(e)) return;
          e.preventDefault();
          const [top] = shown();
          if (top !== undefined) choose(top?.id ?? null, e);
        }}
    /></label>`;
  }

  function option(bot: PersonaView | null, top: boolean): TemplateResult {
    const active = (bot?.id ?? null) === (target()?.id ?? null);
    return html`<button
      class="menu-option ${active ? "active" : ""}"
      type="button"
      role="menuitemradio"
      aria-checked=${active ? "true" : "false"}
      @mousedown=${keepFocus}
      @click=${(e: Event) => choose(bot?.id ?? null, e)}
    >
      <span class="route-menu-icon" aria-hidden="true">${bot ? botAvatarTpl(bot, 20) : icon(MessageSquare, 15)}</span>
      <span class="menu-option-copy"
        ><span class="menu-option-label" dir="auto">${bot ? bot.name : "No bot"}</span></span
      >
      ${top ? enterKeyTpl : nothing} ${active ? icon(Check, 15) : nothing}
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
      return html`<div class="route-pick form-menu-control" data-align="right" @keydown=${keys}>
        <button
          class="route-bot"
          type="button"
          data-picked=${bot ? "true" : "false"}
          aria-label=${label}
          aria-haspopup="menu"
          aria-expanded="false"
          ${tip(bot ? "" : label)}
          @mousedown=${keepFocus}
          @click=${(e: Event) => {
            hideTooltip();
            opening();
            toggleFormMenu(e);
            (e.currentTarget as HTMLElement)
              .closest(".route-pick")
              ?.querySelector<HTMLInputElement>(".route-menu:not([hidden]) input")
              ?.focus();
          }}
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
        <div class="menu-popover route-menu" role="menu" hidden>
          <div class="route-menu-head" role="presentation">Send to</div>
          ${search()} ${menuList(shown()[0])}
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
