#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const FILE_HEAD_BYTES = 1024 * 1024;
const FILE_TAIL_BYTES = 4 * 1024 * 1024;
const TOTAL_BYTES = 48 * 1024 * 1024;
const UPLOAD_BYTES = 20 * 1024 * 1024;
const REPORT_ITEMS = 40;
const REPORT_LINE_CHARS = 300;
const CRASH_OUTPUT_LINES = 30;
const SEVERITIES = ["crash", "failed step", "agent command failed", "error"];
const ERROR_WORDS = new Set(["error", "errors", "fatal", "failed", "failure", "exception", "traceback", "panic"]);
const ERROR_LEVELS = new Set(["error", "fatal", "critical", "panic"]);
const HARNESS_SECRETS = new Set(["config.json", "model-token", "attach.sock", "supervisor.pid"]);

const { values: flags } = parseArgs({
  options: {
    label: { type: "string", default: "coding session" },
    "claude-session": { type: "string", multiple: true, default: [] },
    "codex-session": { type: "string", multiple: true, default: [] },
    "harness-dir": { type: "string", multiple: true, default: [] },
    path: { type: "string", multiple: true, default: [] },
    "qm-transcript": { type: "string", multiple: true, default: [] },
    ignore: { type: "string", multiple: true, default: [] },
    since: { type: "string" },
    out: { type: "string" },
    upload: { type: "string" },
    auth: { type: "string", default: "capability" },
    "no-upload": { type: "boolean", default: false },
  },
});

const since = flags.since ? Date.parse(flags.since) : 0;
if (Number.isNaN(since)) throw new Error(`--since is not a date: ${flags.since}`);
const home = homedir();

const SECRET_NAME =
  "[\\w.-]*?(?:token|secret|password|passphrase|credentials?|api[_-]?key|apikey|secret[_-]?key|access[_-]?key|private[_-]?key|master[_-]?key|key[_-]?base|cookie|authorization|capability)";
const QUOTE = `(?:\\\\?["'])?`;
const SCRUBS = [
  [/\b(?:Basic|Digest)\s+(?!\$)[A-Za-z0-9+/=._~-]{8,}/gi, "[redacted]"],
  [/\bBearer\s+(?!\$)\S+/gi, "Bearer [redacted]"],
  [
    new RegExp(`(${QUOTE}${SECRET_NAME}${QUOTE}\\s*[:=]\\s*)(\\\\?["'])(?:(?!\\2).)*(?:\\2|$)`, "gi"),
    "$1$2[redacted]$2",
  ],
  [
    new RegExp(`(${QUOTE}${SECRET_NAME}${QUOTE}\\s*[:=]\\s*)(?![\\s"'$\\\\\\[{])[^,\\s}\\]"'\\\\]+`, "gi"),
    "$1[redacted]",
  ],
  [
    /\b(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|gldt-|glrt-|glcbt-|xox[a-z]-|sk-|AKIA|ASIA)[\w.-]{8,}/g,
    "[redacted]",
  ],
  [/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]"],
  [/(\w+:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1[redacted]@"],
];
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

const normalizedName = (key) => key.toLowerCase().replaceAll("_", "").replaceAll("-", "");
const SECRET_SUFFIX = new RegExp(`${SECRET_NAME}$`, "i");
const sensitiveName = (key) => SECRET_SUFFIX.test(normalizedName(key));
const knownSecrets = Object.entries(process.env)
  .filter(([key, value]) => value && value.length >= 8 && (sensitiveName(key) || normalizedName(key).endsWith("key")))
  .map(([, value]) => value);
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const skipped = [];
const unreadable = (path, error) => {
  if (error.code !== "ENOENT") skipped.push({ path, why: error.message });
  return [];
};
const list = (dir) => {
  try {
    return readdirSync(dir);
  } catch (error) {
    return unreadable(dir, error);
  }
};
for (const dir of flags["harness-dir"]) {
  const modelToken = join(dir, "model-token");
  if (existsSync(modelToken)) knownSecrets.push(readFileSync(modelToken, "utf8").trim());
  const config = existsSync(join(dir, "config.json"))
    ? parse(readFileSync(join(dir, "config.json"), "utf8"))
    : undefined;
  if (typeof config?.token === "string") knownSecrets.push(config.token);
}
const needles = [...new Set(knownSecrets.filter((s) => s.length >= 8))].sort((a, b) => b.length - a.length);

function scrubText(text) {
  let out = text.replace(PEM, "[redacted private key]");
  for (const needle of needles) out = out.split(needle).join("[redacted]");
  return out
    .split("\n")
    .map((line) => SCRUBS.reduce((acc, [pattern, replacement]) => acc.replace(pattern, replacement), line))
    .join("\n");
}

function scrubValue(value, sensitive = false) {
  if (typeof value === "string") return sensitive ? "[redacted]" : scrubText(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, sensitive));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, scrubValue(item, sensitive || sensitiveName(key))]),
    );
  return sensitive && value !== null ? "[redacted]" : value;
}

function scrub(text) {
  return text
    .replace(PEM, "[redacted private key]")
    .split("\n")
    .map((line) => {
      const entry = line.startsWith("{") ? parse(line) : undefined;
      return entry && typeof entry === "object" ? JSON.stringify(scrubValue(entry)) : scrubText(line);
    })
    .join("\n");
}

function readBounded(path) {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const read = (start, length) => {
      const buf = Buffer.alloc(length);
      return buf.subarray(0, readSync(fd, buf, 0, length, start)).toString("utf8");
    };
    if (size <= FILE_HEAD_BYTES + FILE_TAIL_BYTES) return { text: read(0, size), size, cut: 0 };
    const head = read(0, FILE_HEAD_BYTES);
    const tail = read(size - FILE_TAIL_BYTES, FILE_TAIL_BYTES);
    const headLines = head.slice(0, head.lastIndexOf("\n") + 1);
    const tailLines = tail.slice(tail.indexOf("\n") + 1);
    const cut = size - Buffer.byteLength(headLines) - Buffer.byteLength(tailLines);
    return { text: `${headLines}[… ${cut} bytes cut by the session archiver …]\n${tailLines}`, size, cut };
  } finally {
    closeSync(fd);
  }
}

function walk(path, named = true) {
  let stat;
  try {
    stat = named ? statSync(path) : lstatSync(path);
  } catch (error) {
    return unreadable(path, error);
  }
  if (stat.isFile()) return stat.mtimeMs >= since ? [path] : [];
  if (!stat.isDirectory()) return [];
  return list(path).flatMap((name) => walk(join(path, name), false));
}

function expand(pattern) {
  const full = resolve(pattern.startsWith("~/") ? join(home, pattern.slice(2)) : pattern);
  const name = basename(full);
  if (!name.includes("*")) return walk(full);
  const [prefix, ...rest] = name.split("*");
  const suffix = rest.at(-1) ?? "";
  return list(dirname(full))
    .filter((n) => n.startsWith(prefix) && n.endsWith(suffix) && n.length >= prefix.length + suffix.length)
    .flatMap((n) => walk(join(dirname(full), n)));
}

function findByName(root, matches) {
  return walk(root).filter((path) => matches(basename(path)) || matches(basename(dirname(dirname(path)))));
}

const sources = [];
const add = (kind, path, archiveName) => {
  if (!sources.some((s) => s.path === path)) sources.push({ kind, path, archiveName });
};

for (const id of flags["claude-session"]) {
  const projects = join(home, ".claude", "projects");
  for (const path of findByName(projects, (n) => n === `${id}.jsonl` || n === id))
    add("claude-code", path, join("claude-code", path.slice(projects.length + 1)));
}
for (const id of flags["codex-session"]) {
  const sessions = join(home, ".codex", "sessions");
  for (const path of findByName(sessions, (n) => n.startsWith("rollout-") && n.endsWith(`${id}.jsonl`)))
    add("codex", path, join("codex", basename(path)));
}
for (const dir of flags["harness-dir"]) {
  for (const path of walk(resolve(dir)))
    if (!HARNESS_SECRETS.has(basename(path)))
      add("harness", path, join("harness", basename(dir), path.slice(resolve(dir).length + 1)));
}
for (const path of flags["qm-transcript"]) add("qm", path, join("qm", basename(path)));
for (const pattern of flags.path)
  for (const path of expand(pattern)) add("log", path, join("files", path.replace(/^\/+/, "")));

const problems = new Map();
let ignoredLines = 0;
const crashedPrograms = new Map();

function withoutDigits(text) {
  let out = "";
  for (const ch of text)
    if (ch < "0" || ch > "9") out += ch;
    else if (!out.endsWith("#")) out += "#";
  return out;
}

const note = (severity, source, text) => {
  const line = scrubText(String(text)).replaceAll("\n", " ").trim().slice(0, REPORT_LINE_CHARS);
  const key = `${severity}\u0000${withoutDigits(line).slice(0, 120)}`;
  const seen = problems.get(key);
  if (seen) {
    seen.count++;
    seen.sources.add(source);
    return seen;
  }
  const problem = { severity, text: line, count: 1, sources: new Set([source]) };
  problems.set(key, problem);
  return problem;
};

const trimEnds = (word) => {
  let start = 0;
  let end = word.length;
  const keep = (ch) => (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9");
  while (start < end && !keep(word[start])) start++;
  while (end > start && !keep(word[end - 1])) end--;
  return word.slice(start, end);
};

function errorWord(line) {
  for (const raw of line.split(" ")) {
    const word = trimEnds(raw);
    if (ERROR_WORDS.has(word.toLowerCase())) return word;
    if (!word.includes("/") && !word.includes(".") && (word.endsWith("Error") || word.endsWith("Exception")))
      return word;
  }
  return undefined;
}

function between(text, start, end) {
  const from = text.indexOf(start);
  if (from < 0) return undefined;
  const rest = text.slice(from + start.length);
  const to = rest.indexOf(end);
  return to < 0 ? undefined : rest.slice(0, to);
}

function supervisorCrash(line) {
  if (line.includes(" exited: ") && line.includes("not expected)")) return between(line, " exited: ", " (");
  if (line.includes(" gave up: ") && line.includes("FATAL")) return between(line, " gave up: ", " ");
  return undefined;
}

function jsonProblems(name, entry) {
  let found = false;
  for (const [key, value] of Object.entries(entry)) {
    if (key.startsWith("failed") && Array.isArray(value) && value.length) {
      note(
        "failed step",
        name,
        `${key}: ${value.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(", ")}`,
      );
      found = true;
    }
  }
  const level = String(entry.level ?? entry.severity ?? "").toLowerCase();
  if (!found && (ERROR_LEVELS.has(level) || typeof entry.error === "string"))
    note("error", name, entry.error ?? entry.message ?? entry.msg ?? JSON.stringify(entry));
}
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content.map((c) => (typeof c === "string" ? c : (c?.text ?? JSON.stringify(c)))).join(" ");
}

const entries = (text) => text.split("\n").map(parse).filter(Boolean);

function claudeProblems(name, text) {
  const tools = new Map();
  for (const entry of entries(text)) {
    const content = entry?.message?.content;
    if (Array.isArray(content))
      for (const part of content) {
        if (part?.type === "tool_use")
          tools.set(part.id, `${part.name} ${JSON.stringify(scrubValue(part.input ?? {})).slice(0, 120)}`);
        if (part?.type === "tool_result" && part.is_error)
          note(
            "agent command failed",
            name,
            `tool error in ${tools.get(part.tool_use_id) ?? "a tool call"}: ${textOf(part.content)}`,
          );
      }
    if (entry?.isApiErrorMessage) note("error", name, `API error: ${textOf(content)}`);
    if (entry?.type === "system" && entry.level === "error")
      note("error", name, `system error: ${entry.content ?? entry.subtype}`);
    if (entry?.type === "result" && entry.is_error)
      note("error", name, `session result error: ${entry.subtype ?? ""} ${entry.result ?? ""}`);
  }
}

function codexProblems(name, text) {
  const calls = new Map();
  for (const entry of entries(text)) {
    const p = entry.payload;
    if (p?.type === "function_call")
      calls.set(p.call_id, `${p.name} ${scrubText(String(p.arguments ?? "")).slice(0, 120)}`);
    const output = p?.type === "function_call_output" ? parse(p.output) : undefined;
    const exit = output?.metadata?.exit_code;
    if (typeof exit === "number" && exit !== 0)
      note(
        "agent command failed",
        name,
        `exit ${exit} from ${calls.get(p.call_id) ?? "a tool call"}: ${output.output ?? ""}`,
      );
    if (p?.type === "error" || p?.type === "stream_error")
      note("error", name, `${p.type}: ${p.message ?? JSON.stringify(p)}`);
  }
}

function harnessProblems(name, text) {
  for (const e of entries(text)) {
    if (e?.kind === "error") note("error", name, `bridge error: ${e.message ?? JSON.stringify(e)}`);
    if (e?.kind === "answered" && e.behavior === "deny")
      note("agent command failed", name, `permission denied for ${e.tool ?? "a tool"}: ${e.message ?? ""}`);
    if (e?.kind === "exited" && e.reason && e.reason !== "stopped") note("crash", name, `exited: ${e.reason}`);
  }
}

function exitOf(result) {
  const at = result.lastIndexOf("[exit ");
  if (at < 0) return undefined;
  let digits = "";
  for (const ch of result.slice(at + 6)) {
    if (ch < "0" || ch > "9") break;
    digits += ch;
  }
  const timedOut = result.slice(at, at + 40).includes("timed-out");
  return { code: digits ? Number(digits) : undefined, timedOut };
}

function qmProblems(name, text) {
  for (const call of entries(text)) {
    const result = typeof call.result === "string" ? call.result : "";
    const exit = exitOf(result);
    if (!call.isError && !exit?.timedOut && !(exit?.code > 0)) continue;
    const input = call.input ?? {};
    const what = input.command ?? input.action ?? input.path ?? "";
    let how = "failed";
    if (exit?.code > 0) how = `exit ${exit.code}`;
    if (exit?.timedOut) how = "timed out";
    note(
      "agent command failed",
      name,
      `${call.tool} ${how}${input.purpose ? ` (${input.purpose})` : ""}: ${String(what).slice(0, 120)} → ${result.slice(-160)}`,
    );
  }
}

function logProblems(name, text) {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (flags.ignore.some((benign) => line.includes(benign))) {
      ignoredLines++;
      continue;
    }
    const program = supervisorCrash(line);
    if (program) {
      const problem = note("crash", name, line);
      crashedPrograms.set(program, problem);
      continue;
    }
    const entry = line.startsWith("{") ? parse(line) : undefined;
    if (entry && typeof entry === "object") {
      jsonProblems(name, entry);
      continue;
    }
    const word = errorWord(line);
    if (word) note(word === "FAILED" ? "failed step" : "error", name, line);
  }
}

const lastLines = new Map();
function crashOutput() {
  for (const [program, problem] of crashedPrograms) {
    const log = [...lastLines.keys()].find((path) => {
      const name = basename(path);
      return name === `${program}.log` || name.startsWith(`${program}-`) || name.startsWith(`${program}.`);
    });
    if (log) problem.output = { log, lines: lastLines.get(log) };
  }
}

const out = resolve(flags.out ?? mkdtempSync(join(tmpdir(), "qm-session-archive-")));
const staging = join(out, "logs");
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });

const collected = [];
let total = 0;
for (const source of sources) {
  let read;
  try {
    read = readBounded(source.path);
  } catch (e) {
    skipped.push({ ...source, why: e.message });
    continue;
  }
  const bytes = Buffer.byteLength(read.text);
  if (total + bytes > TOTAL_BYTES) {
    skipped.push({ ...source, why: `over the ${TOTAL_BYTES / 1024 / 1024} MiB archive budget` });
    continue;
  }
  total += bytes;
  const text = scrub(read.text);
  const target = join(staging, source.archiveName);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, { mode: 0o600 });
  collected.push({ ...source, size: read.size, cut: read.cut });
  if (source.kind === "log") lastLines.set(source.archiveName, text.trimEnd().split("\n").slice(-CRASH_OUTPUT_LINES));
  const finder = {
    "claude-code": claudeProblems,
    codex: codexProblems,
    harness: harnessProblems,
    qm: qmProblems,
    log: logProblems,
  }[source.kind];
  if (source.kind !== "harness" || basename(source.path) === "events.jsonl") finder(source.archiveName, read.text);
  else logProblems(source.archiveName, read.text);
}
crashOutput();
const ranked = [...problems.values()].sort(
  (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.count - a.count,
);
const problemLines = (p) => [
  `- **${p.severity}**${p.count > 1 ? ` ×${p.count}` : ""} in ${[...p.sources].map((s) => `\`${s}\``).join(", ")}: ${p.text.replaceAll("`", "'")}`,
  ...(p.output
    ? [
        `  Last lines of \`${p.output.log}\`:`,
        "  ```",
        ...p.output.lines.map((l) => `  ${l.replaceAll("```", "'''")}`),
        "  ```",
      ]
    : []),
];
const agentKinds = new Set(["claude-code", "codex", "harness", "qm"]);
const agentLogs = collected.filter((c) => agentKinds.has(c.kind));

const tarPath = join(out, "logs.tar.gz");
rmSync(tarPath, { force: true });
if (collected.length) execFileSync("tar", ["-czf", tarPath, "-C", out, "logs"]);
rmSync(staging, { recursive: true, force: true });
const tarBytes = collected.length ? statSync(tarPath).size : 0;
const uploadLogs = collected.length > 0 && tarBytes <= UPLOAD_BYTES;

const mib = (n) => `${(n / 1024 / 1024).toFixed(1)} MiB`;
const report = [
  `# Session report: ${scrubText(flags.label)}`,
  "",
  `Collected ${new Date().toISOString()} on \`${scrubText(process.env.HOSTNAME ?? "this computer")}\`${since ? `, files changed since ${new Date(since).toISOString()}` : ""}. Secrets are scrubbed from every file and line below (known token formats, secret-named fields and this computer's secret environment values); treat the archive as internal all the same.`,
  "",
  `## Problems hit (${ranked.length || "none found"})`,
  "",
  "Crashed services first, then failed setup steps, then the agent's own failed commands, then other error lines; repeats are counted once.",
  "",
  ...(ranked.length
    ? ranked.slice(0, REPORT_ITEMS).flatMap(problemLines)
    : ["No crashes, failed steps, failed agent commands or error lines were found."]),
  ...(ranked.length > REPORT_ITEMS ? ["", `…and ${ranked.length - REPORT_ITEMS} more; the logs have them all.`] : []),
  ...(ignoredLines ? ["", `${ignoredLines} known-harmless lines were left out of this list.`] : []),
  "",
  "## Agent transcript",
  "",
  ...(agentLogs.length
    ? agentLogs.map((c) => `- \`${c.archiveName}\``)
    : ["None found: this archive holds only the computer's logs, not what the agent did."]),
  "",
  "## Files in the archive",
  "",
  ...(collected.length
    ? collected.map((c) => `- \`${c.archiveName}\` (${mib(c.size)}${c.cut ? `, middle ${mib(c.cut)} cut` : ""})`)
    : ["None: no session log or matching log file was found."]),
  ...(skipped.length ? ["", "## Left out", "", ...skipped.map((s) => `- \`${s.path}\`: ${s.why}`)] : []),
  ...(collected.length && !uploadLogs
    ? [
        "",
        `The compressed logs came to ${mib(tarBytes)}, over the ${mib(UPLOAD_BYTES)} upload limit, so only this report was saved; the archive stays at \`${tarPath}\` until the computer goes.`,
      ]
    : []),
  "",
].join("\n");
writeFileSync(join(out, "report.md"), report);

const target =
  flags.upload ??
  (process.env.AGENT_API_URL ? `${process.env.AGENT_API_URL.replace(/\/+$/, "")}/v1/session-archives` : undefined);
const token = process.env.QM_ARCHIVE_TOKEN ?? process.env.AGENT_API_TOKEN;
if (flags["no-upload"] || !target || !token) {
  console.log(
    JSON.stringify({ out, report: join(out, "report.md"), logs: collected.length ? tarPath : null, uploaded: false }),
  );
} else {
  const headers = flags.auth === "bearer" ? { authorization: `Bearer ${token}` } : { "x-agent-capability": token };
  const res = await fetch(target, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({
      archiveId: randomUUID(),
      label: flags.label,
      report,
      ...(uploadLogs ? { logs: readFileSync(tarPath).toString("base64") } : {}),
    }),
  });
  const body = await res.text();
  if (!res.ok) {
    console.error(`upload failed (${res.status}): ${body.slice(0, 500)}; the archive is in ${out}`);
    process.exit(1);
  }
  console.log(body);
  rmSync(out, { recursive: true, force: true });
}
