import { shq } from "../util/shell.ts";
import { readWhole, type Checkout, type Run } from "./review.ts";

const isManifest = (path: string) => path.split("/").at(-1) === "package.json";

function commandCalls(name: string): string[] {
  const hooked = ["pre", "post"].filter((when) => name.startsWith(when)).map((when) => name.slice(when.length));
  return [name, ...hooked]
    .filter(Boolean)
    .flatMap((command) =>
      command.includes(":") ? [command] : ["run", "npm", "yarn"].map((runner) => `${runner} ${command}`),
    );
}

export async function referencesTo(run: Run, dir: string, checkout: Checkout): Promise<string> {
  const { sha, from, paths, source } = checkout;
  const git = `git -C ${shq(dir)} -c core.quotePath=false`;
  const lines = async (command: string) => (await readWhole(run, [`${command} || exit`])).split("\n");
  const tracked = await lines(`${git} ls-tree -r --full-tree --name-only ${sha}`);
  const diffs = new Map(
    source.change.body.split("\ndiff --git ").map((file) => {
      const [header, ...body] = file.split("\n");
      return [header!.split(" b/").at(-1)!, new Set(body)];
    }),
  );
  const scripts = async (rev: string | null, path: string): Promise<Record<string, string>> => {
    if (!rev) return {};
    const [listed] = await lines(`${git} ls-tree --full-tree --name-only ${rev} -- ${shq(path)}`);
    if (!listed) return {};
    const text = await lines(`${git} show ${shq(`${rev}:${path}`)}`);
    return JSON.parse(text.join("\n")).scripts ?? {};
  };
  const editedCommands: string[] = [];
  for (const path of paths.filter(isManifest)) {
    const [before, after] = [await scripts(from, path), await scripts(sha, path)];
    for (const name of Object.keys({ ...before, ...after }))
      if (before[name] !== after[name]) editedCommands.push(...commandCalls(name));
  }
  const found = new Map<string, Map<string, string>>();
  const searched = new Set<string>();
  let names = [...new Set([...paths, ...editedCommands])];
  while (names.length) {
    const docs = searched.size ? "':(top,exclude)*.md'" : "";
    for (const name of names) searched.add(name);
    const longer = tracked
      .filter((path) => !names.includes(path) && names.some((name) => path.includes(name)))
      .sort((a, b) => b.length - a.length);
    const others = [
      ...longer,
      ...names.filter((name) => name.includes(" ")).flatMap((call) => [`${call}:`, `${call}-`]),
    ];
    const mentions = (text: string) => {
      const kept = others.reduce((rest, other) => rest.replaceAll(other, ""), text);
      return names.some((name) => kept.includes(name));
    };
    const callers = new Set<string>();
    const manifests = new Set<string>();
    const patterns = names.map(shq).join(" ");
    const search = `printf '%s\\n' ${patterns} | ${git} grep --full-name -nzwIF -f - ${sha} -- :/ ':(top,exclude)*-lock.json' ${docs}`;
    for (const hit of await lines(
      `{ said=$(${search} 2>&1 >&3); code=$?; case $said in *'error: '*) code=128 ;; esac; [ $code -le 1 ] || { printf '%s\\n' "$said" >&2; exit $code; }; } 3>&1`,
    )) {
      const [where, number, ...rest] = hit.split("\0");
      if (!number) continue;
      const path = where!.slice(sha.length + 1);
      const text = rest.join("\0");
      if (!mentions(text)) continue;
      found.set(path, (found.get(path) ?? new Map<string, string>()).set(number, text));
      if (isManifest(path)) manifests.add(path);
      else if (!path.endsWith(".md")) callers.add(path);
    }
    for (const path of manifests)
      for (const [name, command] of Object.entries(await scripts(sha, path)))
        if (mentions(command)) for (const call of commandCalls(name)) callers.add(call);
    names = [...callers].filter((name) => !searched.has(name));
  }
  return [...found]
    .map(([path, hits]) => {
      const shown = diffs.get(path);
      const unseen = [...hits].filter(([, text]) => !shown?.has(`+${text}`) && !shown?.has(` ${text}`));
      return unseen.length ? `${path}\n${unseen.map(([number, text]) => `${number}:${text}\n`).join("")}` : "";
    })
    .join("");
}
