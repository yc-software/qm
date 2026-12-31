import assert from "node:assert/strict";
import { test } from "node:test";
import { auditFindings, auditReport, type AuditReport } from "../scripts/audit-prod.ts";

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

test("the production audit blocks every advisory at moderate or above", () => {
  const ids = auditFindings(report).map(({ url }) => url?.split("/").at(-1));
  assert.deepEqual(ids, ["GHSA-listed", "GHSA-other"]);
  assert.deepEqual(auditFindings({ vulnerabilities: {} }), []);
  const waiting: AuditReport = {
    vulnerabilities: { minimatch: { via: [advisory("GHSA-p9q2-3w37-w9wr", "moderate")] } },
  };
  assert.deepEqual(auditFindings(waiting, Date.parse("2027-01-01")), []);
  assert.equal(auditFindings(waiting, Date.parse("2027-01-02")).length, 1);
});

test("the production audit blocks on anything it cannot read", () => {
  const unreadable: AuditReport = {
    vulnerabilities: {
      odd: { via: [{ name: "odd" }, { severity: "high", url: "not a link/GHSA-listed" }, null] },
      bare: { severity: "critical", via: [] },
    },
  };
  assert.equal(auditFindings(unreadable).length, 4);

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
