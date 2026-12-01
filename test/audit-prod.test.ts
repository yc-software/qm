import assert from "node:assert/strict";
import { test } from "node:test";
import { auditFindings, type AuditReport } from "../scripts/audit-prod.ts";

const advisory = (id: string, severity = "critical") => ({
  name: "cross-spawn",
  severity,
  title: "Command injection",
  url: `https://github.com/advisories/${id}`,
});
const report: AuditReport = {
  vulnerabilities: {
    "cross-spawn": { via: [advisory("GHSA-listed"), advisory("GHSA-other", "moderate"), advisory("GHSA-low", "low")] },
    "uses-cross-spawn": { via: ["cross-spawn", advisory("GHSA-listed")] },
  },
};
const exceptions = [{ advisory: "GHSA-listed", until: "2026-12-05", reason: "not reachable" }];
const ids = (findings: Array<{ advisory: { url: string } }>) =>
  findings.map(({ advisory: { url } }) => url.split("/").at(-1));

test("the production audit lets a listed advisory through until its date and no longer", () => {
  const onTheDay = auditFindings(report, exceptions, "2026-12-05");
  assert.deepEqual(ids(onTheDay.allowed), ["GHSA-listed"]);
  assert.deepEqual(ids(onTheDay.blocking), ["GHSA-other"]);

  const dayAfter = auditFindings(report, exceptions, "2026-12-06");
  assert.deepEqual(ids(dayAfter.allowed), []);
  assert.deepEqual(ids(dayAfter.blocking), ["GHSA-listed", "GHSA-other"]);
  assert.equal(dayAfter.blocking[0]!.exception, exceptions[0]);
});
