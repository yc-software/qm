import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentBuildContextArgs } from "../src/deployment-build-context.ts";

test("a core source build hands the deployment's sandbox-plugins/ to the Dockerfile when it exists", () => {
  const configDir = mkdtempSync(join(tmpdir(), "qm-layer-"));
  assert.deepEqual(deploymentBuildContextArgs(configDir, "core"), []);
  writeFileSync(join(configDir, "sandbox-plugins"), "not a directory");
  assert.deepEqual(deploymentBuildContextArgs(configDir, "core"), []);

  const withDir = mkdtempSync(join(tmpdir(), "qm-layer-"));
  mkdirSync(join(withDir, "sandbox-plugins"));
  assert.deepEqual(deploymentBuildContextArgs(withDir, "core"), [
    "--build-context",
    `sandbox-plugins=${join(withDir, "sandbox-plugins")}`,
  ]);
  assert.deepEqual(deploymentBuildContextArgs(withDir, "slack"), [], "only core loads sandbox plugins");
});
