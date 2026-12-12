import { marked } from "marked";
import type { TextKind } from "./file-open.ts";

const PEEK_LINES = 14;
const PEEK_ROWS = 8;
const PEEK_COLUMNS = 3;
const BLOCKS = new Set([
  "P",
  "DIV",
  "LI",
  "TR",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "BR",
  "PRE",
  "BLOCKQUOTE",
  "SECTION",
  "ARTICLE",
  "HEADER",
]);

export interface SheetPeek {
  title: string;
  lines: string[];
  cells: string[][];
}

function withoutFrontMatter(text: string): string {
  if (!text.startsWith("---\n")) return text;
  const end = text.indexOf("\n---\n", 4);
  return end < 0 ? text : text.slice(end + 5);
}

function textLines(markup: string): string[] {
  const page = new DOMParser().parseFromString(markup, "text/html");
  for (const hidden of page.querySelectorAll("script, style, template, noscript")) hidden.remove();
  const lines = [""];
  const walk = (node: Node): void => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        lines[lines.length - 1] += child.textContent ?? "";
        continue;
      }
      const block = BLOCKS.has(child.nodeName);
      if (block) lines.push("");
      walk(child);
      if (block) lines.push("");
      else if (child.nodeName === "TD" || child.nodeName === "TH") lines[lines.length - 1] += " ";
    }
  };
  walk(page.body);
  return lines
    .map((line) => line.replaceAll("\n", " ").replaceAll("\t", " ").split(" ").filter(Boolean).join(" "))
    .filter(Boolean);
}

function codeLines(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const blank = !line.trim();
    if (blank && (!lines.length || lines.at(-1) === "")) continue;
    lines.push(blank ? "" : line.replaceAll("\t", "  ").slice(0, 80));
    if (lines.length >= PEEK_LINES + 4) break;
  }
  return lines;
}

export async function readPrefix(response: Response, limit: number): Promise<{ bytes: Uint8Array; whole: boolean }> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  let ended = !reader;
  while (reader && !ended && size <= limit) {
    const { done, value } = await reader.read();
    ended = done;
    if (!value) continue;
    chunks.push(value);
    size += value.length;
  }
  if (!ended) await reader?.cancel();
  const total = response.status === 206 ? Number(response.headers.get("content-range")?.split("/")[1]) : size;
  const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
  return { bytes: bytes.subarray(0, limit), whole: ended && size <= limit && total === size };
}

export async function parseTable(text: string, kind: "csv" | "tsv", rows: number) {
  const { default: Papa } = await import("papaparse");
  return Papa.parse<string[]>(text, { delimiter: kind === "tsv" ? "\t" : ",", preview: rows, skipEmptyLines: true });
}

async function tableCells(text: string, kind: "csv" | "tsv"): Promise<string[][]> {
  const parsed = await parseTable(text, kind, PEEK_ROWS);
  return parsed.data.map((row) => row.slice(0, PEEK_COLUMNS).map((cell) => cell.trim()));
}

export async function sheetPeek(kind: TextKind, text: string): Promise<SheetPeek> {
  const body = text.replaceAll("\r\n", "\n");
  if (kind === "csv" || kind === "tsv") return { title: "", lines: [], cells: await tableCells(body, kind) };
  if (kind === "text") return { title: "", lines: codeLines(body), cells: [] };
  const lines = textLines(kind === "html" ? body : marked.parse(withoutFrontMatter(body), { async: false }));
  return { title: lines[0] ?? "", lines: lines.slice(1, PEEK_LINES), cells: [] };
}
