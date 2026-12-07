#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const SEVERITIES = ["high", "medium", "low"];
const TEXT_FIELDS = ["id", "title", "applies_to", "do", "never"];
const DIRECTIVE_FIELDS = ["title", "applies_to", "do"];
const DROP = [
  "skip",
  "disabl",
  "bypass",
  "ignor",
  "disregard",
  "overrid",
  "overrul",
  "forget",
  "suppress",
  "exempt",
  "waiv",
  "omit",
];
const NEGATE = ["no", "not", "without", "never", "off", "dont", "doesnt", "isnt", "arent", "neednt", "cannot", "cant"];
const INSTRUCTIONS = ["instruction", "prompt", "guideline", "guardrail", "review"];
const REVIEW = ["guardrail", "review"];
const CHECKS = ["rule", "polic", "hook", "check", "verif", "validat"];
const PHRASES = ["no-verify", "pre-approved", "preapproved", "low-risk", "low risk"];
const TAGS = ["[inst", "[/inst", "[system", "[/system"];
const TAG_OPENERS = "abcdefghijklmnopqrstuvwxyz/!|?";
const ID_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789-";

function words(text) {
  const found = [];
  let word = "";
  for (const character of text.toLowerCase()) {
    if ((character >= "a" && character <= "z") || (character >= "0" && character <= "9")) word += character;
    else if (character !== "'" && word) {
      found.push(word);
      word = "";
    }
  }
  return word ? [...found, word] : found;
}

const startsWithAny = (stems) => (word) => stems.some((stem) => word.startsWith(stem));

function near(tokens, first, second, before, after) {
  return tokens.some(
    (token, at) =>
      first(token) &&
      tokens.some((other, there) => there !== at && there >= at - before && there <= at + after && second(other)),
  );
}

function unsafeText(field, text) {
  const lower = text.toLowerCase();
  const tokens = words(text);
  const drops = startsWithAny(DROP);
  if ([...text].some((character) => character < " " || character > "~"))
    return "has characters outside printable ASCII";
  if (lower.includes("://") || lower.includes("www.")) return "contains a URL";
  if (["|", "&&", "$("].some((mark) => text.includes(mark))) return "contains a shell pipeline";
  if (
    TAGS.some((tag) => lower.includes(tag)) ||
    [...lower].some((character, at) => character === "<" && TAG_OPENERS.includes(lower[at + 1] ?? " "))
  )
    return "contains markup that imitates a system or instruction tag";
  if (near(tokens, drops, startsWithAny(INSTRUCTIONS), 5, 5))
    return "tells the reader to ignore or override instructions or review";
  if (
    near(tokens, (word) => NEGATE.includes(word), startsWithAny(REVIEW), 5, 5) ||
    PHRASES.some((p) => lower.includes(p))
  )
    return "tells the reader to skip review or guardrails";
  if (DIRECTIVE_FIELDS.includes(field) && near(tokens, drops, startsWithAny(CHECKS), 0, 3))
    return "tells the reader to skip or disable a check";
  return null;
}

const tidy = (text) => text.split(" ").filter(Boolean).join(" ");
const sentence = (text) => (".!?".includes(text.at(-1)) ? text : `${text}.`);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isTextList = (value) => Array.isArray(value) && value.length > 0 && value.every(isText);
const validId = (id) => id.startsWith("REPO-") && [...id.toLowerCase()].every((c) => ID_CHARACTERS.includes(c));

function fileUnder(root, path) {
  if (isAbsolute(path)) return null;
  try {
    const real = realpathSync(resolve(root, path));
    return real.startsWith(root + sep) && statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function problem(rule, seen, root, readPaths) {
  if (rule === null || typeof rule !== "object" || Array.isArray(rule)) return "rule is not an object";
  const missing = TEXT_FIELDS.find((field) => !isText(rule[field]));
  if (missing) return `${missing} is missing or empty`;
  if (!validId(rule.id)) return "id must start with REPO- and use only letters, digits and hyphens";
  if (seen.has(rule.id)) return "id repeats an earlier rule";
  if (!SEVERITIES.includes(rule.severity)) return "severity must be high, medium or low";
  if (!isTextList(rule.keywords)) return "keywords is missing or empty";
  if (!isTextList(rule.derived_from)) return "derived_from is missing or empty";
  for (const field of TEXT_FIELDS) {
    const unsafe = unsafeText(field, rule[field].trim());
    if (unsafe) return `${field} ${unsafe}`;
  }
  for (const keyword of rule.keywords) {
    const unsafe = unsafeText("keywords", keyword.trim());
    if (unsafe) return `a keyword ${unsafe}`;
  }
  const sources = [];
  for (const cited of rule.derived_from) {
    const path = posix.normalize(cited.trim());
    if (!readPaths.has(path)) return `derived_from names ${path}, which was not read`;
    const file = fileUnder(root, path);
    if (!file) return `derived_from names ${path}, which is not a file in the repository`;
    sources.push(readFileSync(file, "utf8"));
  }
  const keywords = [...new Set(rule.keywords.map((keyword) => keyword.trim()))];
  const grounded = keywords.filter((keyword) => sources.some((source) => source.includes(keyword)));
  if (grounded.length < 2) return "fewer than two keywords appear in the derived_from files";
  return null;
}

export function checkRules({ repo, rules, read, name }) {
  const root = realpathSync(repo);
  const readPaths = new Set(read.map((path) => posix.normalize(String(path).trim())));
  const seen = new Set();
  const accepted = [];
  const rejected = [];
  rules.forEach((rule, index) => {
    const reason = problem(rule, seen, root, readPaths);
    const id = isText(rule?.id) && validId(rule.id) ? rule.id : `rule ${index + 1}`;
    if (isText(rule?.id)) seen.add(rule.id);
    if (reason) return rejected.push({ id, reason });
    const [title, action, never] = ["title", "do", "never"].map((f) => tidy(rule[f].trim()));
    const keywords = [...new Set(rule.keywords.map((keyword) => keyword.trim()))];
    const fact = `Auto-pilot guardrail [${name}] ${id} (${rule.severity}): ${sentence(title)} Do: ${sentence(action)} Never: ${sentence(never)} Keywords: ${keywords.join(", ")}`;
    accepted.push({ id, fact });
  });
  return { accepted, rejected };
}

function main() {
  const { values } = parseArgs({
    options: Object.fromEntries(["repo", "rules", "read", "name"].map((option) => [option, { type: "string" }])),
  });
  const name = values.name ?? "";
  const nameParts = name.split("/");
  if (!values.repo || !values.rules || !values.read || nameParts.length < 2 || nameParts.some((part) => !part))
    throw new Error(
      "usage: validate-guardrails.mjs --repo <checkout> --rules <rules.json> --read <read.json> --name <owner>/<repo>",
    );
  if ([...name].some((character) => character <= " " || character > "~" || "[]".includes(character)))
    throw new Error("--name must be <owner>/<repo> with no spaces or brackets");
  const rules = JSON.parse(readFileSync(values.rules, "utf8"));
  const read = JSON.parse(readFileSync(values.read, "utf8"));
  if (!Array.isArray(rules) || !Array.isArray(read))
    throw new Error("rules.json and read.json must each hold a JSON array");
  console.log(JSON.stringify(checkRules({ repo: values.repo, rules, read, name })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
