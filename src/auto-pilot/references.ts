import { posix } from "node:path";
import { errMessage } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { readWhole, type Checkout, type Run } from "./review.ts";

export interface References {
  references: string;
  unresolved: string;
}

interface Mention {
  path: string;
  line: string;
  text: string;
}

type Commands = Record<string, string>;

const BREAKS = new Set("\"'`()<>[],;|&=#?! \t\r\\");
const isManifest = (path: string) => posix.basename(path) === "package.json";
const LISTINGS = ["INDEX.md", "*.test.[jt]s", "*.test.[jt]sx", "*.test.[cm][jt]s"];
const isListing = (path: string) => LISTINGS.some((glob) => posix.matchesGlob(posix.basename(path), glob));
const isRelative = (name: string) => name.startsWith("./") || name.startsWith("../");
const isOpen = (segment: string) => ["$", "*", "{", "%"].some((mark) => segment.includes(mark));
const undotted = (path: string) =>
  path
    .split("/")
    .map((part) => (part.startsWith(".") ? `_${part}` : part))
    .join("/");
const stem = (path: string) => path.slice(0, path.length - posix.extname(path).length);
const tails = (path: string) => path.split("/").map((_, i, parts) => parts.slice(i).join("/"));
const moduleNames = (path: string) =>
  posix.basename(stem(path)) === "index" ? [stem(path), posix.dirname(path)] : [stem(path)];

function put<V>(lists: Map<string, V[]>, key: string, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

function wordsIn(text: string): string[] {
  const found = [""];
  for (const char of text)
    if (BREAKS.has(char)) found.push("");
    else found[found.length - 1] += char;
  return found.filter(Boolean);
}

const lines = (items: Iterable<string>) => [...items].map((item) => `${item}\n`).join("");
const pathsIn = (word: string) => word.split(":").map((part) => (part.endsWith(".") ? part.slice(0, -1) : part));
const callsIn = (words: string[]) => words.flatMap((word, i) => (i ? [word, `${words[i - 1]} ${word}`] : [word]));

function callsOf(command: string): string[] {
  const hooked = ["pre", "post"].filter((when) => command.startsWith(when)).map((when) => command.slice(when.length));
  return [command, ...hooked]
    .filter(Boolean)
    .flatMap((name) => (name.includes(":") ? [name] : ["run", "npm", "yarn"].map((runner) => `${runner} ${name}`)));
}

const callForms = (call: string) => [call, call.replace(" ", '", "')];
const pathForms = (path: string) => {
  const base = posix.basename(path);
  if (isListing(path))
    return path.includes("/")
      ? [`${posix.basename(posix.dirname(path))}/${base}`]
      : ['"', "'", "`", " ", "(", "./"].map((before) => before + base);
  const modules = moduleNames(path).map((name) => `/${posix.basename(name)}`);
  return [base, ...modules.flatMap((name) => ['"', "'", "`", ".js", ".mjs", ".cjs"].map((end) => name + end))];
};
const openForms = (path: string) => [
  ...["/*", "/$", "/{"].map((mark) => posix.dirname(path) + mark),
  ...["*", "}"].map((mark) => mark + (posix.extname(path) || posix.basename(path))),
  ...(isListing(path) ? [] : [posix.basename(path)]),
];

function resolver(tracked: readonly string[]) {
  const files = new Set(tracked);
  const modules = new Map<string, string[]>();
  for (const path of tracked) for (const name of moduleNames(path)) put(modules, name, path);
  const known = new Set([...files, ...modules.keys()].map((path) => posix.basename(path)));
  return (from: string, name: string): { paths: string[]; imported: boolean } => {
    const last = name.slice(name.lastIndexOf("/") + 1);
    if (!known.has(last) && !known.has(stem(last)) && !last.startsWith(".")) return { paths: [], imported: false };
    const beside = posix.join(posix.dirname(from), name);
    if (isRelative(name)) {
      const paths = files.has(beside) ? [beside] : (modules.get(beside) ?? modules.get(stem(beside)));
      if (paths) return { paths, imported: true };
    } else if (files.has(beside)) return { paths: [beside], imported: false };
    const named = tails(posix.normalize(name)).find((tail) => files.has(tail) && (tail.includes("/") || tail === name));
    return { paths: named ? [named] : [], imported: false };
  };
}

function parseManifests(output: string, wanted: string[]) {
  let rest = Buffer.from(output);
  const unreadable: string[] = [];
  const commands = new Map(
    wanted.map((manifest): [string, Commands] => {
      const end = rest.indexOf("\n");
      const header = rest.toString("utf8", 0, end);
      if (header.endsWith(" missing")) {
        rest = rest.subarray(end + 1);
        return [manifest, {}];
      }
      const stop = end + 1 + Number(header.split(" ").at(-1));
      const text = rest.toString("utf8", end + 1, stop);
      rest = rest.subarray(stop + 1);
      try {
        return [manifest, JSON.parse(text).scripts ?? {}];
      } catch (error) {
        unreadable.push(`${manifest} is not readable JSON: ${errMessage(error)}\n`);
        return [manifest, {}];
      }
    }),
  );
  return { commands, unreadable };
}

export async function referencesTo(run: Run, dir: string, checkout: Checkout): Promise<References> {
  const { sha, from, paths, source } = checkout;
  const git = `git -C ${shq(dir)} -c core.quotePath=false`;
  const read = (command: string, input?: string) => readWhole(run, [`${command} || exit`], input);
  const tracked = (await read(`${git} ls-tree -r -z --full-tree --name-only ${sha}`)).split("\0").slice(0, -1);
  const manifests = tracked.filter(isManifest);
  const edited = paths.filter(isManifest);
  const wanted = [
    ...manifests.map((path) => `${sha}:${path}`),
    ...(from ? edited.map((path) => `${from}:${path}`) : []),
  ];
  const { commands, unreadable } = parseManifests(
    wanted.length ? await read(`${git} cat-file --batch`, lines(wanted)) : "",
    wanted,
  );
  const editedCalls = edited.flatMap((path) => {
    const [before = {}, after = {}] = [commands.get(`${from}:${path}`), commands.get(`${sha}:${path}`)];
    const names = Object.keys({ ...before, ...after });
    return names.filter((name) => before[name] !== after[name]).flatMap(callsOf);
  });
  const calls = new Set([
    ...editedCalls,
    ...manifests.flatMap((path) => Object.keys(commands.get(`${sha}:${path}`)!).flatMap(callsOf)),
  ]);

  const resolve = resolver([...new Set([...tracked, ...paths])]);
  const mentions = new Map<string, Mention[]>();
  const importers = new Map<string, string[]>();
  const open: { mention: Mention; name: string }[] = [];
  const seen = new Set<string>();
  const search = async (names: string[], first: boolean): Promise<void> => {
    const forms = names.flatMap((name) =>
      calls.has(name) ? callForms(name) : [...pathForms(name), ...openForms(name)],
    );
    const listings = first ? "" : LISTINGS.map((glob) => shq(`:(top,exclude,glob)**/${glob}`)).join(" ");
    const output = await readWhole(
      run,
      [
        `cat >"$d/forms" || exit`,
        `{ ${git} grep --full-name --heading -nIF -e '' ${sha} -- :/ ':(top,exclude)*-lock.json' ${listings} 2>"$d/said"; echo $? >"$d/code"; } | { LC_ALL=C grep -aF -f "$d/forms"; [ $? -le 1 ] || : >"$d/failed"; } | awk 'index($0, "${sha}:") == 1 { file = $0; next } file { print file; file = "" } { print }' || exit`,
        `code=$(cat "$d/code"); case $(cat "$d/said") in *'error: '*) code=128 ;; esac`,
        `[ ! -e "$d/failed" ] || exit 1`,
        `[ "$code" -le 1 ] || { cat "$d/said" >&2; exit "$code"; }`,
      ],
      lines(new Set([`${sha}:`, ...forms])),
    );
    let path = "";
    for (const hit of output.split("\n")) {
      if (hit.startsWith(`${sha}:`)) path = hit.slice(sha.length + 1);
      const cut = hit.indexOf(":");
      const mention = { path, line: hit.slice(0, cut), text: hit.slice(cut + 1) };
      const at = `${path}:${mention.line}`;
      if (cut < 1 || mention.line === sha || seen.has(at)) continue;
      seen.add(at);
      const words = wordsIn(mention.text);
      for (const call of callsIn(words)) if (calls.has(call)) put(mentions, call, mention);
      for (const name of words.flatMap(pathsIn)) {
        const found = resolve(mention.path, name);
        for (const target of found.paths.filter((path) => path !== mention.path))
          if (found.imported) put(importers, target, mention.path);
          else put(mentions, target, mention);
        if (!found.paths.length) open.push({ mention, name });
      }
    }
  };
  const commandsNaming = new Map<string, string[]>();
  for (const path of manifests)
    for (const [name, command] of Object.entries(commands.get(`${sha}:${path}`)!)) {
      const words = wordsIn(String(command));
      const targets = words.flatMap(pathsIn).flatMap((part) => resolve(path, part).paths);
      for (const target of [...callsIn(words), ...targets])
        for (const call of callsOf(name)) put(commandsNaming, target, call);
    }

  const reachedBy = new Map<string, string | null>([...paths, ...editedCalls].map((name) => [name, null]));
  const changed = new Set(reachedBy.keys());
  const shown = new Map<string, Map<string, string>>();
  const edges = new Set<string>();
  let names = [...changed];
  while (names.length) {
    const first = changed.has(names[0]!);
    await search(names, first);
    const next: string[] = [];
    const reach = (caller: string, imported: string | null) => {
      if (isListing(caller) || reachedBy.has(caller)) return;
      reachedBy.set(caller, imported);
      next.push(caller);
    };
    for (const name of names) {
      const naming = (mentions.get(name) ?? []).filter(({ path }) => first || !isListing(path));
      for (const { path, line, text } of naming)
        if (first || isManifest(path) || !reachedBy.has(path)) {
          shown.set(path, (shown.get(path) ?? new Map<string, string>()).set(line, text));
          if (!isManifest(path)) reach(path, null);
        } else edges.add(`${path} names ${name}`);
      for (const call of commandsNaming.get(name) ?? []) reach(call, null);
      if (naming.length)
        for (let to = name, by = reachedBy.get(to); by; to = by, by = reachedBy.get(to))
          edges.add(`${to} imports ${by}`);
      for (const importer of importers.get(name) ?? []) {
        if (first) edges.add(`${importer} imports ${name}`);
        reach(importer, name);
      }
    }
    names = next;
  }

  const reached = new Map<string, string[]>();
  for (const name of reachedBy.keys())
    for (const key of new Set([posix.basename(name), posix.basename(stem(name))])) put(reached, key, name);
  const files = [...reachedBy.keys()].filter((name) => !calls.has(name)).map(undotted);
  const matched = new Map<string, boolean>();
  const matches = (glob: string) => {
    if (!matched.has(glob))
      matched.set(
        glob,
        files.some((path) => posix.matchesGlob(path, undotted(glob))),
      );
    return matched.get(glob)!;
  };
  const couldName = ({ mention, name }: (typeof open)[number]) => {
    const parts = name.split("/").map((part) => (isOpen(part) && !part.includes("*") ? "*" : part));
    if (isListing(mention.path) || parts.every((part) => !part || isOpen(part))) return false;
    const last = parts.at(-1)!;
    const glob = isRelative(name)
      ? posix.join(posix.dirname(mention.path), parts.join("/"))
      : posix.join("**", ...parts);
    const alike = reached.get(last) ?? (isRelative(name) ? reached.get(stem(last)) : undefined) ?? [];
    if (isOpen(last)) return matches(glob);
    if (!name.includes("/")) return paths.some((path) => posix.basename(path) === name);
    return alike.some((path) => isRelative(name) || posix.matchesGlob(undotted(path), undotted(glob)));
  };
  const unresolved = new Map<string, Map<string, string>>();
  for (const at of open)
    if (couldName(at)) {
      const { path, line, text } = at.mention;
      unresolved.set(path, (unresolved.get(path) ?? new Map<string, string>()).set(line, text));
    }

  const diffs = new Map(
    source.change.body.split("\ndiff --git ").map((file) => {
      const [header, ...body] = file.split("\n");
      return [header!.split(" b/").at(-1)!, new Set(body)];
    }),
  );
  const render = (found: Map<string, Map<string, string>>) =>
    [...found]
      .map(([path, hits]) => {
        const diff = diffs.get(path);
        const unseen = [...hits].filter(([, text]) => !diff?.has(`+${text}`) && !diff?.has(` ${text}`));
        return unseen.length ? `${path}\n${unseen.map(([number, text]) => `${number}:${text}\n`).join("")}` : "";
      })
      .join("");
  return {
    references: render(shown) + [...edges].map((edge) => `${edge}\n`).join(""),
    unresolved: unreadable.join("") + render(unresolved),
  };
}
