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

const PROC_BASE = "${HOME:-/root}/.agent-proc";
export const processSessionDir = (processId: string): string => `${PROC_BASE}/${processId}`;
const REBOOT_RC = 137;
const BOOT_ID_SH = `cat /proc/sys/kernel/random/boot_id 2>/dev/null || sysctl -n kern.boottime 2>/dev/null || true`;
const writeCodeSh = (dir: string, rc: string | number): string =>
  `[ -s "${dir}/code" ] || { t="${dir}/.code.$$"; echo ${rc} > "$t" && mv -f "$t" "${dir}/code"; }`;
const REAP_SH = [
  `_bootid() { ${BOOT_ID_SH}; }`,
  `_reap() { if [ -s "$1/code" ]; then return 0; fi; b=$(_bootid); o=$(cat "$1/boot" 2>/dev/null || true); if [ -n "$b" ] && [ -n "$o" ] && [ "$b" != "$o" ]; then ${writeCodeSh("$1", REBOOT_RC)}; fi; return 0; }`,
].join("\n");
export const endUnfinishedSessionsSh = (homeDir: string): string =>
  `for d in ${shq(homeDir)}/.agent-proc/*/; do [ -d "$d" ] || continue; ${writeCodeSh("$d", REBOOT_RC)}; done`;
const DEFAULT_MAX_BYTES = 64 * 1024;
const ALLOWED_SIGNALS = new Set(["TERM", "KILL", "INT", "HUP", "QUIT"]);
const ID_RE = /^[0-9a-f-]{36}$/;

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");
const fromB64 = (s: string): string => Buffer.from(s, "base64").toString("utf8");

function incompleteUtf8TailBytes(buf: Buffer): number {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const maxCheck = Math.min(buf.length, 3);
  for (let back = 1; back <= maxCheck; back++) {
    const out = decoder.decode(buf.subarray(buf.length - back), { stream: true });
    decoder.decode();
    if (out === "") return back;
  }
  return 0;
}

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

export function redactCommand(command: string, env?: Record<string, string>): string {
  const flagsRedacted = createSecretValueMasker(env)(command).replace(
    /(--?(?:token|password|secret|client[-_]?secret|api[-_]?key)[ =])(?!\$)\S+/gi,
    "$1<redacted>",
  );
  return redactPipedIntoWithToken(flagsRedacted).replace(
    /(export\s+(?=\w*(?:PASS|PASSWORD|SECRET|TOKEN|KEY|IDENTIFIER|CREDENTIAL|PROXY_USER))\w+=')[^']*'/gi,
    "$1<redacted>'",
  );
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
      const script = [
        `P="${processSessionDir(processId)}"`,
        `mkdir -p "$P"`,
        `printf '%s' '${b64(command)}' | base64 -d > "$P/cmd"`,
        ...(envExports ? [`printf '%s' '${b64(envExports)}' | base64 -d > "$P/env"`] : []),
        `printf '%s' '${b64(cwd)}' | base64 -d > "$P/cwd"`,
        `date +%s > "$P/started"`,
        `{ ${BOOT_ID_SH}; } > "$P/boot" 2>/dev/null || true`,
        `[ -p "$P/in" ] || mkfifo "$P/in"`,
        `LAUNCH='d="$1"; cd "$(cat "$d/cwd")" 2>/dev/null; if [ -f "$d/env" ]; then . "$d/env"; rm -f "$d/env"; fi; exec 3<>"$d/in"; cpid=""; _wr(){ ${writeCodeSh("$d", '"$1"')}; }; _fin(){ _wr 143; trap - TERM INT HUP QUIT; [ -n "$cpid" ] && kill -TERM "$cpid" 2>/dev/null; kill -TERM -$$ 2>/dev/null; exit 143; }; trap _fin TERM INT HUP QUIT; ${PREFERRED_SHELL} "$d/cmd" <&3 >"$d/out" 2>&1 & cpid=$!; wait "$cpid"; rc=$?; _wr "$rc"'`,
        `if command -v setsid >/dev/null 2>&1; then setsid sh -c "$LAUNCH" _ "$P" >/dev/null 2>&1 & else sh -c "$LAUNCH" _ "$P" >/dev/null 2>&1 & fi`,
        `echo $! > "$P/pid"`,
        `echo OK`,
      ].join("\n");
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
        `if [ "$end" -lt "$sz" ]; then echo "MORE=1"; fi`,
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
      const status = parseStatus(st[1]!);
      const more = hasMarker(out.slice(0, dataIdx), "MORE=1");
      const raw = dataLine ? Buffer.from(dataLine, "base64") : Buffer.alloc(0);
      const trim = status.state === "running" || more ? incompleteUtf8TailBytes(raw) : 0;
      const drop = trim > 0 && (trim < raw.length || raw.length < maxBytes) ? trim : 0;
      return {
        chunks: (drop > 0 ? raw.subarray(0, raw.length - drop) : raw).toString("utf8"),
        cursor: Number.parseInt(cur[1]!, 10) - drop,
        status,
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
