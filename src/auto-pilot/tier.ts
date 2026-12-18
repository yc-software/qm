const protectedDirectories = new Set(
  ".auto-pilot .claude .codex .cursor .agents .github .gitlab .husky skills skills-seed prompts auto-pilot workflows scripts auth authentication authorization security secrets credentials crypto infra infrastructure deploy deployment migrations terraform helm k8s kubernetes".split(
    " ",
  ),
);
const protectedNames = new Set(
  "codeowners owners owners_aliases maintainers agents.md claude.md gemini.md skill.md copilot-instructions.md .cursorrules .windsurfrules .clinerules package.json package-lock.json npm-shrinkwrap.json pnpm-lock.yaml yarn.lock gemfile gemfile.lock cargo.toml cargo.lock go.mod go.sum pyproject.toml poetry.lock uv.lock makefile justfile .gitattributes .gitmodules .npmrc".split(
    " ",
  ),
);
const LINK_MODES = ["120000", "160000"];

export const protectedPaths = {
  directories: [...protectedDirectories],
  names: [...protectedNames],
  prefixes: ["dockerfile", "compose.", ".env"],
  suffixes: [".tf", ".tfvars"],
  modes: LINK_MODES,
};

export interface Tier {
  label: "review" | "needs-human";
  reasons: string[];
  decision?: "low-risk" | "needs-human";
  reason?: string;
}

function protectedPath(path: string): boolean {
  const segments = path.split("/");
  const name = segments.at(-1)!.toLowerCase();
  return (
    protectedNames.has(name) ||
    protectedPaths.prefixes.some((prefix) => name.startsWith(prefix)) ||
    protectedPaths.suffixes.some((suffix) => name.endsWith(suffix)) ||
    segments.slice(0, -1).some((part) => protectedDirectories.has(part.toLowerCase()))
  );
}

export function tierOf(rawDiff: string): Tier {
  const fields = rawDiff.split("\0");
  const held: string[] = [];
  const allowed: string[] = [];
  for (let at = 0; at < fields.length; at++) {
    if (!fields[at]!.startsWith(":")) continue;
    const [oldMode, newMode, , , status = ""] = fields[at]!.slice(1).split(" ");
    const paths = "RC".includes(status[0] ?? "") ? [fields[++at]!, fields[++at]!] : [fields[++at]!];
    const link = [oldMode, newMode].some((mode) => LINK_MODES.includes(mode ?? ""));
    for (const path of paths) {
      const shown = paths.length > 1 && path === paths[0] ? `${path} (renamed to ${paths[1]})` : path;
      if (link) held.push(`${shown}: symbolic link or submodule`);
      else if (protectedPath(path)) held.push(`${shown}: protected authentication, security or infrastructure path`);
      else allowed.push(`${shown}: for the tier reviewer to judge`);
    }
  }
  if (held.length) return { label: "needs-human", reasons: held };
  return { label: "review", reasons: allowed.length ? allowed : ["no changed files between the base and HEAD"] };
}
