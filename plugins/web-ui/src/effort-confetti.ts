import { effortLevelsForModel } from "./composer-loadout.ts";

const CONFETTI = ["#e8843a", "#e45d79", "#a78bfa", "#60a5fa", "#5cc074", "#f6cc46"];
const EMBERS = ["#ff8a3d", "#ffb347", "#ff5e3a", "#ffd166"];
let activeBurst: HTMLElement | null = null;
let activeAnchor: Element | null = null;

function isHighestEffort(level: string): boolean {
  const levels = effortLevelsForModel();
  return levels.length > 1 && levels.at(-1)?.value === level;
}

export function burstEffortConfetti(event: Event, level: string): void {
  if (!isHighestEffort(level)) return;
  const target = event.currentTarget as HTMLElement | null;
  if (target)
    burstFrom(target.querySelector<HTMLElement>(".effort-peak") ?? target, CONFETTI, () => 16 + Math.random() * 18);
}

export function burstEmbers(anchor: HTMLElement | null): void {
  if (anchor) burstFrom(anchor, EMBERS, () => -(70 + Math.random() * 60), "effort-confetti embers");
}

function burstFrom(
  anchor: HTMLElement,
  colors: readonly string[],
  landing: () => number,
  className = "effort-confetti",
): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!anchor.isConnected || typeof anchor.animate !== "function") return;
  if (activeBurst && activeAnchor === anchor) return;
  const rect = anchor.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  activeBurst?.getAnimations({ subtree: true }).forEach((animation) => animation.cancel());
  activeBurst?.remove();
  const burst = document.createElement("div");
  burst.className = className;
  burst.setAttribute("aria-hidden", "true");
  burst.setAttribute("popover", "manual");
  burst.style.left = `${rect.left + rect.width / 2}px`;
  burst.style.top = `${rect.top + rect.height / 2}px`;
  document.body.appendChild(burst);
  burst.showPopover?.();
  activeBurst = burst;
  activeAnchor = anchor;
  const animations: Promise<Animation>[] = [];
  for (let index = 0; index < 14; index++) {
    const piece = document.createElement("span");
    piece.style.backgroundColor = colors[index % colors.length]!;
    burst.appendChild(piece);
    const x = (index - 6.5) * 8 + Math.random() * 10 - 5;
    const rise = 24 + Math.random() * 26;
    const spin = (index % 2 ? 1 : -1) * (100 + Math.random() * 150);
    animations.push(
      piece.animate(
        [
          { transform: "translate(-50%, -50%) scale(0.4) rotate(0deg)", opacity: 0 },
          {
            transform: `translate(${x * 0.6}px, ${-rise}px) scale(1) rotate(${spin * 0.5}deg)`,
            opacity: 1,
            offset: 0.4,
          },
          { transform: `translate(${x}px, ${landing()}px) scale(0.6) rotate(${spin}deg)`, opacity: 0 },
        ],
        { duration: 620 + Math.random() * 140, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)", fill: "forwards" },
      ).finished,
    );
  }
  void Promise.allSettled(animations).then(() => {
    burst.remove();
    if (activeBurst === burst) {
      activeBurst = null;
      activeAnchor = null;
    }
  });
}
