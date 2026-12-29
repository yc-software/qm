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

// Size bounds the archive is asked to keep. A file over head + tail keeps its start (how the
// session began) and its larger end (where it failed); the report says how much was cut.
const FILE_HEAD_BYTES = 1024 * 1024;
const FILE_TAIL_BYTES = 4 * 1024 * 1024;
// Uncompressed budget before tar: room for several capped files, so the gzip (logs compress
// roughly 3-5x) usually lands under UPLOAD_BYTES; anything left out is listed in the report.
const TOTAL_BYTES = 48 * 1024 * 1024;
// Core's per-archive logs limit (MAX_LOGS_BYTES in src/harness/session-archive.ts).
const UPLOAD_BYTES = 20 * 1024 * 1024;
// The report is read in a thread and by the next agent; it lists the first problems and the
// exact count of the rest, which stay in the logs.
const REPORT_ITEMS = 40;
const REPORT_LINE_CHARS = 300;
const HARNESS_SECRETS = new Set(["config.json", "model-token", "attach.sock", "supervisor.pid"]);

const { values: flags } = parseArgs({
  options: {
    label: { type: "string", default: "coding session" },
    "claude-session": { type: "string", multiple: true, default: [] },
    "codex-session": { type: "string", multiple: true, default: [] },
    "harness-dir": { type: "string", multiple: true, default: [] },
    path: { type: "string", multiple: true, default: [] },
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
  "[\\w.-]*?(?:token|secret|password|passphrase|credentials?|api[_-]?key|apikey|access[_-]?key|private[_-]?key|master[_-]?key|key[_-]?base|cookie|authorization|capability)";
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
const sensitiveName = (key) =>
  [
    "token",
    "apikey",
    "secret",
    "secretkey",
    "accesskey",
    "privatekey",
    "masterkey",
    "keybase",
    "credential",
    "credentials",
    "password",
    "passphrase",
    "authorization",
    "cookie",
    "capability",
  ].some((suffix) => normalizedName(key).endsWith(suffix));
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
const list = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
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

// Follows a symlink only for the path it was named by, so a link back up the tree cannot loop.
function walk(path, named = true) {
  let stat;
  try {
    stat = named ? statSync(path) : lstatSync(path);
  } catch {
    return [];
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
for (const pattern of flags.path)
  for (const path of expand(pattern)) add("log", path, join("files", path.replace(/^\/+/, "")));

const problems = [];
let problemCount = 0;
const note = (source, text) => {
  if (problemCount++ < REPORT_ITEMS)
    problems.push({ source, text: scrubText(String(text)).replaceAll("\n", " ").slice(0, REPORT_LINE_CHARS) });
};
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
          note(name, `tool error in ${tools.get(part.tool_use_id) ?? "a tool call"}: ${textOf(part.content)}`);
      }
    if (entry?.isApiErrorMessage) note(name, `API error: ${textOf(content)}`);
    if (entry?.type === "system" && entry.level === "error")
      note(name, `system error: ${entry.content ?? entry.subtype}`);
    if (entry?.type === "result" && entry.is_error)
      note(name, `session result error: ${entry.subtype ?? ""} ${entry.result ?? ""}`);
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
      note(name, `exit ${exit} from ${calls.get(p.call_id) ?? "a tool call"}: ${output.output ?? ""}`);
    if (p?.type === "error" || p?.type === "stream_error") note(name, `${p.type}: ${p.message ?? JSON.stringify(p)}`);
  }
}

function harnessProblems(name, text) {
  for (const e of entries(text)) {
    if (e?.kind === "error") note(name, `bridge error: ${e.message ?? JSON.stringify(e)}`);
    if (e?.kind === "answered" && e.behavior === "deny")
      note(name, `permission denied for ${e.tool ?? "a tool"}: ${e.message ?? ""}`);
    if (e?.kind === "exited" && e.reason && e.reason !== "stopped") note(name, `exited: ${e.reason}`);
  }
}

function logProblems(name, text) {
  const seen = new Set();
  let count = 0;
  for (const line of text.split("\n")) {
    const upper = line.toUpperCase();
    if (!["ERROR", "FATAL", "EXCEPTION", "TRACEBACK", "PANIC"].some((word) => upper.includes(word))) continue;
    count++;
    const key = line.trim().slice(0, 80);
    if (seen.has(key) || seen.size >= 5) continue;
    seen.add(key);
    note(name, line.trim());
  }
  if (count > seen.size) note(name, `${count} error-looking lines in all`);
}

const out = resolve(flags.out ?? mkdtempSync(join(tmpdir(), "qm-session-archive-")));
const staging = join(out, "logs");
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });

const collected = [];
const skipped = [];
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
  const finder = { "claude-code": claudeProblems, codex: codexProblems, harness: harnessProblems, log: logProblems }[
    source.kind
  ];
  if (source.kind !== "harness" || basename(source.path) === "events.jsonl") finder(source.archiveName, read.text);
  else logProblems(source.archiveName, read.text);
}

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
  `## Problems hit (${problemCount || "none found"})`,
  "",
  ...(problems.length
    ? problems.slice(0, REPORT_ITEMS).map((p) => `- \`${p.source}\`: ${p.text.replaceAll("`", "'")}`)
    : ["No tool errors, failed commands, harness errors or error lines were found."]),
  ...(problemCount > REPORT_ITEMS ? ["", `…and ${problemCount - REPORT_ITEMS} more; the logs have them all.`] : []),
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
