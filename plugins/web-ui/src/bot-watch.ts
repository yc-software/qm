import { swallow } from "../../chassis/src/errors";
import type { BotCron } from "./bot-presence";
import { cronNextFire } from "./cron-format";
import { appState } from "./shell-state";

const PRESENCE_REFRESH_TICKS = 8;
let presenceTimer: ReturnType<typeof setInterval> | undefined;
let presence: {
  key: () => string;
  last: string;
  redraw: () => void;
  refresh: () => Promise<void>;
  crons: () => readonly BotCron[];
  tree: (threadRef: string) => void;
} | null = null;
let presenceTicks = 0;
let presenceRefreshing = false;

function cronDue(crons: readonly BotCron[], now = Date.now()): boolean {
  return crons.some((cron) => {
    const at = cronNextFire(cron);
    return at !== null && at <= now;
  });
}

export function watchBots(
  key: () => string,
  redraw: () => void,
  refresh: () => Promise<void>,
  crons: () => readonly BotCron[],
  tree: (threadRef: string) => void = () => {},
): void {
  presence = { key, last: key(), redraw, refresh, crons, tree };
  presenceTimer ??= setInterval(() => {
    const watched = presence;
    if (appState.currentView !== "personas" || !watched) {
      clearInterval(presenceTimer);
      presenceTimer = undefined;
      presence = null;
      return;
    }
    if (
      ++presenceTicks % PRESENCE_REFRESH_TICKS === 0 &&
      !presenceRefreshing &&
      cronDue(watched.crons()) &&
      document.visibilityState === "visible"
    ) {
      presenceRefreshing = true;
      void watched
        .refresh()
        .catch((e: unknown) => swallow("web-ui: refresh bot presence", e))
        .finally(() => {
          presenceRefreshing = false;
        });
    }
    const next = watched.key();
    if (next === watched.last) return;
    watched.last = next;
    watched.redraw();
  }, 1000);
}

export function redrawBots(): void {
  if (!presence || appState.currentView !== "personas") return;
  presence.last = presence.key();
  presence.redraw();
}

export function botTreeChanged(threadRef: string): void {
  if (appState.currentView === "personas") presence?.tree(threadRef);
}

export function stopWatchingBots(): void {
  presence = null;
}
