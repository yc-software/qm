export function pageLinkTarget(name: string) {
  const target = name.trim();
  return target.endsWith(".md") ? target.slice(0, -3) : target;
}

export interface FencedCodeBlock {
  start: number;
  end: number;
  body: string;
}

function fenceRun(line: string): string | undefined {
  let indent = 0;
  while (line[indent] === " " || line[indent] === "\t") indent++;
  const mark = line[indent];
  if (mark !== "`" && mark !== "~") return undefined;
  let run = indent;
  while (line[run] === mark) run++;
  if (run - indent < 3 || (mark === "`" && line.includes("`", run))) return undefined;
  return line.slice(indent, run);
}

export function fencedCodeBlocks(text: string): FencedCodeBlock[] {
  const blocks: FencedCodeBlock[] = [];
  let open: { start: number; run: string; bodyStart: number } | undefined;
  let offset = 0;
  for (const line of text.split("\n")) {
    const next = offset + line.length + 1;
    const run = fenceRun(line);
    if (!open) {
      if (run) open = { start: offset, run, bodyStart: next };
    } else if (run && run[0] === open.run[0] && run.length >= open.run.length && line.trim() === run) {
      blocks.push({ start: open.start, end: offset + line.length, body: text.slice(open.bodyStart, offset) });
      open = undefined;
    }
    offset = next;
  }
  if (open) {
    blocks.push({ start: open.start, end: text.length, body: text.slice(Math.min(open.bodyStart, text.length)) });
  }
  return blocks;
}

export function codeSpans(line: string): Array<[number, number]> {
  const runs: Array<{ start: number; end: number }> = [];
  for (let tick = line.indexOf("`"); tick !== -1; tick = line.indexOf("`", runs.at(-1)!.end)) {
    let end = tick + 1;
    while (line[end] === "`") end++;
    runs.push({ start: tick, end });
  }
  const nextSameLength = Array.from({ length: runs.length }, () => -1);
  const lastByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i]!.end - runs[i]!.start;
    nextSameLength[i] = lastByLength.get(length) ?? -1;
    lastByLength.set(length, i);
  }
  const spans: Array<[number, number]> = [];
  for (let i = 0; i < runs.length; i++) {
    const close = nextSameLength[i]!;
    if (close === -1) continue;
    spans.push([runs[i]!.start, runs[close]!.end]);
    i = close;
  }
  return spans;
}

export interface WikiLink {
  start: number;
  end: number;
  target: string;
  label: string;
}

export function wikiLinks(text: string): WikiLink[] {
  const links: WikiLink[] = [];
  const scan = (from: number, to: number): void => {
    const prose = text.slice(from, to);
    for (let open = prose.indexOf("[["); open !== -1;) {
      const close = prose.indexOf("]]", open + 2);
      if (close === -1) break;
      const inner = prose.slice(open + 2, close);
      const bar = inner.indexOf("|");
      const target = (bar === -1 ? inner : inner.slice(0, bar)).trim();
      links.push({
        start: from + open,
        end: from + close + 2,
        target: pageLinkTarget(target),
        label: bar === -1 ? "" : inner.slice(bar + 1).trim(),
      });
      open = prose.indexOf("[[", close + 2);
    }
  };
  const unfenced = (from: number, to: number): void => {
    let offset = from;
    for (const line of text.slice(from, to).split("\n")) {
      let cursor = 0;
      for (const [start, end] of codeSpans(line)) {
        scan(offset + cursor, offset + start);
        cursor = end;
      }
      scan(offset + cursor, offset + line.length);
      offset += line.length + 1;
    }
  };
  let cursor = 0;
  for (const block of fencedCodeBlocks(text)) {
    unfenced(cursor, block.start);
    cursor = block.end;
  }
  unfenced(cursor, text.length);
  return links;
}
