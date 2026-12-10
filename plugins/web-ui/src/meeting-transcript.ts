export interface MeetingLine {
  seq: number;
  at: number;
  speaker: "me" | "others";
  text: string;
}

const words = new Intl.Segmenter(undefined, { granularity: "word" });
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const MIN_REPEATED_PHRASE_WORDS = 3;

function wordSpans(text: string) {
  return Array.from(words.segment(text)).flatMap(({ segment, index, isWordLike }) =>
    isWordLike ? [{ index, word: segment.toLowerCase().replaceAll("’", "'") }] : [],
  );
}

type WordSpans = ReturnType<typeof wordSpans>;

function withoutWords(text: string, spans: WordSpans, removed: ReadonlySet<number>): string {
  if (!removed.size) return text;
  let out = "";
  let start = 0;
  for (let i = 0; i < spans.length; i++) {
    if (!removed.has(i)) continue;
    out += text.slice(start, spans[i]!.index);
    while (removed.has(i + 1)) i++;
    start = spans[i + 1]?.index ?? text.length;
  }
  return (out + text.slice(start)).trim();
}

function sharedWords(left: WordSpans, i: number, right: WordSpans, j: number): number {
  let length = 0;
  while (left[i + length] && left[i + length]!.word === right[j + length]?.word) length++;
  return length;
}

function tidyText(input: string): string {
  let text = input.trim().replaceAll("†'", "'").replaceAll("†", " ").replaceAll("’'", "’");
  if (text.startsWith("....")) {
    while (text.startsWith(".")) text = text.slice(1);
    text = text.trimStart();
  }
  if (text.startsWith("- ")) text = text.slice(2);
  text = text.replaceAll(". - ", ". ").replaceAll("? - ", "? ").replaceAll("! - ", "! ");
  text = Array.from(words.segment(text), ({ segment }) => (segment.trim() ? segment : " "))
    .join("")
    .trim();
  return Array.from(sentences.segment(text), ({ segment }) => {
    const lower = segment.toLowerCase();
    return lower.startsWith("um, ") || lower.startsWith("uh, ") ? segment.slice(4) : segment;
  })
    .join("")
    .trim();
}

function removeRepeats(text: string): string {
  const tokens = wordSpans(text);
  const removed = new Set<number>();
  const phrase = (i: number, length: number) =>
    text
      .slice(tokens[i]!.index, tokens[i + length]?.index)
      .trimEnd()
      .toLowerCase();
  for (let i = 0; i + 2 * MIN_REPEATED_PHRASE_WORDS <= tokens.length; i++) {
    for (let length = MIN_REPEATED_PHRASE_WORDS; i + 2 * length <= tokens.length; length++) {
      if (sharedWords(tokens, i, tokens, i + length) < length) continue;
      const first = phrase(i, length);
      let next = i + length;
      while (sharedWords(tokens, i, tokens, next) >= length && phrase(next, length) === first) {
        for (let j = next; j < next + length; j++) removed.add(j);
        next += length;
      }
      if (next > i + length) {
        i = next - 1;
        break;
      }
    }
  }
  return withoutWords(text, tokens, removed);
}

export function tidyMeetingTranscript(transcript: readonly MeetingLine[]): MeetingLine[] {
  return transcript.map((line) => ({ ...line, text: removeRepeats(tidyText(line.text)) })).filter((line) => line.text);
}
