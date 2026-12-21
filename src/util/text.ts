export function headSlice(s: string, n: number): string {
  if (n <= 0) return "";
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

export function snippet(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${headSlice(oneLine, max - 1).trimEnd()}…`;
}

export function tailSlice(s: string, n: number): string {
  if (n <= 0) return "";
  if (s.length <= n) return s;
  const cut = s.slice(-n);
  return /^[\uDC00-\uDFFF]/.test(cut) ? cut.slice(1) : cut;
}

export function clampUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return encoded.subarray(0, end).toString("utf8");
}

export function pgTextSafe(s: string): string {
  return s.replaceAll("\u0000", "").toWellFormed();
}

function jsonbSafe(_key: string, value: unknown): unknown {
  if (typeof value === "string") return pgTextSafe(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const keys = Object.keys(value);
  if (keys.every((key) => pgTextSafe(key) === key)) return value;
  return Object.fromEntries(keys.map((key) => [pgTextSafe(key), (value as Record<string, unknown>)[key]]));
}

export function jsonbStringify(value: unknown): string {
  return JSON.stringify(value, jsonbSafe);
}

export function outermostJsonObject(text: string): string | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start === -1 || end < start ? undefined : text.slice(start, end + 1);
}

export function promptText(value: string): string {
  return value.replaceAll("```", "ʼʼʼ");
}

export function untrustedText(value: string): string {
  return promptText(value)
    .replace(/\r\n?|[\u0085\u2028\u2029]/g, "\n")
    .replaceAll("</", "<\\/");
}

export function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function singleLine(value: string): string {
  return value
    .replaceAll("\r\n", " ")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("\u0085", " ")
    .replaceAll("\u2028", " ")
    .replaceAll("\u2029", " ")
    .trim();
}

export function flatText(value: string): string {
  return value.replace(/[\s\u0085]+/g, " ").trim();
}

const quotedLines = (value: string): string[] =>
  untrustedText(value)
    .split("\n")
    .map((line) => {
      const text = line.trimStart();
      return text.startsWith("#") && "# \t".includes(text[1] ?? " ") ? `\\${line}` : line;
    });

export function quotedData(value: string): string {
  return quotedSections([{ heading: "", text: value }]);
}

export function quotedSections(sections: readonly { heading: string; text: string }[]): string {
  const lines = sections.flatMap(({ heading, text }, i) => [
    ...(i ? [""] : []),
    ...(heading ? [heading] : []),
    ...quotedLines(text),
  ]);
  return ["```untrusted-data", ...lines, "```"].join("\n");
}

export function trimTrailing(s: string, strip: (char: string) => boolean): string {
  let end = s.length;
  while (end > 0 && strip(s[end - 1]!)) end--;
  return s.slice(0, end);
}

export function safeRelativePath(
  path: string,
  label: string,
  rejectPart: (part: string) => boolean = () => false,
): string {
  const p = trimTrailingSlashes(path.replace(/\\/g, "/").replace(/^\.\/+/, ""));
  const parts = p.split("/").filter(Boolean);
  if (
    !parts.length ||
    path.startsWith("/") ||
    parts.some((part) => part === "." || part === ".." || part.includes("\0") || rejectPart(part))
  ) {
    throw new Error(`invalid ${label}: ${path}`);
  }
  return parts.join("/");
}

export function trimTrailingSlashes(s: string): string {
  return trimTrailing(s, (char) => char === "/");
}

export function replaceUnique(
  text: string,
  old: string,
  next: string,
): { ok: true; at: number; text: string } | { ok: false; reason: "missing" | "repeated" } {
  const at = old ? text.indexOf(old) : -1;
  if (at < 0) return { ok: false, reason: "missing" };
  if (text.indexOf(old, at + 1) >= 0) return { ok: false, reason: "repeated" };
  return { ok: true, at, text: text.slice(0, at) + next + text.slice(at + old.length) };
}
