import { diff } from "node:util";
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
    const prefix = { 1: "-", 0: " ", [-1]: "+" };
    const lines = diff(original.split("\n"), current.split("\n"));
    const gitDefaultContextLines = 3;
    let header = -1,
      shown = -1;
    for (const [i, [side, line]] of lines.entries()) {
      if (!side && line.startsWith("@@ ")) header = i;
      if (!side) continue;
      if (header > shown) {
        delta.push(` ${lines[header]![1]}`);
        shown = header;
      }
      const start = Math.max(shown + 1, i - gitDefaultContextLines);
      if (start > shown + 1) delta.push("…");
      for (let j = start; j <= i + gitDefaultContextLines && j < lines.length; j++) {
        const [op, text] = lines[j]!;
        if (j > i && text.startsWith("@@ ")) break;
        delta.push(prefix[op] + text);
        shown = j;
      }
    }
  }
  return { evidence: delta.join("\n") };
}
