import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { swallowAs } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { assertProcessId, BOOT_ID_SH, processSessionDir, REAP_SH, writeCodeSh } from "./exec-process-session.ts";
import type { ExecOptions } from "./sandbox.ts";

export class CommandDetached extends Error {
  readonly processId: string;
  constructor(processId: string) {
    super(`command left running as ${processId}`);
    this.processId = processId;
    this.name = "CommandDetached";
  }
}

export const DAEMON_KILL_GRACE_SEC = 5;

const GONE_CODE = 125;
const goneNote = (uid: string): string => `no command ${uid}`;

export function commandGone(result: { code: number; stdout: string }, uid: string): boolean {
  return result.code === GONE_CODE && result.stdout.trim() === goneNote(uid);
}

function commandDirSh(uid: string): string {
  assertProcessId(uid);
  return `P="${processSessionDir(uid)}"`;
}

const asSession = (script: string, uid: string): string => {
  if (Buffer.byteLength(script, "utf8") <= 64 * 1024) return `exec setsid sh -c ${shq(script)}`;
  const spooled = shq(`/tmp/.exec-${uid}.sh`);
  const delimiter = `QM_EXEC_${randomUUID().replaceAll("-", "")}`;
  return `(umask 077; cat > ${spooled} <<'${delimiter}'
rm -f ${spooled}
${script}
${delimiter}
) && exec setsid sh ${spooled}`;
};

export function killableScript(innerScript: string, uid: string, timeoutSec?: number): string {
  const expire = `[ -d "$2" ] && [ ! -s "$2/code" ] && { ${writeCodeSh("$2", 124)}; kill -TERM -"$3" 2>/dev/null; }`;
  const dog =
    timeoutSec === undefined
      ? ""
      : `setsid sh -c ${shq(`sleep "$1"; ${expire}`)} _ ${timeoutSec} "$P" $$ </dev/null >/dev/null 2>&1 & dog=$!; `;
  const job = `P="$1"; ${dog}sh "$P/cmd" & wait $!; rc=$?; ${writeCodeSh("$P", '"$rc"')}; ${dog && 'kill -TERM -"$dog" 2>/dev/null; '}exit "$rc"`;
  return asSession(
    `S=${shq(innerScript)}
${commandDirSh(uid)}
(umask 077; mkdir -p "$P" && printf 'rm -f "$0"\\n%s\\n' "$S" > "$P/cmd" && date +%s > "$P/started" && { ${BOOT_ID_SH}; } > "$P/boot") 2>/dev/null || exec sh -c "$S"
_expire() { ${writeCodeSh("$P", 124)}; kill -TERM -"$job" 2>/dev/null; }
_finish() { mkdir "$P/claim" 2>/dev/null || exit 0; cat "$P/out"; cat "$P/err" >&2; rc=$(cat "$P/code"); rm -rf "$P"; exit "$rc"; }
trap 'trap "" TERM; [ -d "$P/claim" ] || _expire; _finish' TERM
setsid sh -c ${shq(job)} _ "$P" </dev/null >"$P/out" 2>"$P/err" &
job=$!
echo "$job" > "$P/pid"
wait "$job" 2>/dev/null
rc=$?
${writeCodeSh("$P", '"$rc"')}
_finish`,
    uid,
  );
}

function attachScript(uid: string, timeoutSec?: number): string {
  const overdue = timeoutSec === undefined ? "" : `\n  [ "$(date +%s)" -lt "$end" ] || _expire`;
  return asSession(
    `${commandDirSh(uid)}
_gone() { [ -d "$P" ] || { echo ${shq(goneNote(uid))}; exit ${GONE_CODE}; }; }
_gone
${REAP_SH}
_reap "$P"
job=$(cat "$P/pid" 2>/dev/null)
end=$(( $(date +%s) + ${timeoutSec ?? 0} ))
_expire() { ${writeCodeSh("$P", 124)}; kill -TERM -"$job" 2>/dev/null; }
trap _expire TERM
while [ ! -s "$P/code" ]; do
  _gone
  kill -0 -"$job" 2>/dev/null || ${writeCodeSh("$P", 137)}${overdue}
  sleep 0.2
done
cat "$P/out"; cat "$P/err" >&2; exit "$(cat "$P/code")"`,
    uid,
  );
}

export function dropScript(uid: string): string {
  return `${commandDirSh(uid)}
rm -rf "$P"`;
}

function killScript(uid: string): string {
  return `${commandDirSh(uid)}
i=0
while [ $i -lt 5 ]; do
  pgid=$(cat "$P/pid" 2>/dev/null)
  if [ -n "$pgid" ]; then kill -KILL -"$pgid" 2>/dev/null; break; fi
  i=$((i+1))
  sleep 0.1
done`;
}

function claimScript(uid: string): string {
  return `${commandDirSh(uid)}
mkdir "$P/claim" 2>/dev/null || true`;
}

export async function runAbortable<T>(
  opts: ExecOptions | undefined,
  script: string,
  exec: (script: string) => Promise<T>,
  kill: (script: string) => Promise<unknown>,
  label: string,
): Promise<T> {
  const signal = opts?.signal;
  if (!signal && !opts?.attach) return exec(script);
  signal?.throwIfAborted();
  const uid = opts?.processId ?? randomUUID();
  const timeoutSec = opts?.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) : undefined;
  const wrapped = opts?.attach ? attachScript(uid, timeoutSec) : killableScript(script, uid, timeoutSec);
  if (!signal) return exec(wrapped);
  const inContext = AsyncLocalStorage.snapshot();
  let detaching: Promise<never> | undefined;
  let onAbort = (): void => {};
  const left = new Promise<never>((_, reject) => {
    onAbort = () => {
      if (opts.detach?.aborted) {
        const claimed = opts.attach
          ? Promise.resolve()
          : inContext(() => kill(claimScript(uid))).catch(
              swallowAs(`${label}: hand over a command left running`, undefined),
            );
        detaching = claimed.then(() => Promise.reject(new CommandDetached(uid)));
        detaching.catch(reject);
        return;
      }
      inContext(() => {
        kill(killScript(uid)).catch(swallowAs(`${label}: kill in-flight exec`, undefined));
      });
    };
  });
  signal.addEventListener("abort", onAbort, { once: true });
  const running = exec(wrapped).catch((error: unknown) => {
    if (detaching) return detaching;
    throw error;
  });
  try {
    return await Promise.race([running, left]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
