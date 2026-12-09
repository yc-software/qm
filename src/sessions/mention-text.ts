import { personKey, samePerson } from "../directory/person.ts";

interface Mention {
  at: number;
  end: number;
  principalId: string;
  label: string;
}

function* mentions(text: string): Generator<Mention> {
  for (let at = text.indexOf("<@"); at >= 0; at = text.indexOf("<@", at + 1)) {
    const close = text.indexOf(">", at);
    if (close < 0) return;
    const inner = text.slice(at + 2, close);
    const bar = inner.indexOf("|");
    const principalId = bar < 0 ? inner : inner.slice(0, bar);
    const label = bar < 0 ? "" : inner.slice(bar + 1).trim();
    if (!principalId || [...inner].some((char) => char === "<" || char === "\n") || principalId.includes(" ")) continue;
    yield { at, end: close + 1, principalId, label };
    at = close;
  }
}

export function plainMentions(text: string): string {
  let out = "";
  let from = 0;
  for (const { at, end, principalId, label } of mentions(text)) {
    out += `${text.slice(from, at)}@${label || principalId.split("@")[0]}`;
    from = end;
  }
  return out + text.slice(from);
}

export const mentionedPeople = (text: string, author: string | null | undefined): string[] => [
  ...new Set(
    [...mentions(text)].flatMap(({ principalId }) => (samePerson(principalId, author) ? [] : [personKey(principalId)])),
  ),
];
