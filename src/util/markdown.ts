import { codeSpans, fencedCodeBlocks } from "../../plugins/chassis/src/markdown.ts";

export { fencedCodeBlocks, type FencedCodeBlock } from "../../plugins/chassis/src/markdown.ts";

const APP_LINK = /\[([^[\]\n]+)\]\((\/d\/[^\s)[]+)\)/g;

export function codeFence(text: string): string {
  let width = 3;
  let run = 0;
  for (const char of text) {
    run = char === "`" ? run + 1 : 0;
    width = Math.max(width, run + 1);
  }
  return "`".repeat(width);
}

function rewriteLine(line: string, baseUrl: string): string {
  const spans = codeSpans(line);
  let next = 0;
  return line.replace(APP_LINK, (match: string, label: string, path: string, index: number) => {
    while (next < spans.length && spans[next]![1] <= index) next++;
    const inSpan = next < spans.length && spans[next]![0] <= index;
    return inSpan ? match : `[${label}](${new URL(path, baseUrl).href})`;
  });
}

export function absoluteAppLinks(text: string, baseUrl: string | undefined): string {
  if (!baseUrl) return text;
  const prose = (segment: string) =>
    segment
      .split("\n")
      .map((line) => rewriteLine(line, baseUrl))
      .join("\n");
  let out = "";
  let cursor = 0;
  for (const block of fencedCodeBlocks(text)) {
    out += prose(text.slice(cursor, block.start)) + text.slice(block.start, block.end);
    cursor = block.end;
  }
  return out + prose(text.slice(cursor));
}
