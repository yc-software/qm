interface ReleasedModel {
  label: string;
  provider: string;
  brand?: string;
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

function familyKey(text: string): string {
  return [...text.toLowerCase()].filter((char) => char !== char.toUpperCase() || isDigit(char)).join("");
}

function labelRelease(label: string): { family: string; version: number[] } {
  const name = label.slice(label.lastIndexOf("/") + 1);
  const start = [...name].findIndex(isDigit);
  if (start < 0) return { family: familyKey(name), version: [] };
  let end = start;
  while (isDigit(name[end]) || name[end] === ".") end++;
  return {
    family: familyKey(name.slice(0, start) + name.slice(end)),
    version: name.slice(start, end).split(".").filter(Boolean).map(Number),
  };
}

function newestFirst(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (b[i] ?? -1) - (a[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
}

export function withReleaseOrder<T extends ReleasedModel>(models: readonly T[]) {
  const families = new Set<string>();
  return models
    .map((model, index) => ({ model, index, ...labelRelease(model.label) }))
    .sort((x, y) => newestFirst(x.version, y.version) || x.index - y.index)
    .map(({ model, family }, releaseOrder) => {
      const key = `${model.brand ?? model.provider}:${family}`;
      const latest = !families.has(key);
      families.add(key);
      return { ...model, releaseOrder, latest };
    });
}
