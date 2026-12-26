import assert from "node:assert/strict";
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

test("the Slack configuration-token walkthrough asset is a GIF", () => {
  assert.equal(readFileSync("docs/images/slack-app-config-token-setup.gif").subarray(0, 6).toString("ascii"), "GIF89a");
});
