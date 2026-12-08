import { posix } from "node:path";
import { shq } from "../util/shell.ts";
import { swallowAs } from "../util/errors.ts";
import {
  execFailureDetail,
  supportsBlobStaging,
  type ProvisionOptions,
  type Sandbox,
  type SandboxHandle,
} from "./sandbox.ts";

const MOVE_TIMEOUT_SEC = 3600;
const STAGING = ".qm-move";
const ARCHIVE = `${STAGING}/home.tgz`;
const AS_ROOT = 'R=""; if [ "$(id -u)" != 0 ] && sudo -n true 2>/dev/null; then R="sudo -n"; fi; ';

const homeOf = (sandbox: Sandbox, handle: SandboxHandle): string => {
  const home = handle.homeDir ?? sandbox.profile.spec?.homeDir;
  if (!home) throw new Error(`${sandbox.profile.backend} reports no home directory to move`);
  return home;
};

async function step(sandbox: Sandbox, handle: SandboxHandle, what: string, script: string): Promise<string> {
  const result = await sandbox.run(handle, script, { timeoutMs: MOVE_TIMEOUT_SEC * 1000 });
  if (result.code !== 0)
    throw new Error(`${what} on ${sandbox.profile.backend} failed: ${execFailureDetail(result, MOVE_TIMEOUT_SEC)}`);
  return result.stdout.trim();
}

export async function moveHome(
  source: Sandbox,
  target: Sandbox,
  scope: string,
  options: ProvisionOptions = {},
): Promise<{ bytes: number; entries: number }> {
  if (!supportsBlobStaging(source) || !supportsBlobStaging(target))
    throw new Error(`moving a home needs blob staging on both ${source.profile.backend} and ${target.profile.backend}`);
  const from = await source.provision(scope, options);
  const to = await target.provision(scope, options);
  const fromArchive = posix.join(homeOf(source, from), ARCHIVE);
  const toArchive = posix.join(homeOf(target, to), ARCHIVE);
  const fromStaging = posix.dirname(fromArchive);
  const toStaging = posix.dirname(toArchive);
  try {
    const packed = await step(
      source,
      from,
      "archiving the home",
      `${AS_ROOT}cd ${shq(homeOf(source, from))} || exit 1; if grep -q ${shq(` ${homeOf(source, from)}/`)} /proc/mounts; then echo "a filesystem is mounted inside the home" >&2; exit 1; fi; mkdir -p ${STAGING} && $R tar --one-file-system --exclude=./${STAGING} -czf ${ARCHIVE} . && $R chmod a+r ${ARCHIVE} && echo "$(sha256sum ${ARCHIVE} | cut -d' ' -f1) $(wc -c < ${ARCHIVE}) $(tar -tzf ${ARCHIVE} | wc -l)"`,
    );
    const [sha, bytes, entries] = packed.split(" ");
    if (!sha || !bytes || !entries) throw new Error(`archiving the home reported ${JSON.stringify(packed)}`);
    const blobId = await source.stageOut(from, posix.relative(from.rootDir, fromArchive), {
      timeoutSec: MOVE_TIMEOUT_SEC,
    });
    await target.stageIn(to, posix.relative(to.rootDir, toArchive), blobId, { timeoutSec: MOVE_TIMEOUT_SEC });
    const differences = await step(
      target,
      to,
      "restoring the home",
      `${AS_ROOT}H=${shq(homeOf(target, to))}; [ -e ${shq(homeOf(source, from))} ] || $R ln -s "$H" ${shq(homeOf(source, from))}; cd "$H" && [ "$(sha256sum ${ARCHIVE} | cut -d' ' -f1)" = ${shq(sha)} ] && tar --no-same-owner -xzf ${ARCHIVE} && { tar --diff -zf ${ARCHIVE} 2>&1 | grep -v -e 'Uid differs' -e 'Gid differs' -e 'Mode differs' || true; }`,
    );
    if (differences) throw new Error(`the restored home differs from its archive: ${differences.slice(0, 500)}`);
    return { bytes: Number(bytes), entries: Number(entries) };
  } finally {
    await Promise.all([
      source
        .run(from, `rm -rf ${shq(fromStaging)} 2>/dev/null || sudo -n rm -rf ${shq(fromStaging)}`)
        .catch(swallowAs("move-home: source archive cleanup", undefined)),
      target.run(to, `rm -rf ${shq(toStaging)}`).catch(swallowAs("move-home: target archive cleanup", undefined)),
    ]);
    await Promise.all([
      source.teardown(from).catch(swallowAs("move-home: source teardown", undefined)),
      target.teardown(to).catch(swallowAs("move-home: target teardown", undefined)),
    ]);
  }
}
