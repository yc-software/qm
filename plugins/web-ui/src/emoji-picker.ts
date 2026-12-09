import { EMOJI_TABLE } from "./emoji-table.ts";

export interface EmojiRow {
  n: string;
  c: string;
  a: string[];
  g: string;
  url?: string;
}

export const EMOJI_ROWS: readonly EmojiRow[] = EMOJI_TABLE.map(([unified, g, n, ...a]) => ({
  n: n!,
  g: g!,
  c: String.fromCodePoint(...unified!.split("-").map((hex) => parseInt(hex, 16))),
  a,
}));

function normalizeName(name: string): string {
  return name.toLowerCase().replaceAll("-", "_");
}

const names = new Map<string, EmojiRow>();
for (const row of EMOJI_ROWS) {
  for (const name of [row.n, ...row.a]) {
    const normalized = normalizeName(name);
    if (!names.has(normalized)) names.set(normalized, row);
  }
}

export function rowForName(name: string): EmojiRow | null {
  return names.get(normalizeName(name)) ?? null;
}

function needleOf(query: string): string {
  return normalizeName(query.trim().replace(/^:+/, "").replace(/:+$/, ""));
}

export function searchEmoji(query: string, custom: readonly EmojiRow[] = []): EmojiRow[] {
  const rows = [...EMOJI_ROWS, ...custom];
  const needle = needleOf(query);
  if (!needle) return rows;
  const exact: EmojiRow[] = [];
  const prefix: EmojiRow[] = [];
  const within: EmojiRow[] = [];
  for (const row of rows) {
    const names = [row.n, ...row.a].map(normalizeName);
    if (names.includes(needle)) exact.push(row);
    else if (names.some((name) => name.startsWith(needle))) prefix.push(row);
    else if (names.some((name) => name.includes(needle))) within.push(row);
  }
  return [...exact, ...prefix, ...within];
}

export function charForName(name: string): string | null {
  return rowForName(name)?.c ?? null;
}
