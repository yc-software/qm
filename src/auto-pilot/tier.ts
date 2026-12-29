const protectedDirectories = new Set(
  ".github .gitlab .auto-pilot auto-pilot workflows infra infrastructure deploy deployment terraform helm k8s kubernetes auth authentication authorization security secrets credentials crypto migrations".split(
    " ",
  ),
);
const protectedNames = new Set("codeowners owners owners_aliases maintainers".split(" "));
const LINK_MODES = ["120000", "160000"];

export const protectedPaths = {
  directories: [...protectedDirectories],
  names: [...protectedNames],
  prefixes: ["dockerfile", "compose.", ".gitlab-ci", ".env"],
  suffixes: [".tf", ".tfvars"],
  modes: LINK_MODES,
};

export interface Tier {
  label: "review" | "needs-human";
  reasons: string[];
  decision?: "low-risk" | "needs-human";
  reason?: string;
}

function protectedPath(path: string) {
  const parts = path.toLowerCase().split("/");
  const name = parts.pop()!;
  return (
    protectedNames.has(name) ||
    protectedPaths.prefixes.some((prefix) => name.startsWith(prefix)) ||
    protectedPaths.suffixes.some((suffix) => name.endsWith(suffix)) ||
    parts.some((part) => protectedDirectories.has(part))
  );
}

function changes(rawDiff: string) {
  const fields = rawDiff.split("\0");
  const found: Array<{ paths: string[]; link: boolean }> = [];
  for (let at = 0; at < fields.length; at++) {
    if (!fields[at]!.startsWith(":")) continue;
    const [oldMode, newMode, , , status = ""] = fields[at]!.slice(1).split(" ");
    found.push({
      paths: "RC".includes(status[0] ?? "") ? [fields[++at]!, fields[++at]!] : [fields[++at]!],
      link: [oldMode, newMode].some((mode) => LINK_MODES.includes(mode ?? "")),
    });
  }
  return found;
}

export const changedPaths = (rawDiff: string) => [...new Set(changes(rawDiff).flatMap(({ paths }) => paths))];

export function tierOf(rawDiff: string): Tier {
  const held: string[] = [];
  const allowed: string[] = [];
  for (const { paths, link } of changes(rawDiff)) {
    for (const path of paths) {
      const shown = paths.length > 1 && path === paths[0] ? `${path} (renamed to ${paths[1]})` : path;
      if (link) held.push(`${shown}: symbolic link or submodule`);
      else if (protectedPath(path)) held.push(`${shown}: protected authentication, security or infrastructure path`);
      else allowed.push(shown);
    }
  }
  if (held.length) return { label: "needs-human", reasons: held };
  return { label: "review", reasons: allowed.length ? allowed : ["no changed files between the base and HEAD"] };
}
