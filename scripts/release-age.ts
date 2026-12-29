import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { errMessage } from "../src/util/errors.ts";

type Locked = { name?: string; version?: string; resolved?: string };
type Release = { name: string; version: string };

const REGISTRY = "https://registry.npmjs.org/";
const DAY_MS = 86_400_000;
const LOOKUPS_AT_ONCE = 8;

export function newReleases(before: string | undefined, after: string): Release[] {
  const releases = (lock: string | undefined) => {
    const { packages = {} } = JSON.parse(lock ?? "{}") as { packages?: Record<string, Locked> };
    return new Map(
      Object.entries(packages).flatMap(([path, { name = path.split("node_modules/").at(-1)!, version, resolved }]) =>
        version && resolved?.startsWith(REGISTRY) ? [[`${name}@${version}`, { name, version }] as const] : [],
      ),
    );
  };
  const known = releases(before);
  return [...releases(after)].flatMap(([id, release]) => (known.has(id) ? [] : [release]));
}

export async function ageWarning(
  { name, version }: Release,
  minimumDays: number,
  now: number,
  lookUp: typeof fetch = fetch,
): Promise<string | undefined> {
  const id = `${name}@${version}`;
  try {
    const response = await lookUp(REGISTRY + encodeURIComponent(name), { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`the registry answered HTTP ${response.status}`);
    const { time } = (await response.json()) as { time?: Record<string, string> };
    const days = (now - Date.parse(time?.[version] ?? "")) / DAY_MS;
    if (Number.isNaN(days)) throw new Error("the registry gave no release date");
    if (days >= minimumDays) return undefined;
    return `${id} was released ${days.toFixed(1)} days ago. This repository waits ${minimumDays} days before using a new release.`;
  } catch (error) {
    return `Could not check when ${id} was released: ${errMessage(error)}`;
  }
}

export const annotation = (text: string) =>
  `::warning title=New package release::${text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`;

if (import.meta.main) {
  const base = process.argv[2] ?? "HEAD^1";
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  const minimumDays = Number(/^min-release-age=(\d+)$/m.exec(readFileSync(".npmrc", "utf8"))?.[1]);
  if (!minimumDays) throw new Error(".npmrc sets no min-release-age");
  const lockfiles = (ref: string) =>
    git("ls-tree", "-r", "-z", "--name-only", ref)
      .split("\0")
      .filter((path) => path.split("/").at(-1) === "package-lock.json");
  const old = new Set(lockfiles(base));
  const found = new Map<string, Release>();
  for (const path of lockfiles("HEAD")) {
    const before = old.has(path) ? git("show", `${base}:${path}`) : undefined;
    for (const release of newReleases(before, git("show", `HEAD:${path}`)))
      found.set(`${release.name}@${release.version}`, release);
  }
  const releases = [...found.values()];
  let warnings = 0;
  for (let at = 0; at < releases.length; at += LOOKUPS_AT_ONCE) {
    const batch = releases.slice(at, at + LOOKUPS_AT_ONCE);
    for (const warning of await Promise.all(batch.map((release) => ageWarning(release, minimumDays, Date.now())))) {
      if (!warning) continue;
      warnings++;
      console.log(annotation(warning));
    }
  }
  console.log(`Checked the release date of ${releases.length} new package versions: ${warnings} warnings.`);
}
