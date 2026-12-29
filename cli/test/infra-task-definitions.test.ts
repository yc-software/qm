import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteAwsTaskDefinitions } from "../src/commands/infra.ts";
import type { QmConfig } from "../src/config.ts";
import { setEnv, tempDir } from "./fly-fixture.ts";

const config: QmConfig = {
  contract: 1,
  orgId: "acme",
  publicUrl: "https://agent.acme.example",
  target: "aws",
  services: ["core"],
  plugins: [{ name: "linear", image: "ghcr.io/acme/linear:1" }],
  skills: [],
  env: {},
  imageOverrides: {},
  aws: {
    accountId: "123456789012",
    region: "us-west-2",
    cluster: "acme-qm",
    deployRoleArn: "arn:aws:iam::123456789012:role/deploy",
    secretsPrefix: "acme/qm/",
    imageLabel: "release",
    networking: { cloudMapNamespace: "acme.internal" },
    services: {
      core: { ecrRepository: "acme-core", ecsService: "acme-core", cpu: 2048, memory: 4096 },
      linear: { ecrRepository: "acme-web", ecsService: "acme-web", cpu: 256, memory: 512 },
    },
  },
};

function fakeAws(t: TestContext, account = "123456789012", failDeletes = false, deployment = "acme"): string {
  const dir = tempDir(t);
  const bin = join(dir, "aws-fake");
  const log = join(dir, "aws.log");
  writeFileSync(log, "");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const text = args.join(" ");
fs.appendFileSync(${JSON.stringify(log)}, text + "\\n");
const after = (flag) => args[args.indexOf(flag) + 1];
const arn = (family, revision) => "arn:aws:ecs:us-west-2:123456789012:task-definition/" + family + ":" + revision;
if (text.includes("sts get-caller-identity")) console.log(${JSON.stringify(account)});
else if (text.includes("ecs list-task-definitions")) {
  const family = after("--family-prefix");
  const status = after("--status");
  let taskDefinitionArns = [];
  if (family === "acme-core" && status === "ACTIVE") taskDefinitionArns = [...Array(12)].map((_, i) => arn(family, i + 1)).concat(arn(family, 30), arn("acme-core-extra", 99));
  if (family === "acme-core" && status === "INACTIVE") taskDefinitionArns = [arn(family, 20), arn(family, 21), arn(family, 22), arn("acme-core-old", 1)];
  if (family === "acme-web" && status === "INACTIVE") taskDefinitionArns = [arn(family, 3)];
  console.log(JSON.stringify({ taskDefinitionArns }));
} else if (text.includes("ecs delete-task-definitions")) {
  if (${JSON.stringify(failDeletes)}) console.log(JSON.stringify({ failures: [{ arn: arn("acme-core", 1), reason: "TASK_ECS_SERVICE_REFERENCE" }] }));
  else console.log(JSON.stringify({ failures: [] }));
} else if (text.includes("ecs list-tags-for-resource")) {
  console.log(JSON.stringify({ tags: [{ key: "ManagedBy", value: "qm-cli" }, { key: "Deployment", value: ${JSON.stringify(deployment)} }] }));
} else console.log("{}");
`,
  );
  chmodSync(bin, 0o755);
  setEnv(t, "AWS_BIN", bin);
  return log;
}

test("infra delete-task-definitions removes every revision of exact configured families in API-sized batches", async (t) => {
  const log = fakeAws(t);
  await deleteAwsTaskDefinitions(config);
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const deregistrations = calls.filter((call) => call.includes("ecs deregister-task-definition"));
  assert.equal(deregistrations.length, 13);
  assert.ok(
    deregistrations.every((call) => call.includes("task-definition/acme-core:") && !call.includes("acme-core-extra")),
  );
  const deletions = calls.filter((call) => call.includes("ecs delete-task-definitions"));
  assert.equal(deletions.length, 3);
  assert.deepEqual(
    deletions.map((call) => call.match(/task-definition\//g)?.length),
    [10, 6, 1],
  );
  assert.ok(deletions.every((call) => !call.includes("acme-core-extra") && !call.includes("acme-core-old")));
  assert.ok(calls.indexOf(deregistrations[0]!) > calls.findIndex((call) => call.includes("sts get-caller-identity")));
  assert.ok(
    calls.findIndex((call) => call.includes("dynamodb delete-item")) >
      calls.findIndex((call) => call.includes("ecs delete-task-definitions")),
  );
});

test("infra delete-task-definitions surfaces per-revision deletion failures", async (t) => {
  const log = fakeAws(t, "123456789012", true);
  await assert.rejects(
    () => deleteAwsTaskDefinitions(config),
    /failed to delete task definitions: .*acme-core:1 \(TASK_ECS_SERVICE_REFERENCE\)/,
  );
  assert.match(readFileSync(log, "utf8"), /dynamodb delete-item/);
});

test("infra delete-task-definitions checks the exact AWS account before listing or mutating", async (t) => {
  const log = fakeAws(t, "999999999999");
  await assert.rejects(() => deleteAwsTaskDefinitions(config), /AWS account mismatch/);
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /sts get-caller-identity/);
  assert.doesNotMatch(calls, /ecs |dynamodb /);
});

test("infra delete-task-definitions refuses foreign exact-name families before mutation", async (t) => {
  const log = fakeAws(t, "123456789012", false, "other");
  await assert.rejects(() => deleteAwsTaskDefinitions(config), /ownership tags do not match deployment acme/);
  assert.doesNotMatch(readFileSync(log, "utf8"), /deregister-task-definition|delete-task-definitions/);
});
