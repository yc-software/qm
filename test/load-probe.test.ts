import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { takeLoadSample, withLoadProbe } from "../src/sandbox/load-probe.ts";

test("the load probe reports how long the command itself ran on the computer", () => {
  const stdout = execFileSync("sh", ["-c", withLoadProbe("sleep 0.3; echo done")], { encoding: "utf8" });
  const { stdout: output, sample, commandMs } = takeLoadSample(stdout, 0);
  assert.equal(output, "done\n");
  assert.ok(sample);
  assert.ok(commandMs !== undefined && commandMs >= 290 && commandMs < 5_000, `command took ${commandMs} ms`);
});

test(
  "the load probe lists the runs with live processes and the computer's CPUs, leaving out its own probe",
  { skip: !existsSync("/proc/self/environ") },
  async () => {
    const tag = (id: string) => ({
      env: { ...process.env, QM_RUN_ID: `${id}-${process.pid}` },
      stdio: "ignore" as const,
    });
    const jobs = [spawn("sleep", ["5"], tag("other"))];
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const stdout = execFileSync("sh", ["-c", withLoadProbe("true", `mine-${process.pid}`)], { encoding: "utf8" });
      const { sample } = takeLoadSample(stdout, 0);
      assert.deepEqual(
        sample?.liveRuns?.filter((id) => id.endsWith(`-${process.pid}`)),
        [`other-${process.pid}`],
      );
      assert.ok(sample?.cpus && sample.cpus >= 1);
    } finally {
      for (const job of jobs) job.kill();
    }
  },
);
