import { html, nothing, render } from "lit";
import { UserPlus, Users } from "lucide";
import { icon } from "./icons";
import { avatarTpl } from "./ui";
import { mentionName as wireMentionName } from "./mention-wire";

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
let pointer = { x: 0, y: 0 };

export function rememberMentionPeople(list: readonly MentionPerson[]): void {
  for (const person of list) people.set(person.principalId, person);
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
  pointer = { x: event.clientX, y: event.clientY };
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
  const id = mention.getAttribute("data-id");
  const person = id ? (people.get(id) ?? { principalId: id, displayName: mentionName(id, "") }) : undefined;
  if (!person) return hide();
  clearTimeout(hideTimer);
  hideTimer = undefined;
  showTimer = setTimeout(() => show(person, mention), card ? 0 : 400);
}

export function mentionName(principalId: string, label: string): string {
  return people.get(principalId)?.displayName || wireMentionName(principalId, label);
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

function show(person: MentionPerson, shown: Element): void {
  const mention = shown.isConnected
    ? shown
    : document
        .elementFromPoint(pointer.x, pointer.y)
        ?.closest(`.slack-mention[data-id="${CSS.escape(person.principalId)}"]`);
  if (!mention) return hide();
  if (mention !== anchor) {
    anchor = mention;
    mention.classList.add("hovered");
  }
  card ??= document.body.appendChild(document.createElement("div"));
  card.className = "mention-card";
  card.setAttribute("role", "tooltip");
  const inChat = mention.getAttribute("data-in-chat");
  const handle = person.principalId.includes("@") ? person.principalId.split("@")[0] : "";
  render(
    html`<div class="mention-card-head">
        ${avatarTpl({ key: person.principalId, name: person.displayName, avatarUrl: person.avatarUrl })}
        <strong dir="auto">${person.displayName}</strong>
      </div>
      ${handle ? html`<div class="mention-card-handle">${handle}</div>` : nothing}
      ${
        inChat === null
          ? nothing
          : html`<div class="mention-card-line">
              ${inChat === "true" ? html`${icon(Users, 16)}In this chat` : html`${icon(UserPlus, 16)}Not in this chat`}
            </div>`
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
