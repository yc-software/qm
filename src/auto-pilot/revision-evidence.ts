import type { ChangesAt } from "./merge-gate.ts";

export async function revisionEvidence(changesAt: ChangesAt, from: string, to: string) {
  const [before, after] = await Promise.all([changesAt(from), changesAt(to)]);
  if ("why" in before) return before;
  if ("why" in after) return after;
  const patches = new Map<string, { original: string; current: string }>();
  for (const [side, files] of [
    ["original", before.changes],
    ["current", after.changes],
  ] as const) {
    for (const { patch, ...file } of files) {
      const key = JSON.stringify(file);
      const pair = patches.get(key) ?? { original: "", current: "" };
      pair[side] = patch!;
      patches.set(key, pair);
    }
  }
  const delta = [];
  for (const [file, { original, current }] of patches) {
    if (original === current) continue;
    delta.push(file);
    if (!original || !current) {
      delta.push(JSON.stringify({ original, current }));
      continue;
    }
    const a = original.split("\n");
    const b = current.split("\n");
    const lines: string[] = [];
    let i = 0,
      j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        lines.push(` ${a[i++]}`);
        j++;
      } else {
        const remaining = a.length - i - (b.length - j);
        if (remaining >= 0) lines.push(`-${a[i++]}`);
        if (remaining <= 0) lines.push(`+${b[j++]}`);
      }
    }
    while (i < a.length) lines.push(`-${a[i++]}`);
    while (j < b.length) lines.push(`+${b[j++]}`);
    const gitDefaultContextLines = 3;
    let header = -1,
      shown = -1;
    for (const [i, line] of lines.entries()) {
      if (line.startsWith(" @@ ")) header = i;
      if (line.startsWith(" ")) continue;
      if (header > shown) {
        delta.push(lines[header]!);
        shown = header;
      }
      const start = Math.max(shown + 1, i - gitDefaultContextLines);
      if (start > shown + 1) delta.push("…");
      for (let j = start; j <= i + gitDefaultContextLines && j < lines.length; j++) {
        const text = lines[j]!;
        if (j > i && text.startsWith("@@ ", 1)) break;
        delta.push(text);
        shown = j;
      }
    }
  }
  return { evidence: delta.join("\n") };
}
