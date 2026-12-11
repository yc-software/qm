const list = (...groups: string[]) => groups.flatMap((group) => group.split(" "));

const INSTRUCTION_DIRS = list(".auto-pilot .claude .codex .cursor .agents .github .gitlab skills skills-seed prompts");
const INSTRUCTION_NAMES = list(
  "codeowners owners owners_aliases maintainers agents.md claude.md gemini.md skill.md copilot-instructions.md",
  ".cursorrules .windsurfrules .clinerules",
);
const ALLOWED_ENDS = list(
  ".md .markdown .rst .adoc",
  ".css .scss .sass .less .styl",
  ".html .htm .html.erb .html.haml .html.slim .liquid .hbs .mustache .njk",
);
const COMPONENT_ENDS = list(".jsx .tsx .vue .svelte");
const COMPONENT_DIRS = list("components views");
const TEST_DIRS = list("test tests spec specs __tests__ __mocks__ e2e cypress playwright");
const TEST_WORDS = list("test tests spec specs stories story");
const DOC_NAMES = list("readme changelog license licence contributing authors notice copying");
const LINK_MODES = list("120000 160000");

export interface Tier {
  label: "review" | "needs-human";
  reasons: string[];
  decision?: "low-risk" | "needs-human";
  reason?: string;
}

function heldBecause(path: string): string | undefined {
  const dirs = path.toLowerCase().split("/");
  const name = dirs.pop()!;
  if (dirs.some((dir) => INSTRUCTION_DIRS.includes(dir)) || INSTRUCTION_NAMES.includes(name))
    return "guardrail, code-owner, CI or agent instruction file";
  const parts = name.split(".").flatMap((part) => part.split("-").flatMap((piece) => piece.split("_")));
  if (dirs.some((dir) => TEST_DIRS.includes(dir)) || parts.some((part) => TEST_WORDS.includes(part)))
    return "a test, which runs in CI";
  const stem = name.split(".")[0]!;
  const docName = DOC_NAMES.includes(stem) && (name === stem || name === `${stem}.txt`);
  const component =
    COMPONENT_ENDS.some((end) => name.endsWith(end)) && dirs.some((dir) => COMPONENT_DIRS.includes(dir));
  return ALLOWED_ENDS.some((end) => name.endsWith(end)) || docName || component
    ? undefined
    : "not docs, styles or a view";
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
      const reason = link ? "symbolic link or submodule" : heldBecause(path);
      if (reason) held.push(`${shown}: ${reason}`);
      else allowed.push(`${shown}: docs, styles or a view, for the tier reviewer to judge`);
    }
  }
  if (held.length) return { label: "needs-human", reasons: held };
  return { label: "review", reasons: allowed.length ? allowed : ["no changed files between the base and HEAD"] };
}
