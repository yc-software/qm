import { html, nothing, render } from "lit";
import { UserPlus, Users } from "lucide";
import { icon } from "./icons";
import { avatarTpl } from "./ui";

interface MentionPerson {
  principalId: string;
  displayName: string;
  avatarUrl?: string;
}

const people = new Map<string, MentionPerson>();
let card: HTMLDivElement | null = null;
let anchor: Element | null = null;
let showTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let installed = false;

export function rememberMentionPeople(list: readonly MentionPerson[]): void {
  for (const person of list) people.set(person.displayName.toLowerCase(), person);
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("mousemove", onMove, { passive: true });
  document.addEventListener("keydown", hide, true);
  document.addEventListener("scroll", hide, { capture: true, passive: true });
}

function composerMentionAt(input: HTMLTextAreaElement, x: number, y: number): Element | null {
  const layer = input.parentElement?.querySelector(".composer-mention-layer");
  if (!layer || (layer as HTMLElement).hidden) return null;
  for (const span of layer.querySelectorAll(".composer-mention"))
    for (const box of span.getClientRects())
      if (x >= box.left - 2 && x <= box.right + 2 && y >= box.top && y <= box.bottom) return span;
  return null;
}

function onMove(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(".mention-card")) {
    clearTimeout(hideTimer);
    hideTimer = undefined;
    return;
  }
  const mention =
    target?.closest(".slack-mention") ??
    (target instanceof HTMLTextAreaElement && target.classList.contains("mentioning")
      ? composerMentionAt(target, event.clientX, event.clientY)
      : null);
  hover(mention);
}

function hover(mention: Element | null): void {
  if (mention && mention === anchor) {
    clearTimeout(hideTimer);
    hideTimer = undefined;
    return;
  }
  clearTimeout(showTimer);
  anchor?.classList.remove("hovered");
  anchor = mention;
  if (!mention) {
    if (card && hideTimer === undefined) hideTimer = setTimeout(hide, 200);
    return;
  }
  mention.classList.add("hovered");
  const person = people.get((mention.textContent ?? "").trim().replace(/^@/, "").toLowerCase());
  if (!person) return hide();
  clearTimeout(hideTimer);
  hideTimer = undefined;
  showTimer = setTimeout(() => show(person, mention), card ? 0 : 400);
}

function hide(): void {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  hideTimer = undefined;
  anchor?.classList.remove("hovered");
  anchor = null;
  card?.remove();
  card = null;
}

function show(person: MentionPerson, mention: Element): void {
  if (!mention.isConnected) return hide();
  card ??= document.body.appendChild(document.createElement("div"));
  card.className = "mention-card";
  card.setAttribute("role", "tooltip");
  const status = mention.getAttribute("data-status") ?? (mention.closest(".user-bubble") ? "In this chat" : "");
  const handle = person.principalId.includes("@") ? person.principalId.split("@")[0] : "";
  render(
    html`<div class="mention-card-head">
        ${avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl })}
        <strong dir="auto">${person.displayName}</strong>
      </div>
      ${handle ? html`<div class="mention-card-handle">${handle}</div>` : nothing}
      ${
        status
          ? html`<div class="mention-card-line">
              ${icon(status === "In this chat" ? Users : UserPlus, 16)}${status}
            </div>`
          : nothing
      }`,
    card,
  );
  const box = mention.getBoundingClientRect();
  const height = card.offsetHeight;
  const left = Math.max(8, Math.min(box.left - 12, window.innerWidth - card.offsetWidth - 8));
  const top = box.top - height - 8 >= 8 ? box.top - height - 8 : box.bottom + 8;
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}
