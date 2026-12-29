import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { forEachConcurrent } from "../src/util/async.ts";
import { errMessage } from "../src/util/errors.ts";

type Locked = { name?: string; version?: string; resolved?: string };

const REGISTRY = "https://registry.npmjs.org/";
const NPM_DEFAULT_SOCKETS = 15;
const LOOKUP_MS = 15_000;
const DAY_MS = 86_400_000;

function releases(lock: string | undefined): Map<string, Set<string>> {
  const { packages = {} } = JSON.parse(lock ?? "{}") as { packages?: Record<string, Locked> };
  const versions = new Map<string, Set<string>>();
  for (const [path, { name = path.split("node_modules/").at(-1)!, version, resolved }] of Object.entries(packages))
    if (version && resolved?.startsWith(REGISTRY)) versions.set(name, (versions.get(name) ?? new Set()).add(version));
  return versions;
}

export function newReleases(changes: Array<{ before?: string; after: string }>): Map<string, Set<string>> {
  const added = new Map<string, Set<string>>();
  for (const { before, after } of changes) {
    const known = releases(before);
    for (const [name, versions] of releases(after)) {
      const fresh = [...versions].filter((version) => !known.get(name)?.has(version));
      if (fresh.length) added.set(name, new Set([...(added.get(name) ?? []), ...fresh]));
    }
  }
  return added;
}

export async function ageWarnings(
  name: string,
  versions: Iterable<string>,
  minimumDays: number,
  now: number,
  lookUp: typeof fetch = fetch,
): Promise<string[]> {
  const undated = (version: string, why: string) => `Could not check when ${name}@${version} was released: ${why}`;
  try {
    const response = await lookUp(REGISTRY + encodeURIComponent(name), { signal: AbortSignal.timeout(LOOKUP_MS) });
    if (!response.ok) throw new Error(`the registry answered HTTP ${response.status}`);
    const { time = {} } = (await response.json()) as { time?: Record<string, string> };
    return [...versions].flatMap((version) => {
      const days = (now - Date.parse(time[version] ?? "")) / DAY_MS;
      if (Number.isNaN(days)) return [undated(version, "the registry gave no release date")];
      if (days >= minimumDays) return [];
      return [
        `${name}@${version} was released ${days.toFixed(1)} days ago. This repository waits ${minimumDays} days before using a new release.`,
      ];
    });
  } catch (error) {
    return [...versions].map((version) => undated(version, errMessage(error)));
  }
}

export const annotation = (text: string) =>
  `::warning title=New package release::${text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;

if (import.meta.main) {
  const base = process.argv[2] ?? "HEAD^1";
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: Infinity });
  const minimumDays = Number(parseEnv(readFileSync(".npmrc", "utf8"))["min-release-age"]);
  if (!minimumDays) throw new Error(".npmrc sets no min-release-age");
  const changed = (filter: string) =>
    git(
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      `--diff-filter=${filter}`,
      base,
      "HEAD",
      "--",
      ":(glob)**/package-lock.json",
    )
      .split("\0")
      .filter(Boolean);
  const after = (path: string) => git("show", `HEAD:${path}`);
  const added = newReleases([
    ...changed("A").map((path) => ({ after: after(path) })),
    ...changed("M").map((path) => ({ before: git("show", `${base}:${path}`), after: after(path) })),
  ]);
  let count = 0;
  await forEachConcurrent([...added], NPM_DEFAULT_SOCKETS, async ([name, versions]) => {
    for (const warning of await ageWarnings(name, versions, minimumDays, Date.now())) {
      count++;
      console.log(annotation(warning));
    }
  });
  console.log(`Checked the release dates of ${added.size} packages with new versions: ${count} warnings.`);
}
