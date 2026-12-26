export interface WikiLink {
  raw: string;
  target: string;
  label: string;
}

function wikiLinkAt(src: string): WikiLink | undefined {
  const close = src.startsWith("[[") ? src.indexOf("]]", 2) : -1;
  const inner = src.slice(2, close);
  if (close === -1 || inner.includes("\n")) return undefined;
  const bar = inner.indexOf("|");
  return {
    raw: src.slice(0, close + 2),
    target: (bar === -1 ? inner : inner.slice(0, bar)).trim(),
    label: bar === -1 ? "" : inner.slice(bar + 1).trim(),
  };
}

export function wikiLinkExtension<Token extends { type: string; raw: string }>(
  token: (link: WikiLink) => Token | undefined,
) {
  return {
    name: "wikiLink",
    level: "inline" as const,
    start: (src: string) => src.indexOf("[["),
    tokenizer(src: string) {
      const link = wikiLinkAt(src);
      return link && token(link);
    },
  };
}
