import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

type Advisory = { name?: string; severity?: string; title?: string; url?: string };
export type AuditReport = { vulnerabilities?: Record<string, { via?: Array<string | Advisory> }> };
export type AuditException = { advisory: string; until: string; reason: string };
type AuditRun = { status: number | null; stdout: string; stderr: string; error?: Error };

export const AUDIT_EXCEPTIONS: AuditException[] = [
  {
    advisory: "GHSA-ghv9-86vm-4v8m",
    until: "2026-12-05",
    reason:
      "cross-spawn's command injection needs a batch file spawned on Windows and core runs on Linux; the patched releases (7.1.0 and later) are younger than min-release-age allows until this date",
  },
];

const BELOW_THE_GATE = new Set(["info", "low"]);

export function auditReport(run: AuditRun): AuditReport {
  if (run.error) throw new Error(`npm audit did not start: ${run.error.message}`, { cause: run.error });
  const output = `npm audit exited ${run.status} and printed:\n${run.stderr}${run.stdout}`;
  let report: AuditReport;
  try {
    report = JSON.parse(run.stdout) as AuditReport;
  } catch (cause) {
    throw new Error(`npm audit printed no JSON report. ${output}`, { cause });
  }
  const reported = Object.keys(report.vulnerabilities ?? {}).length;
  if (!report.vulnerabilities || (run.status === 0) !== (reported === 0) || (run.status !== 0 && run.status !== 1))
    throw new Error(`npm audit's report is missing or at odds with its exit code. ${output}`);
  return report;
}

export function auditFindings(report: AuditReport, exceptions: AuditException[], today: string) {
  const advisories = new Map<string, Advisory>();
  for (const { via = [] } of Object.values(report.vulnerabilities ?? {}))
    for (const item of via)
      if (typeof item !== "string" && !BELOW_THE_GATE.has(item.severity ?? ""))
        advisories.set(item.url ?? JSON.stringify(item), item);
  const findings = [...advisories.values()].map((advisory) => ({
    advisory,
    exception: exceptions.find((candidate) => advisory.url?.endsWith(`/${candidate.advisory}`)),
  }));
  return {
    allowed: findings.filter(({ exception }) => exception && today <= exception.until),
    blocking: findings.filter(({ exception }) => !exception || today > exception.until),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = auditReport(spawnSync("npm", ["audit", "--omit=dev", "--json"], { encoding: "utf8" }));
  const describe = (advisory: Advisory) =>
    advisory.name && advisory.severity && advisory.title && advisory.url
      ? `${advisory.name} (${advisory.severity}): ${advisory.title} ${advisory.url}`
      : `an advisory npm reported without a name, severity, title or link: ${JSON.stringify(advisory)}`;
  const { allowed, blocking } = auditFindings(report, AUDIT_EXCEPTIONS, new Date().toISOString().slice(0, 10));
  for (const { advisory, exception } of allowed)
    console.log(`Allowed until ${exception!.until}: ${describe(advisory)}\n  ${exception!.reason}`);
  for (const { advisory, exception } of blocking)
    console.error(
      `${describe(advisory)}${exception ? `\n  its exception ended on ${exception.until}: ${exception.reason}` : ""}`,
    );
  if (blocking.length) {
    console.error(`Production dependency audit failed: advisories at moderate or above: ${blocking.length}.`);
    process.exit(1);
  }
  console.log(
    `Production dependency audit passed: no advisories at moderate or above (allowed by exception: ${allowed.length}).`,
  );
}
