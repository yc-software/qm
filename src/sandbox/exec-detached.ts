import { randomUUID } from "node:crypto";
import { sleep } from "../util/async.ts";
import { swallowAs } from "../util/errors.ts";
import { shq } from "../util/shell.ts";

const EXIT_GRACE_MS = 60_000;
const POLL_MS = 2_000;

type RawExec<R> = (name: string, script: string, timeoutSec: number) => Promise<R>;

interface Settled {
  code: number;
  stdout: string;
}

export async function awaitDetached(
  label: string,
  exec: RawExec<Settled>,
  name: string,
  body: string,
  rcFile: string,
  timeoutSec: number,
  launchProbe?: { file: string; when: (error: unknown) => boolean },
): Promise<void> {
  try {
    const start = await exec(name, `nohup sh -c ${shq(body)} >/dev/null 2>&1 & echo launched`, 30);
    if (start.code !== 0 || !start.stdout.includes("launched"))
      throw new Error(`${label} exec ${name}: background launch failed (rc=${start.code})`);
  } catch (error) {
    if (!launchProbe?.when(error)) throw error;
    const probe = await exec(name, `test -f ${shq(launchProbe.file)}`, 30).catch(
      swallowAs(`${label}: checking detached launch`, undefined),
    );
    if (probe?.code !== 0) throw error;
  }
  const deadline = Date.now() + timeoutSec * 1000 + EXIT_GRACE_MS;
  for (;;) {
    const poll = await exec(name, `[ -f ${rcFile} ] && echo settled || echo running`, 30);
    if (poll.stdout.includes("settled")) return;
    if (Date.now() > deadline)
      throw new Error(`${label} exec ${name}: no exit after ${timeoutSec}s (+grace); leaving ${rcFile}`);
    await sleep(POLL_MS);
  }
}

export async function execDetached<R extends Settled>(
  label: string,
  exec: RawExec<R>,
  homeDir: string,
  name: string,
  command: string,
  timeoutSec: number,
  options?: { atomicCompletion: boolean; lostLaunchReply?: (error: unknown) => boolean },
): Promise<R> {
  const spool = `${homeDir}/.qm-exec-${randomUUID()}`;
  const [out, err, rc] = [`${spool}.out`, `${spool}.err`, `${spool}.rc`];
  const probe = options?.lostLaunchReply && { file: out, when: options.lostLaunchReply };
  const publish = options?.atomicCompletion ? `echo $? > ${rc}.tmp && mv ${rc}.tmp ${rc}` : `echo $? > ${rc}`;
  const body = `${command} > ${out} 2> ${err}; ${publish}`;
  await awaitDetached(label, exec, name, body, rc, timeoutSec, probe);
  return exec(name, `__rc=$(cat ${rc}); cat ${out}; cat ${err} >&2; rm -f ${out} ${err} ${rc}; exit $__rc`, 60);
}
