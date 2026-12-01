import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

type Advisory = { name: string; severity: string; title: string; url: string };
export type AuditReport = { vulnerabilities?: Record<string, { via?: Array<string | Advisory> }> };
export type AuditException = { advisory: string; until: string; reason: string };

export const AUDIT_EXCEPTIONS: AuditException[] = [
  {
    advisory: "GHSA-ghv9-86vm-4v8m",
    until: "2026-12-05",
    reason:
      "cross-spawn's command injection needs a batch file spawned on Windows and core runs on Linux; the patched releases (7.1.0 and later) are younger than min-release-age allows until this date",
  },
];

const GATED = new Set(["moderate", "high", "critical"]);

export function auditFindings(report: AuditReport, exceptions: AuditException[], today: string) {
  const advisories = new Map<string, Advisory>();
  for (const { via = [] } of Object.values(report.vulnerabilities ?? {}))
    for (const item of via) if (typeof item !== "string" && GATED.has(item.severity)) advisories.set(item.url, item);
  const findings = [...advisories.values()].map((advisory) => ({
    advisory,
    exception: exceptions.find((candidate) => advisory.url.endsWith(`/${candidate.advisory}`)),
  }));
  return {
    allowed: findings.filter(({ exception }) => exception && today <= exception.until),
    blocking: findings.filter(({ exception }) => !exception || today > exception.until),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const audit = spawnSync("npm", ["audit", "--omit=dev", "--json"], { encoding: "utf8" });
  const report = JSON.parse(audit.stdout || "{}") as AuditReport;
  if (!report.vulnerabilities) {
    console.error(`npm audit returned no report (exit ${audit.status}):\n${audit.stderr || audit.stdout}`);
    process.exit(1);
  }
  const describe = ({ name, severity, title, url }: Advisory) => `${name} (${severity}): ${title} ${url}`;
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
