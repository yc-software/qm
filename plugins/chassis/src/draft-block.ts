export interface DraftBlock {
  text: string;
  to: string;
  sent: boolean;
  start: number;
  end: number;
}

interface MarkdownToken {
  type: string;
  raw: string;
  lang?: string;
  text?: string;
  tokens?: MarkdownToken[];
  items?: MarkdownToken[];
}

const words = (text: string): string[] => text.split(/\s+/).filter(Boolean);

export function draftRecipient(to: string): string {
  return words(to).join(" ");
}

export function draftBlocks(source: string, tokens: MarkdownToken[]): DraftBlock[] {
  const blocks: DraftBlock[] = [];
  const visit = (token: MarkdownToken, at: number): void => {
    const tag = token.type === "code" ? words(token.lang ?? "") : [];
    if (tag[0]?.toLowerCase() === "draft") {
      const sent = tag[1]?.toLowerCase() === "sent";
      const rest = tag.slice(sent ? 2 : 1);
      const to = rest[0]?.toLowerCase() === "to" ? rest.slice(1).join(" ") : "";
      const known = rest.length === 0 || (to !== "" && !to.includes("`"));
      const start = known ? at : -1;
      blocks.push({
        text: token.text ?? "",
        to: known ? to : "",
        sent,
        start,
        end: start < 0 ? -1 : start + token.raw.trimEnd().length,
      });
    }
    for (const child of [...(token.tokens ?? []), ...(token.items ?? [])]) visit(child, -1);
  };
  let offset = 0;
  for (const token of tokens) {
    visit(token, source.startsWith(token.raw, offset) ? offset : -1);
    offset += token.raw.length;
  }
  return blocks;
}

export function renderDraftBlock(draft: Pick<DraftBlock, "to" | "sent">, text: string): string {
  let longest = 0;
  let run = 0;
  for (const character of text) {
    run = character === "`" ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}draft${draft.sent ? " sent" : ""}${draft.to ? ` to ${draft.to}` : ""}\n${text}\n${fence}`;
}
