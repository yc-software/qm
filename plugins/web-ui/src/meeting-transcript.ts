export interface MeetingLine {
  seq: number;
  at: number;
  speaker: "me" | "others";
  text: string;
}

const words = new Intl.Segmenter(undefined, { granularity: "word" });
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const SHORTEST_CAPTURE_SEGMENT_MS = 10_000;
const MIN_ECHO_WORDS = 5;
const MIN_PARTIAL_ECHO_WORDS = 8;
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

function boundaryOverlap(left: WordSpans, right: WordSpans): number {
  for (let count = Math.min(left.length, right.length); count >= MIN_PARTIAL_ECHO_WORDS; count--) {
    if (sharedWords(left, left.length - count, right, 0) >= count)
      return count === left.length && count === right.length ? 0 : count;
  }
  return 0;
}

function removeBoundaryEcho(text: string, remote: readonly MeetingLine[]): string {
  if (['"', "“", "”", "‘"].some((quote) => text.includes(quote))) return text;
  const local = wordSpans(text);
  let prefix = 0;
  let suffix = 0;
  for (const other of remote) {
    const source = wordSpans(other.text);
    prefix = Math.max(prefix, boundaryOverlap(source, local));
    suffix = Math.max(suffix, boundaryOverlap(local, source));
  }
  const removed = new Set<number>();
  for (let i = 0; i < prefix; i++) removed.add(i);
  for (let i = local.length - suffix; i < local.length; i++) removed.add(i);
  return withoutWords(text, local, removed);
}

function removeMicEcho(line: MeetingLine, remote: readonly MeetingLine[]): string {
  if (!remote.length) return line.text;
  const key = (sentence: string) => sentence.trim().toLowerCase().replaceAll("’", "'");
  const heard = new Set(
    remote.flatMap(({ text }) => Array.from(sentences.segment(text), ({ segment }) => key(segment))),
  );
  const parts = Array.from(sentences.segment(line.text), ({ segment }) => segment);
  const isEcho = (sentence: string) => heard.has(key(sentence)) && wordSpans(sentence).length >= MIN_ECHO_WORDS;
  let first = 0;
  let end = parts.length;
  while (first < end && isEcho(parts[first]!)) first++;
  while (end > first && isEcho(parts[end - 1]!)) end--;
  return removeBoundaryEcho(parts.slice(first, end).join("").trim(), remote);
}

export function tidyMeetingTranscript(transcript: readonly MeetingLine[]): MeetingLine[] {
  const lines = transcript.map((line) => ({ ...line, text: tidyText(line.text) })).filter((line) => line.text);
  const byTime = (a: MeetingLine, b: MeetingLine) => a.at - b.at;
  const remote = lines.filter((line) => line.speaker === "others").sort(byTime);
  const mic = lines.filter((line) => line.speaker === "me").sort(byTime);
  let first = 0;
  let end = 0;
  for (const line of mic) {
    while (remote[first] && remote[first]!.at <= line.at - SHORTEST_CAPTURE_SEGMENT_MS) first++;
    end = Math.max(first, end);
    while (remote[end] && remote[end]!.at < line.at + SHORTEST_CAPTURE_SEGMENT_MS) end++;
    line.text = removeMicEcho(line, remote.slice(first, end));
  }
  return lines.map((line) => ({ ...line, text: removeRepeats(line.text) })).filter((line) => line.text);
}
