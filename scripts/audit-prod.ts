import { spawnSync } from "node:child_process";

type Advisory = { name?: string; severity?: string; title?: string; url?: string };
export type AuditReport = { vulnerabilities?: Record<string, { severity?: string; via?: unknown[] }> };
type AuditRun = { status: number | null; signal?: string | null; stdout: string; stderr: string; error?: Error };

const BELOW_THE_GATE = new Set(["info", "low"]);
const gated = (severity?: string) => !BELOW_THE_GATE.has(severity ?? "");

const EXCEPTED_UNTIL = new Map([
  [
    "GHSA-p9q2-3w37-w9wr",
    {
      until: "2027-01-02",
      reason:
        "minimatch's pattern-compile CPU cost is reached only through glob patterns QM writes itself; the patched release (11.0.25) is younger than min-release-age allows until this date",
    },
  ],
]);
const excepted = (advisory: Advisory, now: number) => {
  const exception = EXCEPTED_UNTIL.get(advisory.url?.split("/").at(-1) ?? "");
  return exception !== undefined && now < Date.parse(exception.until);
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

export function auditFindings(report: AuditReport, now = Date.now()): Advisory[] {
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
    for (const advisory of found.filter((advisory) => !excepted(advisory, now)))
      advisories.set(advisory.url ?? JSON.stringify(advisory), advisory);
  }
  return [...advisories.values()];
}

if (import.meta.main) {
  const audit = spawnSync("npm", ["audit", "--omit=dev", "--audit-level=info", "--json"], { encoding: "utf8" });
  const report = auditReport(audit);
  const blocking = auditFindings(report);
  const describe = (advisory: Advisory) =>
    advisory.name && advisory.severity && advisory.title && advisory.url
      ? `${advisory.name} (${advisory.severity}): ${advisory.title} ${advisory.url}`
      : `a finding npm reported without a name, severity, title or link: ${JSON.stringify(advisory)}`;
  for (const advisory of blocking) console.error(describe(advisory));
  for (const advisory of auditFindings(report, Infinity).filter((found) => excepted(found, Date.now()))) {
    const { until, reason } = EXCEPTED_UNTIL.get(advisory.url?.split("/").at(-1) ?? "")!;
    console.log(`Excepted until ${until}: ${describe(advisory)} (${reason})`);
  }
  if (blocking.length) {
    console.error(`Production dependency audit failed: advisories at moderate or above: ${blocking.length}.`);
    process.exit(1);
  }
  console.log("Production dependency audit passed: no unexcepted advisories at moderate or above.");
}
