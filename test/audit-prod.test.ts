import assert from "node:assert/strict";
import { test } from "node:test";
import { auditFindings, auditReport, runAudit, type AuditReport } from "../scripts/audit-prod.ts";

const advisory = (id: string, severity = "critical") => ({
  name: "cross-spawn",
  severity,
  title: "Command injection",
  url: `https://github.com/advisories/${id}`,
});
const report: AuditReport = {
  vulnerabilities: {
    "cross-spawn": { via: [advisory("GHSA-listed"), advisory("GHSA-other", "moderate"), advisory("GHSA-low", "low")] },
    "uses-cross-spawn": { severity: "critical", via: ["cross-spawn"] },
  },
};
const exceptions = [{ advisory: "GHSA-listed", until: "2026-12-05", reason: "not reachable" }];
const ids = (findings: Array<{ advisory: { url?: string } }>) =>
  findings.map(({ advisory: { url } }) => url?.split("/").at(-1));

test("the production audit lets a listed advisory through until its date and no longer", () => {
  const onTheDay = auditFindings(report, exceptions, "2026-12-05");
  assert.deepEqual(ids(onTheDay.allowed), ["GHSA-listed"]);
  assert.deepEqual(ids(onTheDay.blocking), ["GHSA-other"]);
  assert.deepEqual(onTheDay.ended, []);

  const dayAfter = auditFindings(report, exceptions, "2026-12-06");
  assert.deepEqual(ids(dayAfter.allowed), []);
  assert.deepEqual(ids(dayAfter.blocking), ["GHSA-listed", "GHSA-other"]);
  assert.deepEqual(auditFindings({ vulnerabilities: {} }, exceptions, "2026-12-06").ended, exceptions);

  const mistyped = [{ ...exceptions[0]!, until: "2026-12-5" }];
  assert.deepEqual(auditFindings(report, mistyped, "2026-12-01").allowed, []);
});

test("the production audit retries only while npm's advisory service is down", async () => {
  const outage = {
    status: 1,
    stdout: '{"statusCode":503,"body":{"error":"Service Unavailable"}}',
    stderr: "npm warn audit 503\n",
  };
  const found = { status: 1, stdout: JSON.stringify(report), stderr: "" };
  const attempts = (runs: (typeof found)[]) => {
    const queue = [...runs];
    const waited: number[] = [];
    return {
      waited,
      go: () =>
        runAudit(
          () => queue.shift()!,
          [1, 2],
          async (ms) => void waited.push(ms),
        ),
    };
  };

  const recovers = attempts([outage, outage, found]);
  assert.deepEqual(auditReport(await recovers.go()), report);
  assert.deepEqual(recovers.waited, [1, 2]);

  const stillDown = await attempts([outage, outage, outage, found]).go();
  assert.throws(
    () => auditReport(stillDown),
    (error: Error) => error.message.includes("503"),
  );

  const forbidden = attempts([{ ...outage, stdout: '{"statusCode":403}' }, found]);
  const refused = await forbidden.go();
  assert.throws(
    () => auditReport(refused),
    (error: Error) => error.message.includes("403"),
  );
  assert.deepEqual(forbidden.waited, []);

  const advisories = attempts([found, outage]);
  assert.deepEqual(auditReport(await advisories.go()), report);
  assert.deepEqual(advisories.waited, []);
});

test("the production audit blocks on anything it cannot read", () => {
  const unreadable: AuditReport = {
    vulnerabilities: {
      odd: { via: [{ name: "odd" }, { severity: "high", url: "not a link/GHSA-listed" }, null] },
      bare: { severity: "critical", via: [] },
    },
  };
  assert.equal(auditFindings(unreadable, exceptions, "2026-12-01").blocking.length, 4);

  const run = (status: number | null, stdout: string) => ({ status, stdout, stderr: "npm error audit endpoint\n" });
  assert.deepEqual(auditReport(run(1, JSON.stringify(report))), report);
  assert.deepEqual(auditReport(run(0, '{"vulnerabilities":{}}')), { vulnerabilities: {} });
  const showsNpm = (error: Error) => error.message.includes("npm error audit endpoint");
  for (const broken of [
    run(1, '{"vulnerabilities":{}}'),
    run(0, JSON.stringify(report)),
    run(2, "{}"),
    run(1, "not json"),
  ])
    assert.throws(() => auditReport(broken), showsNpm);
  assert.throws(
    () => auditReport({ ...run(null, ""), signal: "SIGKILL" }),
    (error: Error) => error.message.includes("exited SIGKILL"),
  );
  assert.throws(
    () => auditReport({ ...run(null, ""), error: new Error("spawn npm ENOENT") }),
    (error: Error) => error.message.includes("ENOENT"),
  );
});
