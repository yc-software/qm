import { marked, type Tokens } from "marked";
import { draftInfo, parseDraftBlock, type DraftInfo } from "../../chassis/src/draft-block.ts";

export interface DraftFence {
  block: string;
  text: string;
  info: DraftInfo | null;
  editable: boolean;
}

export function draftFences(source: string): DraftFence[] {
  const fences: DraftFence[] = [];
  marked.walkTokens(marked.lexer(source), (token) => {
    const code = token as Tokens.Code;
    if (token.type !== "code" || code.lang?.split(/\s/)[0]?.toLowerCase() !== "draft") return;
    const block = code.raw.trimEnd();
    const at = source.indexOf(block);
    const parsed = parseDraftBlock(block);
    fences.push({
      block,
      text: code.text,
      info: draftInfo(code.lang),
      editable: !!parsed && !parsed.sent && at >= 0 && source.indexOf(block, at + 1) < 0,
    });
  });
  return fences;
}
