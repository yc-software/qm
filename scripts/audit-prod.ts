import { spawnSync } from "node:child_process";

type Advisory = { name?: string; severity?: string; title?: string; url?: string };
export type AuditReport = { vulnerabilities?: Record<string, { severity?: string; via?: unknown[] }> };
export type AuditException = { advisory: string; until: string; reason: string };
type AuditRun = { status: number | null; signal?: string | null; stdout: string; stderr: string; error?: Error };

export const AUDIT_EXCEPTIONS: AuditException[] = [
  {
    advisory: "GHSA-ghv9-86vm-4v8m",
    until: "2026-12-05",
    reason:
      "cross-spawn's command injection needs a batch file spawned on Windows and core runs on Linux; the patched releases (7.1.0 and later) are younger than min-release-age allows until this date",
  },
  {
    advisory: "GHSA-m6qr-m48x-3xhh",
    until: "2026-12-05",
    reason:
      "cross-spawn's argument injection needs backslashes before a double quote on Windows and core runs on Linux; the patched releases (7.1.0 and later) are younger than min-release-age allows until this date",
  },
  {
    advisory: "GHSA-w3gc-668g-rf8f",
    until: "2026-12-05",
    reason:
      "cross-spawn's command injection needs a command that is not a plain program name or path to reach cmd.exe on Windows and core runs on Linux; the patched releases (7.1.1 and later) are younger than min-release-age allows until this date",
  },
  {
    advisory: "GHSA-25mm-r35j-6hgm",
    until: "2026-12-05",
    reason:
      "tar's hang is in synchronous extraction, and its only production user here is the e2b SDK, which calls tar only to create archives; the patched release (8.0.0) is younger than min-release-age allows until this date",
  },
  ...[
    "GHSA-mhqm-9wj8-w7r4",
    "GHSA-jmj2-9c5q-vw73",
    "GHSA-hqgx-p3r3-2cfg",
    "GHSA-gvrf-jx37-rjv5",
    "GHSA-6wwr-g865-f46r",
    "GHSA-4pf9-5fpx-xmr6",
    "GHSA-3wwj-8j6r-q339",
    "GHSA-98v3-7xjr-fg83",
  ].map((advisory) => ({
    advisory,
    until: "2026-12-05",
    reason:
      "tar's symlink escapes and async deadlock are all in extraction, and its only production user here is the e2b SDK, which calls tar only to create archives; the patched release (8.0.0) is younger than min-release-age allows until this date",
  })),
  ...[
    "GHSA-wpwg-r92p-fjjh",
    "GHSA-rgjp-p5j7-w36x",
    "GHSA-qv2w-fc3h-pm27",
    "GHSA-p96f-8xj2-g85p",
    "GHSA-mpg7-vg3p-wc3m",
    "GHSA-ffhw-4r4q-5cwv",
    "GHSA-7c32-79xj-j3jp",
    "GHSA-72fp-85cc-g945",
    "GHSA-ph3c-p786-j4rp",
  ].map((advisory) => ({
    advisory,
    until: "2026-12-05",
    reason:
      "tar's header, PAX, path-reservation and zstd findings all need an attacker-supplied archive to be parsed or extracted, and its only production user here is the e2b SDK, which calls tar only to create archives; the patched releases (up to 8.0.2) are younger than min-release-age allows until this date",
  })),
  {
    advisory: "GHSA-9239-v992-p74f",
    until: "2026-12-05",
    reason:
      "tar's maxDecompressionRatio bypass needs an attacker-supplied archive to be extracted, and its only production user here is the e2b SDK, which calls tar only to create archives; the patched release (8.0.0) is younger than min-release-age allows until this date",
  },
  ...["GHSA-xm6h-2993-3ch9", "GHSA-9hmx-4f52-v64x"].map((advisory) => ({
    advisory,
    until: "2026-12-05",
    reason:
      "tar's memory amplification and unbuffered decompression both need an attacker-supplied archive to be extracted, and its only production user here is the e2b SDK, which calls tar only to create archives; the patched release (8.0.0) is younger than min-release-age allows until this date",
  })),
];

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
  const audit = spawnSync("npm", ["audit", "--omit=dev", "--audit-level=info", "--json"], { encoding: "utf8" });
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
