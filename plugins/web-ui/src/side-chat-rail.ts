export type PassageLine = { left: number; right: number; top: number; bottom: number };

export function inRail(element: Element): boolean {
  const host = element.closest(".side-chat-markers");
  return host !== null && getComputedStyle(host).containerName === "side-notes";
}

export function passageLines(range: Range): PassageLine[] {
  const lines: PassageLine[] = [];
  for (const rect of Array.from(range.getClientRects?.() ?? [])) {
    if (!rect.width || !rect.height) continue;
    const line = lines.find(
      (line) => Math.abs(line.top - rect.top) < 3 && rect.left <= line.right + 2 && rect.right >= line.left - 2,
    );
    if (line) {
      line.left = Math.min(line.left, rect.left);
      line.right = Math.max(line.right, rect.right);
      line.bottom = Math.max(line.bottom, rect.bottom);
    } else lines.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
  }
  return lines;
}

function put(card: HTMLElement, name: string, value: number) {
  const text = `${value}px`;
  if (card.style.getPropertyValue(name) !== text) card.style.setProperty(name, text);
}

export function placeCards(
  host: HTMLElement,
  origin: DOMRect,
  shapes: readonly { id: string; line: PassageLine }[],
  above: number,
  ahead: ReadonlySet<string>,
) {
  const rail = inRail(host);
  const floor = rail ? above - origin.top : 0;
  let nextCardTop = 0;
  let reach = Number.NEGATIVE_INFINITY;
  let draftSlot = 0;
  const gap = Number.parseFloat(getComputedStyle(host).rowGap) || 0;
  const cards = Array.from(
    host.querySelectorAll<HTMLElement>(":scope > .side-chat-card, :scope > .side-chat-panel"),
    (card) => {
      const passage = shapes.filter(({ id }) => id === (card.dataset.sideChatId ?? "")).map(({ line }) => line);
      const top = passage[0]?.top ?? origin.top;
      return {
        card,
        top,
        bottom: passage.length ? Math.max(...passage.map((line) => line.bottom)) : top,
        height: card.getBoundingClientRect().height,
        marginBottom: Number.parseFloat(getComputedStyle(card).marginBottom) || 0,
      };
    },
  );
  for (const { card, top, bottom, height, marginBottom } of cards) {
    const id = card.dataset.sideChatId ?? "";
    const floating = rail && !id;
    const line = Math.max(top - origin.top, floor);
    const offset = floating ? Math.max(line, draftSlot) : Math.max(0, line - nextCardTop);
    put(card, "--side-chat-offset", offset);
    put(card, "--side-chat-span", Math.round(bottom - top));
    const start = floating ? offset : nextCardTop + offset;
    const panel = card.querySelector(":scope > .side-chat-panel")?.getBoundingClientRect().height ?? 0;
    const lifted = floating ? height : panel;
    let lift = origin.top + start - 14;
    if (rail) {
      const beside = origin.width >= 240;
      const room = origin.right - 14 - (host.parentElement?.getBoundingClientRect().left ?? 0);
      const width = Math.round(beside ? origin.width : Math.min(320, room));
      lift = Math.round(beside ? lift : bottom + 8);
      const left = Math.round(beside ? origin.left : origin.right - 14 - width);
      put(card, "--side-chat-pop-x", left - origin.left - (floating ? 0 : card.clientLeft));
      put(card, "--side-chat-pop-w", width);
      put(card, "--side-chat-pop-y", lift - origin.top - (floating ? 0 : start + card.clientTop));
    }
    reach = Math.max(reach, rail && lifted ? lift + lifted : origin.top + start + Math.max(height, panel));
    if (floating) continue;
    nextCardTop = start + height + (rail ? 0 : marginBottom) + gap;
    if (ahead.has(id)) draftSlot = nextCardTop;
  }
  return { bottom: Math.max(above, rail ? origin.top + nextCardTop : origin.bottom), reach };
}

export function reserveBelow(stack: HTMLElement, bottom: number) {
  const added = Number.parseFloat(stack.style.getPropertyValue("--side-chat-overhang")) || 0;
  const overhang = `${Math.max(0, Math.ceil(bottom - (stack.getBoundingClientRect().bottom - added)))}px`;
  if (stack.style.getPropertyValue("--side-chat-overhang") !== overhang)
    stack.style.setProperty("--side-chat-overhang", overhang);
}

export function fitPanel(panel: HTMLElement): HTMLElement | undefined {
  const outer = panel.closest(".side-chat-markers")?.closest<HTMLElement>(".chat-scroll");
  const dock = outer?.parentElement?.querySelector<HTMLElement>(":scope > .chat-bottom-dock");
  const floor = ((dock ?? outer)?.getBoundingClientRect()[dock ? "top" : "bottom"] ?? window.innerHeight) - 12;
  panel.style.setProperty("--side-chat-room", `${Math.round(floor - panel.getBoundingClientRect().top)}px`);
  const scroll = panel.querySelector<HTMLElement>(".chat-scroll");
  const question = scroll ? [...scroll.querySelectorAll<HTMLElement>(".user-row")].at(-1) : undefined;
  const overflowing = scroll && question && scroll.scrollHeight > scroll.clientHeight + 1;
  if (overflowing) scroll.scrollTop += question.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 14;
  const hidden = panel.getBoundingClientRect().bottom - floor;
  if (outer && hidden > 1) outer.scrollBy({ top: hidden, behavior: "smooth" });
  return overflowing ? question : undefined;
}
