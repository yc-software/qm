function normalizedText(root: Element): { text: string; positions: Array<{ node: Text; offset: number } | null> } {
  const walker = root.ownerDocument.createTreeWalker(root, root.ownerDocument.defaultView!.NodeFilter.SHOW_TEXT);
  const positions: Array<{ node: Text; offset: number } | null> = [];
  let text = "";
  let block: Element | null = null;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.parentElement?.closest("button, time, .message-meta, .msg-meta")) continue;
    const nextBlock = node.parentElement?.closest("p, li, pre, h1, h2, h3, blockquote") ?? null;
    if (text && block !== nextBlock && !text.endsWith(" ")) {
      text += " ";
      positions.push(null);
    }
    block = nextBlock;
    for (let offset = 0; offset < node.length; offset++) {
      const char = /\s/.test(node.data[offset]!) ? " " : node.data[offset]!;
      if (char === " " && text.endsWith(" ")) continue;
      text += char;
      positions.push({ node, offset });
    }
  }
  return { text, positions };
}

function matches(root: Element, quote: string): Array<Range | null> {
  const needle = quote.replace(/\s+/g, " ").trim();
  const { text, positions } = normalizedText(root);
  const ranges: Array<Range | null> = [];
  for (let start = needle ? text.indexOf(needle) : -1; start >= 0; start = text.indexOf(needle, start + 1)) {
    const first = positions[start];
    const last = positions[start + needle.length - 1];
    if (!first || !last) ranges.push(null);
    else {
      const range = root.ownerDocument.createRange();
      range.setStart(first.node, first.offset);
      range.setEnd(last.node, last.offset + 1);
      ranges.push(range);
    }
  }
  return ranges;
}

export function passageRange(root: Element, quote: string, occurrence: number): Range | null {
  return matches(root, quote)[occurrence] ?? null;
}

export function passageOccurrence(root: Element, selected: Range, quote: string): number | null {
  const rangeApi = root.ownerDocument.defaultView!.Range;
  const ranges = matches(root, quote);
  const index = ranges.findIndex(
    (range) =>
      !range ||
      (range.compareBoundaryPoints(rangeApi.START_TO_START, selected) >= 0 &&
        range.compareBoundaryPoints(rangeApi.END_TO_END, selected) <= 0),
  );
  return ranges[index] ? index : null;
}
