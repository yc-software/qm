import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

type Advisory = { name?: string; severity?: string; title?: string; url?: string };
export type AuditReport = { vulnerabilities?: Record<string, { severity?: string; via?: unknown[] }> };
export type AuditException = { advisory: string; until: string; reason: string };
type AuditRun = { status: number | null; signal?: string | null; stdout: string; stderr: string; error?: Error };

export const AUDIT_EXCEPTIONS: AuditException[] = [];

const BELOW_THE_GATE = new Set(["info", "low"]);
const gated = (severity?: string) => !BELOW_THE_GATE.has(severity ?? "");
const advisoryId = (url?: string) => (url && URL.canParse(url) ? new URL(url).pathname.split("/").at(-1) : undefined);
const isDay = (day: string) => {
  const date = new Date(day);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === day;
};

export function auditReport(run: AuditRun): AuditReport {
  if (run.error) throw new Error(`npm audit did not start: ${run.error.message}`, { cause: run.error });
  const output = `npm audit exited ${run.status ?? run.signal} and printed:\n${run.stderr}${run.stdout}`;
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

function registryUnavailable(run: AuditRun) {
  if (run.error || run.status !== 1) return false;
  try {
    const { statusCode, vulnerabilities } = JSON.parse(run.stdout) as {
      statusCode?: unknown;
      vulnerabilities?: unknown;
    };
    return vulnerabilities === undefined && typeof statusCode === "number" && statusCode >= 500;
  } catch {
    return false;
  }
}

export async function runAudit(
  audit: () => AuditRun,
  waitsMs: number[],
  wait: (ms: number) => Promise<unknown> = sleep,
) {
  let run = audit();
  for (const ms of waitsMs) {
    if (!registryUnavailable(run)) break;
    console.error(
      `npm audit could not reach the advisory service; retrying in ${ms / 1000}s.\n${run.stderr}${run.stdout}`,
    );
    await wait(ms);
    run = audit();
  }
  return run;
}

export function auditFindings(report: AuditReport, exceptions: AuditException[], today: string) {
  const reported = report.vulnerabilities ?? {};
  const advisoriesOf = (name: string, seen = new Set<string>()): Advisory[] => {
    if (seen.has(name)) return [];
    seen.add(name);
    return (reported[name]?.via ?? []).flatMap((item) =>
      typeof item === "string"
        ? advisoriesOf(item, seen)
        : [item && typeof item === "object" ? (item as Advisory) : {}],
    );
  };
  const advisories = new Map<string, Advisory>();
  for (const [name, { severity }] of Object.entries(reported)) {
    const found = advisoriesOf(name).filter((advisory) => gated(advisory.severity));
    if (gated(severity) && !found.length) found.push({ name, severity });
    for (const advisory of found) advisories.set(advisory.url ?? JSON.stringify(advisory), advisory);
  }
  const holds = (exception: AuditException) => isDay(exception.until) && today <= exception.until;
  const findings = [...advisories.values()].map((advisory) => ({
    advisory,
    exception: exceptions.find((candidate) => advisoryId(advisory.url) === candidate.advisory),
  }));
  return {
    allowed: findings.filter(({ exception }) => exception && holds(exception)),
    blocking: findings.filter(({ exception }) => !exception || !holds(exception)),
    ended: exceptions.filter((exception) => !holds(exception)),
  };
}

if (import.meta.main) {
  const audit = await runAudit(
    () => spawnSync("npm", ["audit", "--omit=dev", "--audit-level=info", "--json"], { encoding: "utf8" }),
    [5_000, 20_000, 60_000],
  );
  const today = new Date().toISOString().slice(0, 10);
  const { allowed, blocking, ended } = auditFindings(auditReport(audit), AUDIT_EXCEPTIONS, today);
  const describe = (advisory: Advisory) =>
    advisory.name && advisory.severity && advisory.title && advisory.url
      ? `${advisory.name} (${advisory.severity}): ${advisory.title} ${advisory.url}`
      : `a finding npm reported without a name, severity, title or link: ${JSON.stringify(advisory)}`;
  for (const { advisory, exception } of allowed)
    console.log(`Allowed until ${exception!.until}: ${describe(advisory)}\n  ${exception!.reason}`);
  for (const { advisory } of blocking) console.error(describe(advisory));
  for (const { advisory, until, reason } of ended)
    console.error(
      `The exception for ${advisory} ended on ${until} and must be removed from AUDIT_EXCEPTIONS in scripts/audit-prod.ts.\n  It was: ${reason}`,
    );
  if (blocking.length || ended.length) {
    console.error(
      `Production dependency audit failed: advisories at moderate or above: ${blocking.length}; ended exceptions: ${ended.length}.`,
    );
    process.exit(1);
  }
  console.log(
    `Production dependency audit passed: no advisories at moderate or above (allowed by exception: ${allowed.length}).`,
  );
}
