export type Range = readonly [number, number];

export interface TextMatch {
  score: number;
  ranges: Range[];
}

function isWordChar(ch: string): boolean {
  return ch.toLowerCase() !== ch.toUpperCase() || (ch >= "0" && ch <= "9");
}

function atWordStart(text: string, at: number): boolean {
  return at === 0 || !isWordChar(text[at - 1]!);
}

export function queryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(" ")
    .map((term) => term.trim())
    .filter(Boolean);
}

function mergeRanges(ranges: Range[]): Range[] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

function bestOccurrence(lower: string, term: string): Range | null {
  const first = lower.indexOf(term);
  for (let at = first; at !== -1; at = lower.indexOf(term, at + 1)) {
    if (atWordStart(lower, at)) return [at, at + term.length];
  }
  return first === -1 ? null : [first, first + term.length];
}

function initials(lower: string, term: string): Range[] | null {
  const ranges: Range[] = [];
  let at = 0;
  for (const ch of term) {
    while (at < lower.length && !(lower[at] === ch && atWordStart(lower, at))) at++;
    if (at >= lower.length) return null;
    ranges.push([at, at + 1]);
    at++;
  }
  return ranges;
}

export function matchText(text: string, query: string): TextMatch | null {
  const terms = queryTerms(query);
  const lower = text.toLowerCase();
  const ranges: Range[] = [];
  let score = 0;
  for (const term of terms) {
    const range = bestOccurrence(lower, term);
    if (!range) {
      const letters = terms.length === 1 && term.length > 1 ? initials(lower, term) : null;
      return letters ? { score: 1, ranges: letters } : null;
    }
    score += (atWordStart(lower, range[0]) ? 4 : 2) + (range[0] === 0 ? 2 : 0);
    ranges.push(range);
  }
  return { score, ranges: mergeRanges(ranges) };
}

export function termRanges(text: string, query: string): Range[] {
  const lower = text.toLowerCase();
  const ranges: Range[] = [];
  for (const term of queryTerms(query)) {
    for (let at = lower.indexOf(term); at !== -1; at = lower.indexOf(term, at + term.length)) {
      ranges.push([at, at + term.length]);
    }
  }
  return mergeRanges(ranges);
}
