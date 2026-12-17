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

export const PREPARE_SEND_TOOL = "prepare_send";
export const SEND_DRAFT_TOOL = "send_draft";

export interface PreparedSend {
  to: string;
  method: string;
  path: string;
  body: Record<string, unknown>;
  textAt: string[];
}

interface RecordedResult {
  kind: string;
  tool?: string | null;
  isError?: boolean | null;
  body: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function draftRecipientKey(to: string): string {
  return draftRecipient(to).toLowerCase();
}

export function preparedSends(turnItems: readonly RecordedResult[]): Map<string, PreparedSend | null> {
  const sends = new Map<string, PreparedSend | null>();
  for (const item of turnItems) {
    const prepared = item.body.prepared;
    if (item.kind !== "ToolResult" || item.tool !== PREPARE_SEND_TOOL || item.isError === true || !isRecord(prepared))
      continue;
    const { to, method, path, body, textAt } = prepared;
    if (typeof to !== "string" || typeof method !== "string" || typeof path !== "string" || !isRecord(body)) continue;
    if (!Array.isArray(textAt) || !textAt.every((key) => typeof key === "string")) continue;
    const send = { to, method, path, body, textAt: textAt as string[] };
    const earlier = sends.get(draftRecipientKey(to));
    sends.set(
      draftRecipientKey(to),
      earlier === undefined || JSON.stringify(earlier) === JSON.stringify(send) ? send : null,
    );
  }
  return sends;
}

export function preparedSend(turnItems: readonly RecordedResult[], to: string): PreparedSend | undefined {
  return preparedSends(turnItems).get(draftRecipientKey(to)) ?? undefined;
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
