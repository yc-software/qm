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
  where: string;
  file?: string;
  line?: number;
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

type ReviewSubject = { kind: "commit"; repo: string; base: string | null; from: string | null } | { kind: "content" };

export interface ReviewRecord {
  id: string;
  subject: ReviewSubject;
  verdict: "accept" | "request-changes";
  findings: Finding[];
  waivers?: Waiver[];
  tier?: Tier;
  approvalRevision?: string;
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
  material: Document[];
  carried: Document[];
  facts: string[];
}

const document = ({ name, body }: Document) => `<document name="${name}">\n${body.trimEnd()}\n</document>`;

export function tierPrompt(repo: string, change: Document, organizationOverrides: string[]) {
  return JSON.stringify({ repo: repo.toLowerCase(), organizationOverrides, change });
}

export function reviewPrompt(source: ReviewSource): string {
  return [
    { name: "generic guardrails", body: GENERIC_GUARDRAILS },
    ...source.carried,
    ...(source.facts.length ? [{ name: "repo guardrails: memory facts", body: source.facts.join("\n") }] : []),
    source.change,
    ...source.material,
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
  throw new Error(
    `the reviewer's answer does not end with a JSON object carrying ${key} (${answer.length} characters)`,
  );
}

const str = (value: unknown) => (typeof value === "string" ? value : "");

export function parseReview(answer: string): Pick<ReviewRecord, "verdict" | "findings" | "answer"> {
  const { verdict, findings: listed } = endingJson(answer, "verdict");
  if (!Array.isArray(listed)) throw new Error(`the reviewer's findings are not a list: ${answer}`);
  const findings = listed.map((f: Record<string, unknown>): Finding => {
    const file = str(f.file);
    const line = typeof f.line === "number" ? f.line : 0;
    return {
      where: str(f.where) || `${file}:${line}`,
      ...(file ? { file, line } : {}),
      guardrail: str(f.guardrail),
      severity: str(f.severity),
      why: str(f.why),
      fix: str(f.fix),
    };
  });
  return { verdict: verdict === "accept" && !findings.length ? "accept" : "request-changes", findings, answer };
}

export const findingText = (f: Finding) => `${f.where} ${f.guardrail} (${f.severity}): ${f.why}`;

export function cleared(record: ReviewRecord | null): boolean {
  if (!record) return false;
  if (record.verdict === "accept") return true;
  const waived = new Set(record.waivers?.map((w) => w.finding));
  return record.findings.length > 0 && record.findings.every((f) => waived.has(findingText(f)));
}

export const mergeable = (record: ReviewRecord | null) =>
  record?.verdict === "accept" && record.tier?.decision === "low-risk";

const GITLAB = "gitlab.com";

export type CredentialHost = (handle: string) => Promise<string | undefined>;

async function repoName(
  remote: string,
  dir: string,
  credentialHost: CredentialHost,
  gitProxy: string | undefined,
): Promise<string> {
  const url = remote.trim();
  const bare = url.endsWith(".git") ? url.slice(0, -4) : url;
  const scheme = bare.indexOf("://");
  const address = scheme >= 0 ? bare.slice(scheme + 3) : bare;
  const cut = address.indexOf(scheme >= 0 ? "/" : ":");
  const path = address.slice(cut + 1);
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return `local/${dir.split("/").filter(Boolean).at(-1) ?? "repo"}`;
  const [handle, ...proxied] = gitProxy && bare.startsWith(gitProxy) ? bare.slice(gitProxy.length).split("/") : [];
  const named = handle
    ? await credentialHost(decodeURIComponent(handle))
    : address.slice(0, Math.max(cut, 0)).split("@").at(-1)!;
  if (named === undefined)
    throw new Error(
      `QM could not find the git credential ${decodeURIComponent(handle!)} named in remote.origin.url, so it cannot tell which host this repository is on. Point origin at a credential this person can use here`,
    );
  const host = named.trim().toLowerCase().split(":")[0]!;
  if (host !== GITLAB && !host.endsWith(`.${GITLAB}`)) return parts.slice(-2).join("/");
  return [GITLAB, ...(handle ? proxied : parts)].join("/");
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
  base: string | null;
  from: string | null;
  source: Omit<ReviewSource, "facts">;
}

const ascii = (text: string) => {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) n++;
  return n;
};

export async function readCheckout(
  run: Run,
  dir: string,
  base: string | undefined,
  credentialHost: CredentialHost,
  gitProxy?: string,
): Promise<Checkout> {
  const git = `git -C ${shq(dir)} -c core.quotePath=false`;
  const [sha = "", top = "", baseSha = ""] = (
    await ok(run, `${git} rev-parse HEAD --show-toplevel${base ? ` ${shq(`${base}^{commit}`)}` : ""}`)
  ).split("\n");
  const from = base ? (await ok(run, `${git} merge-base ${baseSha} ${sha}`)).trim() : null;
  if (from === sha)
    throw new Error(
      `${base} already contains HEAD, so there is no change to review: give the freshly fetched branch this change merges into`,
    );
  const start = from ?? (await ok(run, `${git} hash-object -t tree /dev/null`)).trim();
  const origin = await run(`${git} config --get remote.origin.url`);
  if (origin.code > 1) throw new Error(`git config --get remote.origin.url failed: ${origin.stderr.trim()}`);
  const marker = `--qm-auto-pilot-${randomBytes(8).toString("hex")}--`;
  const section = (name: string) => `printf '\\n%s %s\\n' ${shq(marker)} ${shq(name)}`;
  const each = (list: string, rev: string, label: string) =>
    `${list} | while IFS= read -r p; do printf '\\n%s %s%s\\n' ${shq(marker)} ${shq(label)} "$p"; ${git} show "${rev}:$p" || exit; done || exit`;
  const sections = [
    section("raw"),
    `${git} diff --raw -z --find-renames --no-ext-diff --no-textconv ${start} ${sha} || exit`,
    section(base ? `git diff ${base}...HEAD` : "git diff of every tracked file at HEAD (no base, so the whole tree)"),
    `${git} diff --find-renames --no-ext-diff --no-textconv ${start} ${sha} || exit`,
    each(
      `{ ${git} ls-tree --name-only ${sha} -- AGENTS.md CLAUDE.md && ${git} diff --name-only --diff-filter=d --find-renames ${start} ${sha}; } | sort -u`,
      sha,
      "checkout: ",
    ),
    ...(baseSha ? [each(`${git} ls-tree -r --name-only ${baseSha} -- .auto-pilot`, baseSha, "repo guardrails: ")] : []),
  ];
  const output = await ok(
    run,
    [
      `f=$(mktemp) || exit`,
      `trap 'rm -f "$f"' EXIT`,
      `{`,
      ...sections,
      `} >"$f" || exit`,
      `cat "$f" && printf '\\n%s end %s\\n' ${shq(marker)} "$(LC_ALL=C tr -cd '\\000-\\177' <"$f" | wc -c)"`,
    ].join("\n"),
  );
  const end = output.lastIndexOf(`\n${marker} end `);
  const read = output.slice(0, Math.max(end, 0));
  if (end < 0 || Number(output.slice(end + marker.length + 6).trim()) !== ascii(read))
    throw new Error("the computer cut the checkout's output short, so it was not reviewed");
  const [raw, change, ...rest] = read
    .split(`\n${marker} `)
    .slice(1)
    .map((part) => {
      const nl = part.indexOf("\n");
      return { name: part.slice(0, nl), body: part.slice(nl + 1) };
    });
  if (!change?.body.trim())
    throw new Error(`HEAD changes nothing against ${base ?? "the empty tree"}, so there is nothing to review`);
  return {
    sha,
    raw: raw!.body,
    repo: await repoName(origin.stdout, top, credentialHost, gitProxy),
    base: base ?? null,
    from,
    source: {
      change,
      material: rest.filter((d) => d.name.startsWith("checkout: ")),
      carried: rest.filter((d) => d.name.startsWith("repo guardrails: ")),
    },
  };
}
