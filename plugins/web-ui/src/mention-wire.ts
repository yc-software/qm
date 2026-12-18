import { splitOnce, wireTokens } from "./slack-text.ts";

export function mentionToken(value: string, caret: number): { start: number; end: number; query: string } | null {
  let start = caret;
  while (start > 0 && /[\p{L}\p{N}_.-]/u.test(value[start - 1]!)) start--;
  if (value[start - 1] !== "@") return null;
  start--;
  if (start > 0 && !" \n\t([{\"'".includes(value[start - 1]!)) return null;
  return { start, end: caret, query: value.slice(start + 1, caret) };
}

function wireMentions(text: string): Array<{ at: number; end: number; principalId: string; label: string }> {
  return wireTokens(text).flatMap(({ at, end, inner }) => {
    if (!inner.startsWith("@")) return [];
    const [principalId, label] = splitOnce(inner.slice(1), "|");
    return principalId && !principalId.includes(" ") ? [{ at, end, principalId, label: label?.trim() ?? "" }] : [];
  });
}

export function plainMentions(
  text: string,
  name: (principalId: string, label: string) => string = (principalId, label) => label || principalId.split("@")[0]!,
): string {
  let out = "";
  let from = 0;
  for (const { at, end, principalId, label } of wireMentions(text)) {
    out += `${text.slice(from, at)}@${name(principalId, label)}`;
    from = end;
  }
  return out + text.slice(from);
}
