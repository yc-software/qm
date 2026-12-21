import { shq } from "../util/shell.ts";

export const IO_SATURATED_FULL60 = 50;

export interface LoadSample {
  sampledAt: number;
  ioFull60: number | null;
  load1: number;
  memUsedMb: number;
  memTotalMb: number;
  diskUsedGb: number;
  diskTotalGb: number;
  cpus?: number;
  liveRuns?: string[];
  oomKills?: number;
}

export const RUN_TAG_ENV = "QM_RUN_ID";

const MARKER = "__QM_LOAD__";

const OOM_KILLS = "cat /sys/fs/cgroup/memory.events /proc/vmstat 2>/dev/null | awk '/^oom_kill /{print $2;exit}'";

const PROBE = [
  `io=$(awk '/^full/{split($3,a,"=");print a[2];exit}' /proc/pressure/io 2>/dev/null)`,
  `ld=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)`,
  `lim=$(cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null | head -n1)`,
  `cur=$(cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null | head -n1)`,
  `ina=$(awk '/^(total_)?inactive_file /{print $2;exit}' /sys/fs/cgroup/memory.stat /sys/fs/cgroup/memory/memory.stat 2>/dev/null)`,
  `mem=$(awk -v l="$lim" -v c="$cur" -v i="\${ina:-0}" '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{if(!t)exit;u=(t-a)*1024;t*=1024;if(l~/^[0-9]+$/&&l<t&&c~/^[0-9]+$/){t=l;u=c-i}print int(u/1048576), int(t/1048576)}' /proc/meminfo 2>/dev/null)`,
  `dsk=$(df -Pk . 2>/dev/null | awk 'NR==2{print $3, $2}')`,
  `oom=$(${OOM_KILLS} | awk -v b="$__qm_oom" '{if(b~/^[0-9]+$/)print $1-b}')`,
  `cpu=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)`,
  `cpu=$(awk -v n="$cpu" '$1~/^[0-9]+$/&&$2>0{q=$1/$2;c=int(q);if(c<q)c++;if(c<n||n!~/^[0-9]+$/)n=c}END{print n}' /sys/fs/cgroup/cpu.max 2>/dev/null || echo "$cpu")`,
  `runs=-`,
  `if cat /proc/self/environ >/dev/null 2>&1; then runs=+$(grep -ahz '^${RUN_TAG_ENV}=' /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | sed -n 's/^${RUN_TAG_ENV}=\\([A-Za-z0-9_.:-]*\\)$/\\1/p' | sort -u | paste -sd, -); fi`,
  `printf '\\n${MARKER} %s %s %s %s %s %s %s %s %s\\n' "\${io:--}" "\${ld:--}" "\${mem:-- -}" "\${dsk:-- -}" "\${__qm_t0:--}" "\${__qm_t1:--}" "\${cpu:--}" "\${runs:--}" "\${oom:--}"`,
].join("\n");

const UPTIME = (name: string): string => `{ read ${name} __qm_idle < /proc/uptime; } 2>/dev/null || ${name}=-`;

export const withLoadProbe = (command: string, runId?: string): string =>
  `${runId ? `export ${RUN_TAG_ENV}=${shq(runId)}\n` : ""}${UPTIME("__qm_t0")}\n__qm_oom=$(${OOM_KILLS})\n(eval ${shq(command)})\n__qm_rc=$?\n${UPTIME("__qm_t1")}\n(set +eu\nunset ${RUN_TAG_ENV}\n${PROBE}\n) 2>/dev/null\n(exit $__qm_rc)`;

const num = (raw: string | undefined): number | null => {
  if (raw === undefined || raw === "-") return null;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
};

const tenth = (value: number): number => Math.round(value * 10) / 10;

export function takeLoadSample(
  stdout: string,
  now: number,
): { stdout: string; sample?: LoadSample; commandMs?: number } {
  const at = stdout.lastIndexOf(`\n${MARKER} `);
  if (at < 0) return { stdout };
  const end = stdout.indexOf("\n", at + 1);
  const line = stdout.slice(at + MARKER.length + 2, end < 0 ? undefined : end);
  const rest = stdout.slice(0, at) + (end < 0 ? "" : stdout.slice(end + 1));
  const fields = line.split(" ");
  const [io, load1, memUsed, memTotal, diskUsed, diskTotal, startedAt, endedAt, cpus, , oomKills] = fields.map(num);
  const runs = fields[9]?.startsWith("+") ? fields[9].slice(1).split(",").filter(Boolean) : undefined;
  const timed =
    fields.length === 11 && startedAt != null && endedAt != null && endedAt >= startedAt
      ? { commandMs: Math.round((endedAt - startedAt) * 1000) }
      : {};
  if (fields.length !== 11 || load1 == null || memUsed == null || !memTotal || diskUsed == null || !diskTotal)
    return { stdout: rest, ...timed };
  return {
    stdout: rest,
    ...timed,
    sample: {
      sampledAt: now,
      ioFull60: io ?? null,
      load1,
      memUsedMb: memUsed,
      memTotalMb: memTotal,
      diskUsedGb: tenth(diskUsed / 2 ** 20),
      diskTotalGb: tenth(diskTotal / 2 ** 20),
      ...(cpus ? { cpus } : {}),
      ...(runs ? { liveRuns: runs } : {}),
      ...(oomKills ? { oomKills } : {}),
    },
  };
}
