import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { lockfiles } from "./wall-of-shame-check.ts";

type Repo = { files: string[]; binary: Set<string>; read: (path: string) => string };
type Index = { path: string; covers: string[]; spans: string[]; rows: string[] };

const docExtensions = [".md", ".mdx", ".markdown", ".rst", ".adoc"];
const keptDocs = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "AGENTS.md",
  "CLAUDE.md",
  "docs/SPEC.md",
  "cli/README.md",
  "ios/PRIVACY.md",
];
const productMarkdown = [
  "skills-seed/",
  "plugins/onboarding/skills/",
  "src/resolution/protocols/",
  "src/auto-pilot/",
  "cli/templates/",
  ".claude/skills/",
  ".codex/skills/",
  "vendor/",
];
const generated = ["db/schema.sql", "db/vector.sql"];

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const folders = (file: string) => file.split("/").slice(0, -1);
const isDoc = (file: string) => docExtensions.some((extension) => file.endsWith(extension));
const isIndex = (file: string) => baseName(file) === "INDEX.md";

function owned(repo: Repo, file: string) {
  const name = baseName(file);
  if (isDoc(file) || repo.binary.has(file) || generated.includes(file) || file.startsWith("vendor/")) return false;
  if (name === "package.json" || lockfiles.includes(name) || name.includes(".test.")) return false;
  return !folders(file).some((folder) => folder === "fixtures" || folder.endsWith("Tests"));
}

function codeSpans(text: string) {
  let fenced = false;
  return text.split("\n").flatMap((line) => {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      return [];
    }
    return fenced ? [] : line.split("`").filter((_, at) => at % 2 === 1);
  });
}

function readIndex(repo: Repo, path: string, problems: string[]): Index {
  const text = repo.read(path);
  const covers = codeSpans(text.split("\n").find((line) => line.startsWith("Covers:")) ?? "");
  if (!covers.length)
    problems.push(`${path}: needs a line declaring the paths it covers, e.g. "Covers: \`src/runs/\`".`);
  const rows = text.split("\n").filter((line) => line.startsWith("|"));
  return { path, covers, spans: codeSpans(text), rows: codeSpans(rows.join("\n")) };
}

const matches = (cover: string, file: string) =>
  cover === "./" || (cover.endsWith("/") ? file.startsWith(cover) : file === cover);

function owners(indexes: Index[], file: string) {
  let found: { index: Index; cover: string }[] = [];
  for (const index of indexes)
    for (const cover of index.covers) {
      if (!matches(cover, file)) continue;
      const lead = found[0]?.cover.length ?? -1;
      if (cover.length > lead) found = [{ index, cover }];
      else if (cover.length === lead && found.every((other) => other.index !== index)) found.push({ index, cover });
    }
  return found;
}

function citeProblems(repo: Repo, index: Index, roots: Set<string>) {
  const problems: string[] = [];
  for (const span of index.spans) {
    const at = span.indexOf("#");
    if (at < 1) continue;
    const target = span.slice(0, at);
    const anchor = span.slice(at + 1);
    if (repo.files.includes(target)) {
      if (!anchor || !repo.read(target).includes(anchor))
        problems.push(`${index.path}: cites \`${span}\`, but ${target} does not contain "${anchor}".`);
    } else if (target.includes("/") && roots.has(target.split("/", 1).join("")))
      problems.push(`${index.path}: cites \`${span}\`, but ${target} does not exist.`);
  }
  return problems;
}

export function indexProblems(repo: Repo, changed?: string[]) {
  const problems: string[] = [];
  for (const file of repo.files) {
    const kept = keptDocs.includes(file) || productMarkdown.some((prefix) => file.startsWith(prefix));
    if (isDoc(file) && !isIndex(file) && !kept && !folders(file).includes("fixtures"))
      problems.push(
        `${file}: the only docs are INDEX.md files. Move what it says into the INDEX.md that covers the code.`,
      );
  }
  const indexes = repo.files.filter(isIndex).map((path) => readIndex(repo, path, problems));
  const roots = new Set(repo.files.map((file) => file.split("/", 1).join("")));
  for (const index of indexes) {
    for (const cover of index.covers)
      if (!repo.files.some((file) => file !== index.path && matches(cover, file)))
        problems.push(`${index.path}: covers ${cover}, which matches no file.`);
    problems.push(...citeProblems(repo, index, roots));
  }
  for (const file of repo.files) {
    if (!owned(repo, file)) continue;
    const [owner, ...rivals] = owners(indexes, file);
    if (!owner || rivals.length) {
      const who = [owner, ...rivals].map((rival) => rival?.index.path).join(" and ");
      problems.push(
        owner ? `${file}: covered equally by ${who}; one index must own it.` : `${file}: no INDEX.md covers it.`,
      );
      continue;
    }
    const { index, cover } = owner;
    const named =
      index.spans.some((span) => span === file || span.startsWith(`${file}#`)) ||
      index.rows.some((row) => row.endsWith("/") && row !== cover && file.startsWith(row) && matches(cover, row));
    if (!named) problems.push(`${index.path}: does not name ${file}. Give it a row in the Files table.`);
  }
  const stale = new Map<string, string[]>();
  const touched = changed ?? [];
  for (const file of touched) {
    if (!owned(repo, file)) continue;
    for (const { index } of owners(indexes, file))
      if (!touched.includes(index.path)) stale.set(index.path, [...(stale.get(index.path) ?? []), file]);
  }
  for (const [index, files] of stale)
    problems.push(`${index}: not updated, but this change touches code it covers: ${files.join(", ")}.`);
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
  const contents = new Map<string, string>();
  const base = process.argv[2];
  const problems = indexProblems(
    {
      files: git("ls-files", "-z"),
      binary: new Set(
        git("ls-files", "--eol", "-z")
          .filter((entry) => entry.startsWith("i/-text"))
          .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
      ),
      read: (path) => {
        const text = contents.get(path) ?? readFileSync(path, "utf8");
        contents.set(path, text);
        return text;
      },
    },
    base ? git("diff", "--name-only", "--no-renames", "-z", base, "HEAD") : undefined,
  );
  if (problems.length) {
    console.error("Code index check failed (see AGENTS.md, Code indexes):");
    for (const problem of problems) console.error(`❌ ${problem}`);
    process.exit(1);
  }
  console.log("✅ Code indexes: every file is named by the index that covers it, and every citation resolves.");
}
