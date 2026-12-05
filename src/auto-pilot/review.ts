import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DurableMap } from "../persistence/durable-map.ts";
import { shq } from "../util/shell.ts";
import type { Tier } from "./tier.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
export const REVIEWER_PROMPT = read("./reviewer.md");
export const TIER_REVIEWER_PROMPT = read("./tier-reviewer.md");
const GENERIC_GUARDRAILS = read("../../skills-seed/auto-pilot/generic-guardrails.md");

export interface Finding {
  file: string;
  line: number;
  guardrail: string;
  severity: string;
  why: string;
  fix: string;
}

interface Waiver {
  finding: string;
  reason: string;
  by: string;
  at: number;
}

export interface ReviewRecord {
  id: string;
  kind: "commit" | "content";
  repo?: string;
  base?: string;
  verdict: "accept" | "request-changes";
  findings: Finding[];
  waivers?: Waiver[];
  tier?: Tier;
  answer: string;
  model: string;
  by: string;
  at: number;
}

export type ReviewStore = Pick<DurableMap<ReviewRecord>, "get" | "put" | "update">;

interface Document {
  name: string;
  body: string;
}

export interface ReviewSource {
  change: Document;
  files: Document[];
  carried: Document[];
  facts: string[];
}

const document = ({ name, body }: Document) => `<document name="${name}">\n${body.trimEnd()}\n</document>`;

export function reviewPrompt(source: ReviewSource): string {
  return [
    { name: "generic guardrails", body: GENERIC_GUARDRAILS },
    ...source.carried,
    ...(source.facts.length ? [{ name: "repo guardrails: memory facts", body: source.facts.join("\n") }] : []),
    source.change,
    ...source.files,
  ]
    .map(document)
    .join("\n\n");
}

export function endingJson(answer: string, key: string): Record<string, unknown> {
  const end = answer.lastIndexOf("}");
  for (let start = answer.indexOf("{"); start !== -1 && start < end; start = answer.indexOf("{", start + 1)) {
    try {
      const value = JSON.parse(answer.slice(start, end + 1));
      if (value && typeof value === "object" && key in value) return value;
    } catch {
      continue;
    }
  }
  throw new Error(`the reviewer's answer does not end with a JSON object carrying ${key}: ${answer}`);
}

const str = (value: unknown) => (typeof value === "string" ? value : "");

export function parseReview(answer: string): Pick<ReviewRecord, "verdict" | "findings" | "answer"> {
  const { verdict, findings: listed } = endingJson(answer, "verdict");
  if (!Array.isArray(listed)) throw new Error(`the reviewer's findings are not a list: ${answer}`);
  const findings = listed.map((f: Record<string, unknown>): Finding => ({
    file: str(f.file),
    line: typeof f.line === "number" ? f.line : 0,
    guardrail: str(f.guardrail),
    severity: str(f.severity),
    why: str(f.why),
    fix: str(f.fix),
  }));
  return { verdict: verdict === "accept" && !findings.length ? "accept" : "request-changes", findings, answer };
}

export const findingText = (f: Finding) => `${f.file}:${f.line} ${f.guardrail} (${f.severity}): ${f.why}`;

export function cleared(record: ReviewRecord | null): boolean {
  if (!record) return false;
  if (record.verdict === "accept") return true;
  const waived = new Set(record.waivers?.map((w) => w.finding));
  return record.findings.length > 0 && record.findings.every((f) => waived.has(findingText(f)));
}

export const mergeable = (record: ReviewRecord | null) =>
  record?.verdict === "accept" && record.tier?.decision === "low-risk";

function repoName(remote: string, dir: string): string {
  const url = remote.trim();
  const bare = url.endsWith(".git") ? url.slice(0, -4) : url;
  const scheme = bare.indexOf("://");
  const path =
    scheme >= 0
      ? bare
          .slice(scheme + 3)
          .split("/")
          .slice(1)
          .join("/")
      : bare.split(":").at(-1)!;
  const parts = path.split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : `local/${dir.split("/").filter(Boolean).at(-1) ?? "repo"}`;
}

export function repoFacts(lines: readonly string[], repo: string): string[] {
  const prefix = `auto-pilot guardrail [${repo.toLowerCase()}]`;
  const out = new Set<string>();
  for (const line of lines) {
    const at = line.toLowerCase().indexOf(prefix);
    if (at >= 0) out.add(line.slice(at).trim());
  }
  return [...out];
}

export type Run = (command: string) => Promise<{ stdout: string; stderr: string; code: number }>;

async function ok(run: Run, command: string): Promise<string> {
  const r = await run(command);
  if (r.code !== 0) throw new Error(`${command} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return r.stdout;
}

export interface Checkout {
  sha: string;
  raw: string;
  repo: string;
  base: string;
  source: Omit<ReviewSource, "facts">;
}

export async function readCheckout(run: Run, dir: string, base: string): Promise<Checkout> {
  const git = `git -C ${shq(dir)} -c core.quotePath=false`;
  const [sha = "", baseSha = "", top = ""] = (
    await ok(run, `${git} rev-parse HEAD ${shq(`${base}^{commit}`)} --show-toplevel`)
  ).split("\n");
  const origin = await run(`${git} config --get remote.origin.url`);
  if (origin.code > 1) throw new Error(`git config --get remote.origin.url failed: ${origin.stderr.trim()}`);
  const marker = `--qm-auto-pilot-${randomBytes(8).toString("hex")}--`;
  const section = (name: string) => `printf '\\n%s %s\\n' ${shq(marker)} ${shq(name)}`;
  const each = (list: string, rev: string, label: string) =>
    `${list} | while IFS= read -r p; do printf '\\n%s %s%s\\n' ${shq(marker)} ${shq(label)} "$p"; ${git} show "${rev}:$p" || exit; done || exit`;
  const read = await ok(
    run,
    [
      section("raw"),
      `${git} diff --raw -z --find-renames --no-ext-diff --no-textconv ${baseSha}...${sha} || exit`,
      section(`git diff ${base}...HEAD`),
      `${git} diff --find-renames ${baseSha}...${sha} || exit`,
      each(
        `{ ${git} ls-tree --name-only ${sha} -- AGENTS.md CLAUDE.md && ${git} diff --name-only --diff-filter=d --find-renames ${baseSha}...${sha}; } | sort -u`,
        sha,
        "checkout: ",
      ),
      each(`${git} ls-tree -r --name-only ${baseSha} -- .auto-pilot`, baseSha, "repo guardrails: "),
    ].join("\n"),
  );
  const [raw, change, ...rest] = read
    .split(`\n${marker} `)
    .slice(1)
    .map((part) => {
      const nl = part.indexOf("\n");
      return { name: part.slice(0, nl), body: part.slice(nl + 1) };
    });
  return {
    sha,
    raw: raw!.body,
    repo: repoName(origin.stdout, top),
    base,
    source: {
      change: change!,
      files: rest.filter((d) => d.name.startsWith("checkout: ")),
      carried: rest.filter((d) => d.name.startsWith("repo guardrails: ")),
    },
  };
}
