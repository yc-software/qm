import { mergeRanges, sameLengthLower, searchTerms, type Range } from "./text-search";

export interface TextMatch {
  score: number;
  ranges: Range[];
  wordStarts: boolean;
}

function isWordChar(ch: string): boolean {
  return ch.toLowerCase() !== ch.toUpperCase() || (ch >= "0" && ch <= "9");
}

function atWordStart(text: string, at: number): boolean {
  return at === 0 || !isWordChar(text[at - 1]!);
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
  const terms = searchTerms(query);
  const lower = sameLengthLower(text);
  const ranges: Range[] = [];
  let score = 0;
  let wordStarts = true;
  for (const term of terms) {
    const range = bestOccurrence(lower, term);
    if (!range) {
      const letters = terms.length === 1 && term.length > 1 ? initials(lower, term) : null;
      return letters ? { score: 1, ranges: letters, wordStarts: false } : null;
    }
    const starts = atWordStart(lower, range[0]);
    wordStarts &&= starts;
    score += (starts ? 4 : 2) + (range[0] === 0 ? 2 : 0);
    ranges.push(range);
  }
  return { score, ranges: mergeRanges(ranges), wordStarts };
}

export function rankMatches<T>(
  items: readonly T[],
  textOf: (item: T) => string,
  query: string,
): Array<{ item: T; match: TextMatch }> {
  return items
    .flatMap((item) => {
      const match = matchText(textOf(item), query);
      return match ? [{ item, match }] : [];
    })
    .sort((a, b) => b.match.score - a.match.score);
}
