import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAwsPublicRouting } from "../src/backends/aws-routing-checks.ts";
import { loadConfigAt } from "../src/config.ts";
import { terraformVars } from "../src/terraform.ts";

function fixture(paths: unknown = ["/hooks/*"], blueGreen = false, priority = "2", tagKey?: string) {
  const dir = mkdtempSync(join(tmpdir(), "qm-public-paths-"));
  const configPath = join(dir, "qm.config.jsonc");
  const service = (name: string) => ({
    ecrRepository: name,
    ecsService: name,
    cpu: 256,
    memory: 512,
    architecture: "arm64",
    targetGroup: name,
  });
  writeFileSync(
    configPath,
    JSON.stringify({
      contract: 1,
      orgId: "acme",
      target: "aws",
      publicUrl: "https://acme.example",
      services: ["core"],
      env: { core: { AWS_DEPLOY_IMAGE: "acme-sandbox" } },
      plugins: [{ name: "hooks", image: "ghcr.io/acme/hooks:1" }],
      aws: {
        accountId: "123456789012",
        region: "us-west-2",
        cluster: "acme",
        deployRoleArn: "arn:aws:iam::123456789012:role/deploy",
        secretsPrefix: "acme/",
        imageLabel: "latest",
        networking: { cloudMapNamespace: "acme.internal" },
        services: {
          core: service("core"),
          hooks: { ...service("hooks"), publicPaths: paths },
        },
      },
    }),
  );
  const frontDoor = "core";
  const names = ["core-public", "hooks"];
  const groupName = (name: string): string => (name === "core-public" ? frontDoor : name);
  const groups = names.flatMap((name) => [
    { TargetGroupArn: name, TargetGroupName: groupName(name) },
    ...(blueGreen ? [{ TargetGroupArn: `${name}-alternate`, TargetGroupName: `${name}-alternate` }] : []),
  ]);
  const rules = names
    .filter((name) => blueGreen || name !== "core-public")
    .map((name) => ({
      RuleArn: `${name}-rule`,
      IsDefault: false,
      Priority: name === "hooks" ? priority : "50000",
      Actions: [
        blueGreen
          ? {
              Type: "forward",
              ForwardConfig: {
                TargetGroups: [
                  { TargetGroupArn: name, Weight: 1 },
                  { TargetGroupArn: `${name}-alternate`, Weight: 0 },
                ],
              },
            }
          : { Type: "forward", TargetGroupArn: name },
      ],
      Conditions: [
        { Field: "path-pattern", PathPatternConfig: { Values: name === "core-public" ? ["/*"] : ["/hooks/*"] } },
      ],
    }));
  if (tagKey) {
    rules.unshift({ ...rules[0]!, RuleArn: "relay", Actions: [{ Type: "forward", TargetGroupArn: "relay" }] });
    groups.push({ TargetGroupArn: "relay", TargetGroupName: "relay" });
  }
  const responses = {
    "describe-load-balancers": {
      LoadBalancers: [{ LoadBalancerArn: "alb", DNSName: "acme.example", State: { Code: "active" } }],
    },
    "describe-listeners": {
      Listeners: [
        {
          ListenerArn: "listener",
          Port: 443,
          Protocol: "HTTPS",
          Certificates: [{ CertificateArn: "cert" }],
          DefaultActions: [
            blueGreen
              ? { Type: "fixed-response", FixedResponseConfig: { StatusCode: "404" } }
              : { Type: "forward", TargetGroupArn: "core-public" },
          ],
        },
      ],
    },
    "describe-target-groups": { TargetGroups: groups },
    "describe-rules": { Rules: rules },
    "describe-tags": { TagDescriptions: [{ ResourceArn: "relay", Tags: [{ Key: tagKey }] }] },
  };
  const bin = join(dir, "aws");
  const write = () =>
    writeFileSync(
      bin,
      `#!${process.execPath}\nconst responses=${JSON.stringify(responses)};for(const arg of process.argv){if(responses[arg]){console.log(JSON.stringify(responses[arg]));process.exit(0)}}process.exit(1);`,
      { mode: 0o755 },
    );
  write();
  const prior = process.env.AWS_BIN;
  process.env.AWS_BIN = bin;
  const attachment = (name: string) => ({
    targetGroupArn: name,
    ...(blueGreen
      ? {
          advancedConfiguration: {
            alternateTargetGroupArn: `${name}-alternate`,
            productionListenerRule: `${name}-rule`,
          },
        }
      : {}),
  });
  const services = new Map([
    ["core", { loadBalancers: [attachment("core-public")] }],
    ["hooks", { loadBalancers: [attachment("hooks")] }],
  ]);
  return {
    configPath,
    services,
    groups,
    rules,
    write,
    close() {
      if (prior === undefined) delete process.env.AWS_BIN;
      else process.env.AWS_BIN = prior;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const blueGreen of [false, true]) {
  test(`declared public plugin paths qualify ${blueGreen ? "blue/green" : "rolling"} ingress`, () => {
    const f = fixture(undefined, blueGreen);
    try {
      const config = loadConfigAt(f.configPath).config;
      assert.equal(assertAwsPublicRouting(config, f.services).get("hooks"), "hooks");
      assert.match(terraformVars(config), /"public_paths": \[\s*"\/hooks\/\*"/);
    } finally {
      f.close();
    }
  });
}

test("public plugin cannot sit behind core's blue/green front-door route", () => {
  const f = fixture(undefined, true, "50001");
  try {
    assert.throws(() => assertAwsPublicRouting(loadConfigAt(f.configPath).config, f.services), /must precede/);
  } finally {
    f.close();
  }
});

test("public plugin live routing cannot broaden declared paths", () => {
  const f = fixture(["/hooks/events/*"]);
  try {
    assert.throws(() => assertAwsPublicRouting(loadConfigAt(f.configPath).config, f.services), /exactly its declared/);
  } finally {
    f.close();
  }
});

for (const paths of [[], ["/*"], ["/v1/*"], ["/hooks/../*"], ["/hooks/?"], ["/hooks/*", "/hooks/*"]]) {
  test(`reject unsafe public plugin paths ${JSON.stringify(paths)}`, () => {
    const f = fixture(paths);
    try {
      assert.throws(() => loadConfigAt(f.configPath), /publicPaths/);
    } finally {
      f.close();
    }
  });
}

for (const name of ["v1", "d", "key", "models", "slack"]) {
  test(`a plugin cannot claim the core ${name} namespace`, () => {
    const f = fixture();
    try {
      const raw = JSON.parse(readFileSync(f.configPath, "utf8"));
      raw.plugins[0].name = name;
      raw.aws.services[name] = { ...raw.aws.services.hooks, publicPaths: [`/${name}/*`] };
      delete raw.aws.services.hooks;
      writeFileSync(f.configPath, JSON.stringify(raw));
      assert.throws(() => loadConfigAt(f.configPath), /publicPaths|collides|built-in/);
    } finally {
      f.close();
    }
  });
}

test("the egress proxy may sit behind its own load balancer while other private services may not", () => {
  const f = fixture();
  try {
    const loaded = loadConfigAt(f.configPath).config;
    const proxy = { ecrRepository: "egress-proxy", ecsService: "egress-proxy", cpu: 256, memory: 512 };
    const jobs = { ecrRepository: "jobs", ecsService: "jobs", cpu: 256, memory: 512 };
    const config = {
      ...loaded,
      services: [...loaded.services, "egress-proxy" as const],
      aws: { ...loaded.aws!, services: { ...loaded.aws!.services, "egress-proxy": proxy, jobs } },
    };
    const services = new Map([...f.services, ["egress-proxy", { loadBalancers: [{ targetGroupArn: "nlb-tcp" }] }]]);
    services.set("jobs", { loadBalancers: [] });
    assert.equal(assertAwsPublicRouting(config, services).has("egress-proxy"), false);
    services.set("jobs", { loadBalancers: [{ targetGroupArn: "nlb-tcp" }] });
    assert.throws(() => assertAwsPublicRouting(config, services), /private ECS service jobs is attached/);
  } finally {
    f.close();
  }
});

test("routing leaves out only listener rules tagged as operator-managed", () => {
  for (const blueGreen of [false, true]) {
    for (const tagKey of ["qm:operator-managed", "Name"]) {
      const f = fixture(undefined, blueGreen, "2", tagKey);
      try {
        const route = () => assertAwsPublicRouting(loadConfigAt(f.configPath).config, f.services);
        if (tagKey === "Name") {
          assert.throws(route);
          continue;
        }
        assert.equal(route().get("hooks"), "hooks");
        f.rules.push({ ...f.rules[0]!, RuleArn: "untagged", Priority: "40000" });
        f.write();
        assert.throws(route, /non-default rules/);
        f.rules.pop();
        f.groups.push({ TargetGroupArn: "stray", TargetGroupName: "stray" });
        f.write();
        assert.throws(route, /private or unknown services/);
      } finally {
        f.close();
      }
    }
  }
});
