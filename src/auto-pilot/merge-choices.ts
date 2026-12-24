export function indexChoices(
  reply: string,
  reports: ReadonlyMap<number, ReadonlySet<string>>,
  verified: ReadonlySet<string>,
  latest: number,
) {
  const words = reply.trim().toLowerCase().split(" ");
  const object = ["merge", "land", "ship"].includes(words.at(-2) ?? "") ? words.at(-1) : undefined;
  const offered = new Set<string>();
  const named = new Set<string>();
  const alternatives = new Set<string>();
  const earlier: [string, ...number[]][] = [];
  for (const [opening, refs] of reports) {
    for (const ref of refs) {
      alternatives.add(ref);
      const [repo, number] = ref.split("#") as [string, string];
      if (opening >= latest) offered.add(ref);
      else {
        const group = earlier.at(-1);
        if (group?.[0] === repo) group.push(Number(number));
        else earlier.push([repo, Number(number)]);
      }
      if (object && [ref, number, `#${number}`, `https://github.com/${repo}/pull/${number}`].includes(object)) {
        named.add(ref);
        offered.add(ref);
      }
    }
  }
  const direct = words.length === 2 && named.size > 0;
  const [only] = named;
  return {
    offered,
    named,
    direct,
    certain: direct && only && alternatives.size === 1 && verified.has(only) ? only : undefined,
    index:
      earlier.length && !direct
        ? `Earlier PR mentions in order (repository, then numbers; not a selection): ${JSON.stringify(earlier)}`
        : "",
  };
}
