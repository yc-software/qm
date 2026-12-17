import { randomUUID } from "node:crypto";
import { shq } from "../util/shell.ts";
import { PREFERRED_SHELL } from "./sandbox-env.ts";
import type {
  ExecOptions,
  ExecResult,
  ProcessSession,
  ProcessState,
  ReadProcessOptions,
  ReadProcessResult,
  SandboxHandle,
  StartProcessOptions,
} from "./sandbox.ts";
import { createSecretValueMasker } from "../security/secret-masking.ts";

export interface ExecProcessIo {
  run(handle: SandboxHandle, command: string, opts?: ExecOptions): Promise<ExecResult>;
}

export interface ExecProcessSessions {
  startProcess(handle: SandboxHandle, command: string, opts?: StartProcessOptions): Promise<{ processId: string }>;
  readProcess(handle: SandboxHandle, processId: string, opts?: ReadProcessOptions): Promise<ReadProcessResult>;
  writeStdin(handle: SandboxHandle, processId: string, data: string): Promise<void>;
  signalProcess(handle: SandboxHandle, processId: string, signal: string): Promise<void>;
  listProcesses(handle: SandboxHandle): Promise<ProcessSession[]>;
}

export class ProcessSessionGoneError extends Error {
  constructor(processId: string) {
    super(`no such process session: ${processId}`);
    this.name = "ProcessSessionGoneError";
  }
}

export class JobLeftRunning extends Error {
  constructor(jobId: string) {
    super(`command ${jobId} keeps running for the resumed turn`);
    this.name = "JobLeftRunning";
  }
}

export interface ExecJob {
  id: string;
  sandboxId?: string;
}

const PROC_BASE = "${HOME:-/root}/.agent-proc";
export const processSessionDir = (processId: string): string => `${PROC_BASE}/${processId}`;
const REBOOT_RC = 137;
const TERM_GRACE_TICKS = 40;
const BOOT_ID_SH = `{ read -r b < /proc/sys/kernel/random/boot_id && echo "$b"; } 2>/dev/null || sysctl -n kern.boottime 2>/dev/null || true`;
const writeCodeSh = (dir: string, rc: string | number): string =>
  `[ -s "${dir}/code" ] || { t="${dir}/.code.$$"; echo ${rc} > "$t" && mv -f "$t" "${dir}/code"; }`;
const ALIVE_SH = `_alive(){ kill -0 "$1" 2>/dev/null || return 1; if read -r stat 2>/dev/null < "/proc/$1/stat"; then case "\${stat##*) }" in Z*) return 1;; esac; fi; return 0; }`;
const GRACE_SH = `${ALIVE_SH}; _grace(){ i=0; while [ $i -lt "$2" ] && _alive "$1"; do sleep 0.05; i=$((i+1)); done; }`;
const REAP_SH = [
  ALIVE_SH,
  `_bootid() { ${BOOT_ID_SH}; }`,
  `_reap() { if [ -s "$1/code" ]; then return 0; fi; b=$(_bootid); o=$(cat "$1/boot" 2>/dev/null || true); if [ -n "$b" ] && [ -n "$o" ] && [ "$b" != "$o" ]; then ${writeCodeSh("$1", REBOOT_RC)}; fi; return 0; }`,
].join("\n");
const LAUNCH_SH = `d="$1"; t="$2"; echo $$ > "$d/pid"; if [ -f "$d/cwd" ]; then cd "$(cat "$d/cwd")" 2>/dev/null; fi; if [ -f "$d/env" ]; then . "$d/env"; rm -f "$d/env"; fi; if [ -p "$d/in" ]; then exec 3<>"$d/in"; else exec 3</dev/null; fi; exec 4>"$d/out"; if [ -e "$d/err" ]; then exec 5>"$d/err"; else exec 5>&4; fi; cpid=""; wd=""; _wr(){ ${writeCodeSh("$d", '"$1"')}; }; ${GRACE_SH}; _fin(){ _wr 143; trap '' TERM INT HUP QUIT; [ -n "$cpid" ] && kill -TERM "$cpid" 2>/dev/null; kill -TERM -$$ 2>/dev/null; [ -z "$wd" ] || wait "$wd" 2>/dev/null; if [ -n "$cpid" ]; then _grace "$cpid" ${TERM_GRACE_TICKS}; kill -KILL "$cpid" 2>/dev/null; wait "$cpid" 2>/dev/null; fi; kill -KILL -$$ 2>/dev/null; exit 143; }; trap _fin TERM INT HUP QUIT; ${PREFERRED_SHELL} "$d/cmd" <&3 >&4 2>&5 3<&- 4>&- 5>&- & cpid=$!; if [ -n "$t" ]; then (s=""; x=""; trap 'x=1; [ -z "$s" ] || kill "$s" 2>/dev/null' TERM; sleep "$t" & s=$!; if [ -n "$x" ] || [ -s "$d/code" ]; then kill "$s" 2>/dev/null; fi; wait "$s"; wait "$s" 2>/dev/null; trap '' TERM; [ -n "$x" ] || [ -s "$d/code" ] || { : > "$d/timedout"; _wr 124; kill -TERM -$$ 2>/dev/null; }) & wd=$!; fi; wait "$cpid"; rc=$?; cpid=""; _wr "$rc"; [ -z "$wd" ] || { kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null; }`;
const ORPHAN_JOB_AGE_MIN = 24 * 60;
const JOB_EXIT_GRACE_MS = 30_000;
const settledJobs = new Map<string, string[]>();
const DEFAULT_MAX_BYTES = 64 * 1024;
const ALLOWED_SIGNALS = new Set(["TERM", "KILL", "INT", "HUP", "QUIT"]);
const ID_RE = /^[0-9a-f-]{36}$/;

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");
const fromB64 = (s: string): string => Buffer.from(s, "base64").toString("utf8");

function assertId(processId: string): void {
  if (!ID_RE.test(processId)) throw new Error(`invalid process id: ${processId}`);
}

const hasMarker = (stdout: string, marker: string): boolean =>
  stdout.split("\n").some((line) => line.trim() === marker);

function assertExecOk(op: string, r: ExecResult, timeoutMs: number, subject?: string): void {
  if (!r.timedOut && r.code === 0) return;
  const output = r.stderr.trim() || r.stdout.trim();
  const reason = r.timedOut ? `timed out after ${Math.ceil(timeoutMs / 1000)}s` : `code ${r.code}`;
  const label = subject ? `${op} failed for ${subject}` : `${op} failed`;
  throw new Error(output ? `${label} (${reason}): ${output}` : `${label} (${reason})`);
}

function parseStatus(raw: string): ProcessState {
  if (raw.startsWith("exited:")) return { state: "exited", code: Number.parseInt(raw.slice(7), 10) || 0 };
  return { state: "running" };
}

function redactPipedIntoWithToken(command: string): string {
  const segments = command.split("|");
  let sink = segments.length - 1;
  while (sink > 0 && !/--with-token\b/i.test(segments[sink]!)) sink--;
  if (sink === 0) return command;
  const upstream = segments.slice(0, sink).join("|");
  const producer = /(?:printf|echo)\s/i.exec(upstream);
  if (!producer || !upstream.slice(producer.index + producer[0].length).trim()) return command;
  const consumed = /^[\s\S]*--with-token\b/i.exec(segments[sink]!)![0];
  const rest = command.slice(upstream.length + 1 + consumed.length);
  return `${upstream.slice(0, producer.index)}echo <redacted>${upstream.slice(upstream.trimEnd().length)}|${consumed}${rest}`;
}

function launchLines(
  processId: string,
  command: string,
  opts: { cwd?: string; envExports?: string; stdin?: boolean; stderr?: boolean; timeoutSec?: number },
): string[] {
  return [
    `P="${processSessionDir(processId)}"`,
    `mkdir -p "$P" || exit 125`,
    `printf '%s' ${shq(command)} > "$P/cmd" || exit 125`,
    ...(opts.envExports ? [`printf '%s' ${shq(opts.envExports)} > "$P/env" || exit 125`] : []),
    ...(opts.cwd !== undefined ? [`printf '%s' ${shq(opts.cwd)} > "$P/cwd" || exit 125`] : []),
    `date +%s > "$P/started"`,
    `{ ${BOOT_ID_SH}; } > "$P/boot" 2>/dev/null || true`,
    ...(opts.stdin ? [`[ -p "$P/in" ] || mkfifo "$P/in"`] : []),
    ...(opts.stderr ? [`: > "$P/err" || exit 125`] : []),
    `LAUNCH=${shq(LAUNCH_SH)}`,
    `if command -v setsid >/dev/null 2>&1; then setsid sh -c "$LAUNCH" _ "$P" ${opts.timeoutSec ?? ""} </dev/null >/dev/null 2>&1 & else sh -c "$LAUNCH" _ "$P" ${opts.timeoutSec ?? ""} </dev/null >/dev/null 2>&1 & fi`,
    `echo $! > "$P/pid"`,
  ];
}

const jobMark = (id: string, state: string): string => `\n${id}:${state}\n`;

function jobResultLines(id: string): string[] {
  return [
    REAP_SH,
    `c=""; n=0; gone=""`,
    `while :; do`,
    `  if [ -s "$P/code" ]; then read -r c < "$P/code"; break; fi`,
    `  _reap "$P"; pid=""; [ -s "$P/pid" ] && read -r pid < "$P/pid"`,
    `  if [ -n "$pid" ]; then _alive "$pid" || gone=1; else n=$((n+1)); [ $n -lt 50 ] || gone=1; fi`,
    `  if [ -n "$gone" ] && [ ! -s "$P/code" ]; then echo 'launcher exited without recording a result' >> "$P/err"; ${writeCodeSh("$P", REBOOT_RC)}; [ -s "$P/code" ] || { c=${REBOOT_RC}; break; }; continue; fi`,
    `  sleep 0.1`,
    `done`,
    `s=exited; [ -f "$P/timedout" ] && [ "$c" = 124 ] && s=timeout`,
    `cat "$P/out" 2>/dev/null; cat "$P/err" >&2 2>/dev/null; printf '\\n%s\\n' "${id}:$s" >&2; exit "$c"`,
  ];
}

export function settleJob(computerId: string, id: string): void {
  assertId(id);
  settledJobs.set(computerId, [...(settledJobs.get(computerId) ?? []), id]);
}

export function runJobScript(computerId: string, id: string, command: string, timeoutSec?: number, hold = ""): string {
  assertId(id);
  const settled = settledJobs.get(computerId) ?? [];
  settledJobs.delete(computerId);
  const sweep = [
    ...settled.map((done) => `rm -rf "${processSessionDir(done)}"`),
    `find "${PROC_BASE}" -mindepth 2 -maxdepth 2 -name code -mmin +${ORPHAN_JOB_AGE_MIN} | while read -r f; do o="\${f%/code}"; if [ -e "$o/err" ]; then rm -rf "$o"; fi; done`,
  ].join("; ");
  return [
    ...launchLines(id, command, { stderr: true, ...(timeoutSec !== undefined ? { timeoutSec } : {}) }),
    `j=$!`,
    `(${sweep}) </dev/null >/dev/null 2>&1 & sweep=$!`,
    ...(hold ? [hold] : []),
    `wait "$j" "$sweep" 2>/dev/null || true`,
    ...jobResultLines(id),
  ].join("\n");
}

export function attachJobScript(id: string): string {
  assertId(id);
  return [
    `P="${processSessionDir(id)}"`,
    `[ -d "$P" ] || { printf '\\n%s\\n' "${id}:missing" >&2; exit 0; }`,
    ...jobResultLines(id),
  ].join("\n");
}

function stopJobScript(id: string): string {
  assertId(id);
  return [
    `P="${processSessionDir(id)}"`,
    `i=0; while [ ! -s "$P/pid" ] && [ $i -lt 20 ]; do sleep 0.05; i=$((i+1)); done`,
    `pid=$(cat "$P/pid" 2>/dev/null) || exit 0`,
    writeCodeSh("$P", 137),
    `kill -TERM "$pid" 2>/dev/null`,
    GRACE_SH,
    `_grace "$pid" ${TERM_GRACE_TICKS + 20}`,
    `if _alive "$pid"; then kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null; fi; true`,
  ].join("\n");
}

export async function runJob(
  io: ExecProcessIo,
  handle: SandboxHandle,
  id: string,
  script: string,
  timeoutMs?: number,
  signal?: AbortSignal,
  detach?: AbortSignal,
): Promise<ExecResult> {
  const waiting = io.run(
    handle,
    script,
    timeoutMs === undefined ? undefined : { timeoutMs: timeoutMs + JOB_EXIT_GRACE_MS },
  );
  const result = await new Promise<ExecResult>((resolve, reject) => {
    const onAbort = (): void => {
      if (detach?.aborted) return reject(new JobLeftRunning(id));
      io.run(handle, stopJobScript(id), { timeoutMs: 15_000 }).catch(reject);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    waiting.then(resolve, reject).finally(() => signal?.removeEventListener("abort", onAbort));
  });
  return jobResult(id, result);
}

function jobResult(id: string, r: ExecResult): ExecResult {
  for (const stream of ["stderr", "stdout"] as const) {
    for (const state of ["exited", "timeout", "missing"]) {
      const mark = jobMark(id, state);
      if (!r[stream].endsWith(mark)) continue;
      if (state === "missing") throw new ProcessSessionGoneError(id);
      return { ...r, [stream]: r[stream].slice(0, -mark.length), timedOut: state === "timeout" };
    }
  }
  return r;
}

export function redactCommandSecrets(command: string, env?: Record<string, string>): string {
  const flagsRedacted = createSecretValueMasker(env)(command).replace(
    /(--?(?:token|password|secret|client[-_]?secret|api[-_]?key)[ =])\S+/gi,
    "$1<redacted>",
  );
  return redactPipedIntoWithToken(flagsRedacted).replace(
    /(export\s+(?=\w*(?:PASS|PASSWORD|SECRET|TOKEN|KEY|IDENTIFIER|CREDENTIAL|PROXY_USER))\w+=')[^']*'/gi,
    "$1<redacted>'",
  );
}

export function redactCommand(command: string, env?: Record<string, string>): string {
  return redactCommandSecrets(command, env).slice(0, 500);
}

export function createExecProcessSessions(io: ExecProcessIo): ExecProcessSessions {
  return {
    async startProcess(handle, command, opts): Promise<{ processId: string }> {
      const processId = randomUUID();
      const cwd = opts?.cwd ?? handle.rootDir;
      const env = { ...handle.env, ...opts?.env };
      const envExports = Object.entries(env)
        .map(([k, v]) => `export ${k}=${shq(v)}`)
        .join("; ");
      const script = [...launchLines(processId, command, { cwd, envExports, stdin: true }), `echo OK`].join("\n");
      const timeoutMs = 20_000;
      const r = await io.run(handle, script, { timeoutMs });
      assertExecOk("startProcess", r, timeoutMs);
      if (!r.stdout.includes("OK")) {
        throw new Error(`startProcess failed: ${r.stderr.trim() || r.stdout.trim() || "missing OK"}`);
      }
      return { processId };
    },

    async readProcess(handle, processId, opts): Promise<ReadProcessResult> {
      assertId(processId);
      const cursor = Math.max(0, opts?.sinceCursor ?? 0);
      const maxBytes = Math.max(1, opts?.maxBytes ?? DEFAULT_MAX_BYTES);
      const waitMs = Math.max(0, opts?.waitMs ?? 0);
      const iters = Math.ceil(waitMs / 100);
      const script = [
        `P="${processSessionDir(processId)}"`,
        `[ -d "$P" ] || { echo "MISSING=1"; exit 0; }`,
        REAP_SH,
        `_reap "$P"`,
        `cur=${cursor}`,
        `i=0`,
        `while [ $i -lt ${iters} ]; do`,
        `  sz=$(wc -c < "$P/out" 2>/dev/null || echo 0)`,
        `  if [ -s "$P/code" ] || [ "$sz" -gt "$cur" ]; then break; fi`,
        `  sleep 0.1; i=$((i+1))`,
        `done`,
        `c=$(cat "$P/code" 2>/dev/null || true); if [ -n "$c" ]; then st="exited:$c"; else st=running; fi`,
        `sz=$(wc -c < "$P/out" 2>/dev/null || echo 0)`,
        `end=$((cur+${maxBytes})); if [ "$end" -gt "$sz" ]; then end=$sz; fi`,
        `n=$((end-cur)); if [ "$n" -lt 0 ]; then n=0; fi`,
        `echo "CURSOR=$end"`,
        `echo "STATUS=$st"`,
        `echo "DATA="`,
        `if [ "$n" -gt 0 ]; then tail -c +$((cur+1)) "$P/out" | head -c "$n" | base64 | tr -d '\\n'; fi`,
        `echo ""`,
      ].join("\n");
      const timeoutMs = waitMs + 20_000;
      const r = await io.run(handle, script, { timeoutMs });
      assertExecOk("readProcess", r, timeoutMs, processId);
      const out = r.stdout;
      if (hasMarker(out, "MISSING=1")) throw new ProcessSessionGoneError(processId);
      const cur = /CURSOR=(\d+)/.exec(out);
      const st = /STATUS=(running|exited:-?\d+)/.exec(out);
      const dataIdx = out.indexOf("DATA=");
      if (!cur || !st || dataIdx < 0) {
        const detail = out.trim() || r.stderr.trim();
        throw new Error(`readProcess failed for ${processId}: malformed probe output${detail ? `: ${detail}` : ""}`);
      }
      const nl = out.indexOf("\n", dataIdx);
      const dataLine = nl >= 0 ? out.slice(nl + 1).trim() : "";
      return {
        chunks: dataLine ? fromB64(dataLine) : "",
        cursor: Number.parseInt(cur[1]!, 10),
        status: parseStatus(st[1]!),
      };
    },

    async writeStdin(handle, processId, data): Promise<void> {
      assertId(processId);
      const script = [
        `P="${processSessionDir(processId)}"`,
        `[ -p "$P/in" ] || { echo "MISSING=1"; exit 1; }`,
        `printf '%s' '${b64(data)}' | base64 -d > "$P/in"`,
      ].join("\n");
      const timeoutMs = 15_000;
      const r = await io.run(handle, script, { timeoutMs });
      if (!r.timedOut && r.code !== 0 && hasMarker(r.stdout, "MISSING=1")) {
        throw new Error(`writeStdin failed for ${processId}: no such session`);
      }
      assertExecOk("writeStdin", r, timeoutMs, processId);
    },

    async signalProcess(handle, processId, signal): Promise<void> {
      assertId(processId);
      const sig = signal.replace(/^SIG/, "").toUpperCase();
      if (!ALLOWED_SIGNALS.has(sig)) throw new Error(`unsupported signal: ${signal}`);
      const sentinelLine =
        sig === "KILL"
          ? writeCodeSh("$P", 137)
          : `if ! kill -0 -"$pid" 2>/dev/null && ! kill -0 "$pid" 2>/dev/null; then ${writeCodeSh("$P", 143)}; fi`;
      const script = [
        `P="${processSessionDir(processId)}"`,
        `pid=$(cat "$P/pid" 2>/dev/null) || exit 0`,
        `kill -${sig} -"$pid" 2>/dev/null || kill -${sig} "$pid" 2>/dev/null || true`,
        sentinelLine,
      ].join("\n");
      const timeoutMs = 15_000;
      const r = await io.run(handle, script, { timeoutMs });
      assertExecOk("signalProcess", r, timeoutMs, processId);
    },

    async listProcesses(handle): Promise<ProcessSession[]> {
      const script = [
        `B="${PROC_BASE}"`,
        `[ -d "$B" ] || exit 0`,
        REAP_SH,
        `for d in "$B"/*; do`,
        `  [ -d "$d" ] || continue`,
        `  _reap "$d"`,
        `  id=$(basename "$d")`,
        `  st=$(cat "$d/started" 2>/dev/null || echo 0)`,
        `  c=$(cat "$d/code" 2>/dev/null || true); if [ -n "$c" ]; then status="exited:$c"; else status="running"; fi`,
        `  cmd=$(head -c 500 "$d/cmd" 2>/dev/null | base64 | tr -d '\\n')`,
        `  echo "$id|$st|$status|$cmd"`,
        `done`,
      ].join("\n");
      const timeoutMs = 15_000;
      const r = await io.run(handle, script, { timeoutMs });
      assertExecOk("listProcesses", r, timeoutMs);
      const sessions: ProcessSession[] = [];
      for (const line of r.stdout.split("\n")) {
        const parts = line.split("|");
        if (parts.length < 4 || !ID_RE.test(parts[0]!)) continue;
        sessions.push({
          processId: parts[0]!,
          startedAt: (Number.parseInt(parts[1]!, 10) || 0) * 1000,
          status: parseStatus(parts[2]!),
          command: redactCommand(parts[3] ? fromB64(parts[3]) : "", handle.env),
        });
      }
      return sessions;
    },
  };
}
