import { html, nothing, type TemplateResult } from "lit";
import { Bot, Check, MessageSquare, X } from "lucide";
import { botAvatarTpl } from "./bot-presence";
import type { PersonaView } from "./bot-types";
import { icon } from "./icons";
import { personaById } from "./personas";
import { personasState } from "./shell-state";
import { hideTooltip, tip } from "./tooltip";
import { closeFormMenus, formMenuKeys, toggleFormMenu } from "./ui";

interface BotRoute {
  target(): PersonaView | null;
  button(): TemplateResult;
  notice(): TemplateResult | typeof nothing;
  reset(): void;
  choice(): string | null | undefined;
  restore(choice: string | null | undefined): void;
}

const keepFocus = (e: Event): void => e.preventDefault();

export function createBotRoute(redraw: () => void, closeOtherMenus: () => boolean): BotRoute {
  let chosen: string | null | undefined;
  const target = (): PersonaView | null => personaById(chosen ?? undefined) ?? null;

  function choose(botId: string | null, e: Event): void {
    const trigger = (e.currentTarget as HTMLElement).closest(".route-pick")?.querySelector<HTMLElement>(".route-bot");
    chosen = botId;
    closeFormMenus();
    redraw();
    if ((e as MouseEvent).detail === 0) trigger?.focus();
  }

  function keys(e: KeyboardEvent): void {
    formMenuKeys(e, () => {
      if (closeOtherMenus()) redraw();
    });
  }

  function option(bot: PersonaView | null): TemplateResult {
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
      ${active ? icon(Check, 15) : nothing}
    </button>`;
  }

  return {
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
            if (closeOtherMenus()) redraw();
            toggleFormMenu(e);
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
          ${option(null)} ${personasState.list.map(option)}
        </div>
      </div>`;
    },
    notice() {
      const bot = target();
      return bot ? html`<div class="route-note">Sending to ${bot.name}.</div>` : nothing;
    },
    reset() {
      chosen = undefined;
    },
    choice: () => chosen,
    restore(choice) {
      if (chosen === undefined) chosen = choice;
    },
  };
}
