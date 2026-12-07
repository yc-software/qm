#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const list = (...groups) => groups.flatMap((group) => group.split(" "));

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

export function classify(path) {
  const dirs = path.toLowerCase().split("/");
  const name = dirs.pop();
  if (dirs.some((dir) => INSTRUCTION_DIRS.includes(dir)) || INSTRUCTION_NAMES.includes(name))
    return { class: "held", reason: "guardrail, code-owner, CI or agent instruction file" };
  const parts = name.split(".").flatMap((part) => part.split("-").flatMap((piece) => piece.split("_")));
  if (dirs.some((dir) => TEST_DIRS.includes(dir)) || parts.some((part) => TEST_WORDS.includes(part)))
    return { class: "held", reason: "a test, which runs in CI" };
  const stem = name.split(".")[0];
  const docName = DOC_NAMES.includes(stem) && (name === stem || name === `${stem}.txt`);
  const component =
    COMPONENT_ENDS.some((end) => name.endsWith(end)) && dirs.some((dir) => COMPONENT_DIRS.includes(dir));
  if (ALLOWED_ENDS.some((end) => name.endsWith(end)) || docName || component)
    return { class: "allowed", reason: "docs, styles or a view, for the tier reviewer to judge" };
  return { class: "held", reason: "not docs, styles or a view" };
}

function kindOf(change, path) {
  if (change.link) return { class: "held", reason: "symbolic link or submodule" };
  return classify(path);
}

export function tier(changes) {
  const rows = changes.flatMap((change) =>
    (change.from ? [change.from, change.path] : [change.path]).map((path) => {
      const moved = path === change.from;
      const kind = kindOf(change, path);
      return {
        file: { path, class: kind.class, added: moved ? 0 : change.added, removed: moved ? 0 : change.removed },
        reason: `${path}${moved ? ` (renamed to ${change.path})` : ""}: ${kind.reason}`,
      };
    }),
  );
  const files = rows.map((row) => row.file);
  const reasonsFor = (...classes) => rows.filter((row) => classes.includes(row.file.class)).map((row) => row.reason);
  const held = reasonsFor("held");
  if (held.length > 0) return { label: "needs-human", reasons: held, files };
  if (files.length === 0) return { label: "review", reasons: ["no changed files between the base and HEAD"], files };
  return { label: "review", reasons: reasonsFor("allowed"), files };
}

function changedFiles(repo, base) {
  const range = `${base}...HEAD`;
  const options = ["--raw", "--numstat", "-z", "--find-renames", "--no-ext-diff", "--no-textconv"];
  const output = execFileSync("git", ["-C", repo, "diff", ...options, range], {
    encoding: "utf8",
    maxBuffer: Infinity,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const fields = output.split("\0");
  const links = new Set();
  const changes = [];
  for (let at = 0; at < fields.length; at++) {
    if (fields[at].startsWith(":")) {
      const [oldMode, newMode, , , status] = fields[at].slice(1).split(" ");
      const paths = "RC".includes(status[0]) ? [fields[++at], fields[++at]] : [fields[++at]];
      if ([oldMode, newMode].some((mode) => LINK_MODES.includes(mode))) paths.forEach((path) => links.add(path));
      continue;
    }
    const [added, removed, ...rest] = fields[at].split("\t");
    if (removed === undefined) continue;
    const counts = { added: Number(added) || 0, removed: Number(removed) || 0 };
    const path = rest.join("\t");
    if (path) changes.push({ path, ...counts });
    else changes.push({ from: fields[++at], path: fields[++at], ...counts });
  }
  return changes.map((change) => ({ ...change, link: links.has(change.path) || links.has(change.from) }));
}

function main() {
  const { values } = parseArgs({
    options: { repo: { type: "string" }, base: { type: "string" } },
  });
  if (!values.repo || !values.base || values.base.startsWith("-"))
    throw new Error("usage: tier.mjs --repo <checkout> --base <ref>");
  console.log(JSON.stringify(tier(changedFiles(values.repo, values.base))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
