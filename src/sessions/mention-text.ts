export function plainMentions(text: string): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf("<@"); at >= 0; at = text.indexOf("<@", at + 1)) {
    const close = text.indexOf(">", at);
    if (close < 0) break;
    const inner = text.slice(at + 2, close);
    const bar = inner.indexOf("|");
    const principalId = bar < 0 ? inner : inner.slice(0, bar);
    const label = bar < 0 ? "" : inner.slice(bar + 1).trim();
    if (!principalId || [...inner].some((char) => char === "<" || char === "\n") || principalId.includes(" ")) continue;
    out += `${text.slice(from, at)}@${label || principalId.split("@")[0]}`;
    from = close + 1;
    at = close;
  }
  return out + text.slice(from);
}
