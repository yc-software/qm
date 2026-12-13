import { createEditTool, type EditToolInput } from "@earendil-works/pi-coding-agent";
import { tryDecodeUtf8, uniqueIndex } from "../../util/text.ts";

export const replacements = createEditTool("/").parameters.properties.edits;

export class FileEditError extends Error {}

const bom = Buffer.from("\uFEFF");
const lf = (text: string) => text.replaceAll("\r\n", "\n");

export function editFile(path: string, data: Uint8Array, edits: EditToolInput["edits"]) {
  const decoded = tryDecodeUtf8(data);
  if (decoded === null)
    throw new FileEditError(`${path} is not UTF-8 text (${data.byteLength} bytes). Request a lossless UTF-8 copy.`);
  const before = bom.equals(data.subarray(0, bom.length)) ? "\uFEFF" + decoded : decoded;
  const source = lf(before);
  const spans = edits.map(({ oldText, newText }, index) => {
    if (!oldText.isWellFormed() || !newText.isWellFormed())
      throw new FileEditError(`Invalid Unicode in edits[${index}] for ${path}.`);
    const target = lf(oldText);
    const start = uniqueIndex(source, target);
    if (start === "missing")
      throw new FileEditError(
        `Could not find the exact text in ${path} for edits[${index}]. Reread and copy the exact span.`,
      );
    if (start === "repeated")
      throw new FileEditError(
        `Found 2 occurrences of the text in ${path} (stopped at the second). Include more context to make edits[${index}] unique.`,
      );
    const replacement = lf(newText);
    return { start, end: start + target.length, index, replacement: replacement === target ? null : replacement };
  });
  spans.sort((a, b) => a.start - b.start);

  let skipped = 0;
  let crlf = before.indexOf("\r\n");
  const originalOffset = (offset: number) => {
    while (crlf !== -1 && crlf < offset + skipped) {
      skipped++;
      crlf = before.indexOf("\r\n", crlf + 2);
    }
    return offset + skipped;
  };

  let after = "";
  let cursor = 0;
  for (const span of spans) {
    const start = originalOffset(span.start);
    if (start < cursor) throw new FileEditError(`edits[${span.index}] overlaps another edit in ${path}.`);
    const end = originalOffset(span.end);
    const next = before.indexOf("\n", start);
    const ending = before[(next < 0 ? before.lastIndexOf("\n") : next) - 1] === "\r" ? "\r\n" : "\n";
    after += before.slice(cursor, start) + (span.replacement?.replaceAll("\n", ending) ?? before.slice(start, end));
    cursor = end;
  }
  after += before.slice(cursor);
  if (before.startsWith("\uFEFF") && !after.startsWith("\uFEFF")) after = "\uFEFF" + after;
  if (after === before) throw new FileEditError(`No changes made to ${path}.`);
  return { before, after };
}
