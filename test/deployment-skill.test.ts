import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

test("the deployment skill ships every provider reference in both skill homes", () => {
  for (const home of [".codex/skills/deploy-qm", "cli/templates/deployment"]) {
    assert.ok(existsSync(`${home}/SKILL.md`), `${home} has its skill`);
    for (const reference of ["fly", "aws", "porter", "render", "slack", "email"]) {
      assert.ok(existsSync(`${home}/references/${reference}.md`), `${home} has the ${reference} reference`);
    }
  }
  assert.ok(existsSync(".codex/skills/deploy-qm/agents/openai.yaml"));
  assert.ok(existsSync("cli/templates/deployment/deployment.md"));
});

test("the source repository has no account-bound production deployment workflow", () => {
  const files = execFileSync("git", ["ls-files"], { encoding: "utf8" }).trim().split("\n").filter(existsSync);
  const retiredStack = ["qm", "deploy"].join("-");
  assert.ok(!files.some((file) => file.startsWith(`${retiredStack}/`)));
  assert.ok(!files.includes(".github/workflows/deploy.yml"));
  assert.doesNotMatch(
    readFileSync(".github/workflows/cicd.yml", "utf8"),
    /aws-actions\/configure-aws-credentials|flyctl deploy|qm up/,
  );
  assert.ok(!files.some((file) => file.startsWith("cli/templates/workflows/")));
});

test("the Slack configuration-token walkthrough asset is a GIF", () => {
  assert.equal(readFileSync("docs/images/slack-app-config-token-setup.gif").subarray(0, 6).toString("ascii"), "GIF89a");
});
