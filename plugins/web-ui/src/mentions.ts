import { mentions } from "./mention-wire";

const HOSTS = ".feed-text, .feed-chat .pin-content, .feed-chat .assistant-body";
const SKIP = "code, pre, a, button, details, .feed-mention";
const SHOW_TEXT = 4;

export function decorateMentions(root: ParentNode | null, names: readonly string[]): void {
  const known = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (!root || !known.length) return;
  for (const host of root.querySelectorAll<HTMLElement>(HOSTS)) {
    const walker = host.ownerDocument.createTreeWalker(host, SHOW_TEXT);
    const found: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      if (text.data.includes("@") && !text.parentElement?.closest(SKIP)) found.push(text);
    }
    for (const text of found) {
      let rest = text;
      let consumed = 0;
      for (const { at, label } of mentions(text.data, known)) {
        const mention = at > consumed ? rest.splitText(at - consumed) : rest;
        rest = mention.splitText(label.length + 1);
        consumed = at + label.length + 1;
        const chip = host.ownerDocument.createElement("span");
        chip.className = "feed-mention";
        mention.replaceWith(chip);
        chip.append(mention);
      }
    }
  }
}
