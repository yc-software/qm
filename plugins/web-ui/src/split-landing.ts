import { splitTheme, type DropTarget, type SplitEdge } from "./split-layout.ts";

export interface LandingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function halfBox(pane: LandingBox, edge: SplitEdge): LandingBox {
  const gap = splitTheme.gap;
  const width = (pane.width - gap) / 2;
  const height = (pane.height - gap) / 2;
  if (edge === "left") return { ...pane, width };
  if (edge === "right") return { ...pane, x: pane.x + width + gap, width };
  if (edge === "top") return { ...pane, height };
  return { ...pane, y: pane.y + height + gap, height };
}

function boxWithin(host: HTMLElement, el: Element, inset: number): LandingBox {
  const outer = host.getBoundingClientRect();
  const inner = el.getBoundingClientRect();
  return {
    x: inner.left - outer.left + inset,
    y: inner.top - outer.top + inset,
    width: inner.width - inset * 2,
    height: inner.height - inset * 2,
  };
}

export class SplitLanding {
  readonly element = document.createElement("div");
  private readonly title = document.createElement("span");
  private readonly verb = document.createElement("span");
  private readonly host: HTMLElement;
  private leaving: number | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.element.className = "split-landing";
    this.element.setAttribute("aria-hidden", "true");
    this.element.hidden = true;
    const label = document.createElement("div");
    label.className = "split-landing-label";
    this.title.className = "split-landing-title";
    this.verb.className = "split-landing-verb";
    label.append(this.title, this.verb);
    this.element.append(label);
    host.append(this.element);
  }

  show(tile: HTMLElement, target: DropTarget, title: string, verb: string): void {
    if (this.leaving !== null) window.clearTimeout(this.leaving);
    this.leaving = null;
    const strip = target === "tab" ? tile.querySelector(".dv-tabs-and-actions-container") : null;
    const splits = target !== "center" && target !== "tab";
    const inset = splits && this.host.classList.contains("single-pane") ? splitTheme.gap : 0;
    const whole = boxWithin(this.host, strip ?? tile, inset);
    const box = splits ? halfBox(whole, target) : whole;
    this.title.textContent = title;
    this.verb.textContent = verb;
    this.element.dataset.target = target;
    this.element.style.cssText = `left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px`;
    this.element.hidden = false;
  }

  leave(): void {
    this.leaving ??= window.setTimeout(() => this.hide(), 90);
  }

  hide(): void {
    if (this.leaving !== null) window.clearTimeout(this.leaving);
    this.leaving = null;
    this.element.hidden = true;
  }

  dispose(): void {
    this.hide();
    this.element.remove();
  }
}
