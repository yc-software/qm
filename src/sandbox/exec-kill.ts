import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { swallowAs } from "../util/errors.ts";
import { shq } from "../util/shell.ts";

export function pgidMarkerPath(uid: string): string {
  return `/tmp/.exec-${uid}.pgid`;
}

export function killableScript(innerScript: string, uid: string): string {
  const marker = shq(pgidMarkerPath(uid));
  const inner = `trap 'trap "" TERM; kill -TERM -$$ 2>/dev/null; exit 124' TERM
echo $$ > ${marker} 2>/dev/null; { ${innerScript}
} & wait $!
__pi_exec_rc=$?
rm -f ${marker} 2>/dev/null
exit $__pi_exec_rc`;
  if (Buffer.byteLength(inner, "utf8") <= 64 * 1024) return `exec setsid sh -c ${shq(inner)}`;
  const script = shq(`/tmp/.exec-${uid}.sh`);
  const delimiter = `QM_EXEC_${randomUUID().replaceAll("-", "")}`;
  return `(umask 077; cat > ${script} <<'${delimiter}'
rm -f ${script}
${inner}
${delimiter}
) && exec setsid sh ${script}`;
}

export function killScript(uid: string): string {
  const marker = shq(pgidMarkerPath(uid));
  return `i=0
while [ $i -lt 5 ]; do
  pgid=$(cat ${marker} 2>/dev/null)
  if [ -n "$pgid" ]; then kill -KILL -"$pgid" 2>/dev/null; rm -f ${marker} 2>/dev/null; break; fi
  i=$((i+1))
  sleep 0.1
done`;
}

export async function runAbortable<T>(
  signal: AbortSignal | undefined,
  script: string,
  exec: (script: string) => Promise<T>,
  kill: (script: string) => Promise<unknown>,
  label: string,
): Promise<T> {
  if (!signal) return exec(script);
  signal.throwIfAborted();
  const killUid = randomUUID();
  const inContext = AsyncLocalStorage.snapshot();
  const onAbort = (): void => {
    inContext(() => {
      kill(killScript(killUid)).catch(swallowAs(`${label}: kill in-flight exec`, undefined));
    });
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await exec(killableScript(script, killUid));
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
