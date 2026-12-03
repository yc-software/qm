import { html, nothing, type TemplateResult } from "lit";
import { X } from "lucide";
import { botAvatarTpl } from "./bot-presence";
import type { PersonaView } from "./bot-types";
import { reportHandledError } from "./browser-errors";
import { api, setBotRouting } from "./core-bridge";
import { icon } from "./icons";
import { personaById } from "./personas";

const TYPING_PAUSE_MS = 400;

interface BotRoute {
  consider(draft: string, eligible: boolean): boolean;
  target(): PersonaView | null;
  button(): TemplateResult | typeof nothing;
  notice(): TemplateResult | typeof nothing;
  reset(): void;
}

const botLabel = (name: string): string => (name.trim().toLowerCase().endsWith("bot") ? name : `${name} Bot`);

const keepFocus = (e: Event): void => e.preventDefault();

export function createBotRoute(redraw: () => void): BotRoute {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = "";
  let request = 0;
  let nominated: string | null = null;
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

  const target = (): PersonaView | null => personaById(nominated ?? undefined) ?? null;

  function decline(): void {
    declined = target()?.name ?? null;
    stop();
    redraw();
  }

  function switchOff(): void {
    setBotRouting(false);
    switchedOff = true;
    redraw();
  }

  return {
    consider(draft, eligible) {
      const text = draft.trim();
      if (!eligible || !text || declined !== null) return stop();
      if (text === asked) return false;
      asked = text;
      const mine = cancel();
      timer = setTimeout(() => void ask(text, mine), TYPING_PAUSE_MS);
      return false;
    },
    target,
    button() {
      const bot = target();
      if (!bot) return nothing;
      return html`<button
        class="route-bot"
        type="button"
        aria-label=${`Start a plain session instead of sending to ${botLabel(bot.name)}`}
        @mousedown=${keepFocus}
        @click=${decline}
      >
        ${botAvatarTpl(bot, 34)}<span class="route-bot-x" aria-hidden="true">${icon(X, 10)}</span>
      </button>`;
    },
    notice() {
      if (switchedOff)
        return html`<div class="route-note">Bot suggestions are off. Turn them back on in Settings.</div>`;
      const bot = target();
      if (bot)
        return html`<div class="route-note">
          Sending direct to your ${botLabel(bot.name)}. Click X to start a plain session instead.
        </div>`;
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
      declined = null;
      switchedOff = false;
    },
  };
}
