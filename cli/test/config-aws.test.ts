import { serviceEnvironment } from "../src/backends/aws.ts";
import { computedSecrets } from "../src/secrets.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { awsWorkloadArchitecture, loadConfigAt, sandboxCoreEnv, type QmConfig } from "../src/config.ts";
import { AWS, AWS_CORE, withAws } from "./config-fixture.ts";

const LINEAR_PLUGIN = [{ name: "linear", image: "ghcr.io/acme/linear:1" }];

test("AWS workload architecture accepts arm64 or amd64 only", () => {
  const core = { ...AWS_CORE, architecture: "amd64" };
  const aws = { ...AWS, services: { core } };
  withAws({ aws }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.aws!.services.core!.architecture, "amd64");
  });
  withAws({ aws: { ...aws, services: { core: { ...core, assumeRoleArns: [] } } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /assumeRoleArns.*must contain at least one IAM role ARN/),
  );
  withAws(
    {
      plugins: LINEAR_PLUGIN,
      aws: {
        ...aws,
        services: {
          core: {
            ...core,
            taskRoleArn: "arn:aws:iam::123456789012:role/acme-task",
            assumeRoleArns: ["arn:aws:iam::111122223333:role/model-gateway"],
          },
          linear: { ecrRepository: "linear", ecsService: "acme-linear", cpu: 512, memory: 1024 },
        },
      },
    },
    ({ path }) => assert.throws(() => loadConfigAt(path), /taskRoleArn.*must be unique.*also used by linear/),
  );
  withAws({ aws: { ...aws, services: { core: { ...core, architecture: "ppc64" } } } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /architecture.*must be "arm64" or "amd64"/);
  });
  withAws({ imageOverrides: { core: "ghcr.io/acme/core:1" } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /core\.architecture is required/);
  });
  withAws(
    {
      plugins: LINEAR_PLUGIN,
      aws: {
        ...AWS,
        services: { core: AWS_CORE, linear: { ecrRepository: "linear", ecsService: "linear", cpu: 256, memory: 512 } },
      },
    },
    ({ path }) => {
      assert.throws(() => loadConfigAt(path), /linear\.architecture is required/);
    },
  );
});

test("AWS workloads accept scoped commercial IAM assume-role targets", () => {
  const role = "arn:aws:iam::111122223333:role/model-gateway";
  withAws({ aws: { ...AWS, services: { core: { ...AWS_CORE, assumeRoleArns: [role, role] } } } }, ({ path }) => {
    assert.deepEqual(loadConfigAt(path).config.aws!.services.core!.assumeRoleArns, [role]);
  });
  withAws(
    {
      aws: {
        ...AWS,
        services: {
          core: { ...AWS_CORE, assumeRoleArns: ["arn:aws-us-gov:iam::111122223333:role/model-gateway"] },
        },
      },
    },
    ({ path }) => assert.throws(() => loadConfigAt(path), /commercial AWS IAM role ARNs/),
  );
  withAws(
    {
      aws: {
        ...AWS,
        cluster: "a".repeat(49),
        services: { "gateway-auth": { ...AWS_CORE, assumeRoleArns: [role] } },
      },
    },
    ({ path }) =>
      assert.throws(
        () => loadConfigAt(path),
        /requires an explicit taskRoleArn because the derived IAM role name exceeds 64 characters/,
      ),
  );
});

test("AWS config rejects unsafe sign-in settings", () => {
  const cases: Array<{ label: string; core: Record<string, string>; error: RegExp }> = [
    {
      label: "a placeholder Slack team gate",
      core: { OIDC_CLIENT_ID: "client", PORTAL_EXPECTED_TEAM_ID: " " },
      error: /PORTAL_EXPECTED_TEAM_ID/,
    },
    {
      label: "custom OIDC issuer without a JWKS URI",
      core: {
        OIDC_CLIENT_ID: "client",
        OIDC_ISSUER: "https://auth.example.com",
        OIDC_ALLOWED_EMAILS: "admin@example.com",
      },
      error: /OIDC_JWKS_URI/,
    },
    {
      label: "custom OIDC issuer with an insecure JWKS URI",
      core: {
        OIDC_CLIENT_ID: "client",
        OIDC_ISSUER: "https://auth.example.com",
        OIDC_JWKS_URI: "http://auth.example.com/jwks.json",
        OIDC_ALLOWED_EMAILS: "admin@example.com",
      },
      error: /non-placeholder HTTPS URL/,
    },
  ];
  for (const item of cases) {
    withAws({ env: { core: item.core } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), item.error, item.label),
    );
  }
  withAws(
    {
      env: {
        core: { OIDC_CLIENT_ID: "client", OIDC_ALLOWED_EMAIL_DOMAIN: "example.com", PORTAL_EXPECTED_TEAM_ID: "T123" },
      },
    },
    ({ path }) => {
      assert.equal(loadConfigAt(path).config.env.core?.PORTAL_EXPECTED_TEAM_ID, "T123");
    },
  );
  withAws({ env: { core: { OIDC_CLIENT_ID: "client", OIDC_ALLOWED_EMAILS: "admin@example.com" } } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.env.core?.OIDC_ALLOWED_EMAILS, "admin@example.com");
  });
  withAws({ env: { core: { OIDC_PRINCIPAL_CLAIM: "email" } } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.env.core?.OIDC_CLIENT_ID, undefined);
  });
});

test("AWS requires an HTTPS publicUrl and an apiUrl on the same protocol", () => {
  withAws({ publicUrl: "http://agent.acme.example" }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /AWS requires an HTTPS publicUrl/),
  );
  withAws({ apiUrl: "http://api.agent.acme.example" }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /apiUrl must use the same protocol as publicUrl/),
  );
});

test("AWS validates deploy branch and environment names", () => {
  withAws({ aws: { ...AWS, deployBranch: "release/prod-2", deployEnvironment: "production" } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.aws?.deployBranch, "release/prod-2");
    assert.equal(loadConfigAt(path).config.aws?.deployEnvironment, "production");
  });
  for (const deployBranch of ["refs/heads/main", "a..b", "bad branch", "release/", ".hidden", "x.lock"]) {
    withAws({ aws: { ...AWS, deployBranch } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /"aws\.deployBranch" must be a valid git branch name/, deployBranch),
    );
  }
  for (const deployEnvironment of ["bad:name", "bad environment", ".hidden", "x".repeat(256)]) {
    withAws({ aws: { ...AWS, deployEnvironment } }, ({ path }) =>
      assert.throws(
        () => loadConfigAt(path),
        /"aws\.deployEnvironment" must be a valid GitHub environment name/,
        JSON.stringify(deployEnvironment),
      ),
    );
  }
});

test("AWS validates release labels and Fargate sizes", () => {
  for (const scopeBackend of ["modal", "aws"]) {
    withAws(
      {
        env: {
          core: {
            DEPLOY_PROVIDER: "fly",
            SANDBOX_BACKEND: "sprites",
            AWS_DEPLOY_IMAGE: "",
            SANDBOX_SCOPE_BACKENDS: JSON.stringify({ personal: scopeBackend }),
          },
        },
      },
      ({ path }) => {
        assert.equal(loadConfigAt(path).config.env.core?.DEPLOY_PROVIDER, "fly");
      },
    );
  }
  withAws({ aws: { ...AWS, imageLabel: "release-1" } }, ({ path }) =>
    assert.equal(loadConfigAt(path).config.aws?.imageLabel, "release-1"),
  );
  for (const imageLabel of [undefined, "", ".release", "release!", "x".repeat(129)]) {
    withAws({ aws: { ...AWS, imageLabel } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.imageLabel/);
    });
  }
  for (const invalid of [
    { cpu: 1, memory: 1 },
    { cpu: 256, memory: 768 },
    { cpu: 4096, memory: 4096 },
  ]) {
    withAws({ aws: { ...AWS, services: { core: { ...AWS_CORE, ...invalid } } } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /not a supported Fargate task size/);
    });
  }
});

test("AWS rejects service coordinates shared between workloads", () => {
  const linear = { ...AWS_CORE, ecrRepository: "linear", ecsService: "acme-linear" };
  for (const field of ["ecrRepository", "ecsService"] as const) {
    withAws(
      {
        plugins: LINEAR_PLUGIN,
        aws: { ...AWS, services: { core: AWS_CORE, linear: { ...linear, [field]: AWS_CORE[field] } } },
      },
      ({ path }) => assert.throws(() => loadConfigAt(path), new RegExp(`duplicates aws\\.services\\.core\\.${field}`)),
    );
  }
  withAws(
    {
      plugins: LINEAR_PLUGIN,
      aws: {
        ...AWS,
        services: {
          core: { ...AWS_CORE, targetGroup: "shared-tg" },
          linear: { ...linear, targetGroup: "shared-tg" },
        },
      },
    },
    ({ path }) => assert.throws(() => loadConfigAt(path), /duplicates aws\.services\.core\.targetGroup/),
  );
});

test("AWS validates adopted load balancer, database, and bucket names", () => {
  withAws({ aws: { ...AWS, alb: "legacy-alb", rdsInstance: "legacy-db" } }, ({ path }) => {
    const parsed = loadConfigAt(path).config.aws!;
    assert.equal(parsed.alb, "legacy-alb");
    assert.equal(parsed.rdsInstance, "legacy-db");
  });
  for (const alb of ["", "internal-thing", "has_underscore", "x".repeat(33)]) {
    withAws({ aws: { ...AWS, alb } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.alb/);
    });
  }
  for (const rdsInstance of ["", "9starts-with-digit", "double--hyphen", "ends-", "Mixed-Case"]) {
    withAws({ aws: { ...AWS, rdsInstance } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.rdsInstance/);
    });
  }
  withAws({ aws: { ...AWS, dbInstanceClass: "db.t4g.micro" } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.aws!.dbInstanceClass, "db.t4g.micro");
  });
  for (const dbInstanceClass of ["", "t4g.micro", "db.T4g.micro", "db.t4g", "db..micro", "db.t4g.nano.micro"]) {
    withAws({ aws: { ...AWS, dbInstanceClass } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.dbInstanceClass/);
    });
  }
  for (const objectStoreBucket of ["legacy-bucket", "assets.acme.example", "192.168.5.bucket"]) {
    withAws({ aws: { ...AWS, objectStoreBucket } }, ({ path }) => {
      assert.equal(loadConfigAt(path).config.aws!.objectStoreBucket, objectStoreBucket);
    });
  }
  for (const objectStoreBucket of [
    "ab",
    ".leading-dot",
    "trailing-dot.",
    "double..dot",
    "Mixed.Case",
    "under_score",
    "x".repeat(64),
    "192.168.5.4",
  ]) {
    withAws({ aws: { ...AWS, objectStoreBucket } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.objectStoreBucket.*valid S3 bucket name/);
    });
  }
});

test("AWS validates database snapshot and retention settings", () => {
  withAws({ aws: { ...AWS, predeployDbSnapshot: false } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.aws!.predeployDbSnapshot, false);
  });
  for (const predeployDbSnapshot of ["false", 0, null]) {
    withAws({ aws: { ...AWS, predeployDbSnapshot } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.predeployDbSnapshot/);
    });
  }
  withAws({ aws: { ...AWS, dbRetentionMinDays: 35 } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.aws!.dbRetentionMinDays, 35);
  });
  for (const dbRetentionMinDays of ["7", 1.5, -1, 36, null]) {
    withAws({ aws: { ...AWS, dbRetentionMinDays } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.dbRetentionMinDays/);
    });
  }
});

test("AWS validates service desired counts and adopted target groups", () => {
  withAws(
    { aws: { ...AWS, services: { core: { ...AWS_CORE, desiredCount: 2, targetGroup: "legacy-core-tg" } } } },
    ({ path }) => {
      const core = loadConfigAt(path).config.aws!.services.core!;
      assert.equal(core.desiredCount, 2);
      assert.equal(core.targetGroup, "legacy-core-tg");
    },
  );
  for (const desiredCount of [0, -1, 1.5, "2"]) {
    withAws({ aws: { ...AWS, services: { core: { ...AWS_CORE, desiredCount } } } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.services\.core\.desiredCount/);
    });
  }
  for (const targetGroup of ["", "has_underscore", "-leading", "trailing-", "x".repeat(33)]) {
    withAws({ aws: { ...AWS, services: { core: { ...AWS_CORE, targetGroup } } } }, ({ path }) => {
      assert.throws(() => loadConfigAt(path), /aws\.services\.core\.targetGroup/);
    });
  }
});

test("AWS rejects coordinates that its Terraform-derived resources cannot accept", () => {
  for (const accountId of ["1", "12345678901x", "1234567890123"]) {
    withAws({ aws: { ...AWS, accountId } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /aws\.accountId.*12 digits/),
    );
  }
  for (const region of [
    "cn-north-1",
    "us-gov-west-1",
    "us-iso-east-1",
    "us-isob-east-1",
    "eu-isoe-west-1",
    "us-isof-south-1",
  ]) {
    withAws({ aws: { ...AWS, region } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /commercial AWS partition/),
    );
  }
  for (const cluster of ["Acme", "1acme", "acme--prod", "acme_", `a${"b".repeat(49)}`]) {
    withAws({ aws: { ...AWS, cluster } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /aws\.cluster.*derived IAM and RDS/),
    );
  }
  for (const secretsPrefix of ["acme?", "x".repeat(257)]) {
    withAws({ aws: { ...AWS, secretsPrefix } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /secretsPrefix.*AWS secret-name/),
    );
  }
  for (const cloudMapNamespace of ["-acme.internal", "acme..internal", `${"a".repeat(64)}.internal`, "a".repeat(254)]) {
    withAws({ aws: { ...AWS, networking: { cloudMapNamespace } } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /cloudMapNamespace.*valid DNS/),
    );
  }
  for (const deployRoleArn of [
    "not-an-arn",
    "arn:aws:iam::999999999999:role/deploy",
    "arn:aws-cn:iam::123456789012:role/deploy",
    "arn:aws:iam::123456789012:user/deploy",
  ]) {
    withAws({ aws: { ...AWS, deployRoleArn } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /deployRoleArn.*account 123456789012.*commercial AWS partition/),
    );
  }
  for (const role of ["taskRoleArn", "executionRoleArn"] as const) {
    for (const arn of [
      "not-an-arn",
      "arn:aws:iam::999999999999:role/custom",
      "arn:aws-cn:iam::123456789012:role/custom",
    ]) {
      withAws({ aws: { ...AWS, services: { core: { ...AWS_CORE, [role]: arn } } } }, ({ path }) => {
        assert.throws(() => loadConfigAt(path), new RegExp(`${role}.*account 123456789012.*commercial AWS partition`));
      });
    }
  }
  withAws(
    {
      plugins: [{ name: "linear", secrets: [{ name: `X${"Y".repeat(300)}` }] }],
      aws: { ...AWS, secretsPrefix: "p".repeat(220) },
    },
    ({ path }) => assert.throws(() => loadConfigAt(path), /plus computed secret.*512-character/),
  );
});

test("aws target makes the sandbox substrate explicit: backend required with a sandbox block, aws forbids fly sandbox settings", () => {
  withAws({ sandbox: { app: "acme-sandboxes" } }, ({ path }) => {
    assert.throws(() => loadConfigAt(path), /target "aws" requires an explicit "sandbox.backend"/);
  });
  withAws({ sandbox: { backend: "sprites", app: "acme-sandboxes" } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.sandbox?.backend, "sprites");
  });
  withAws({ sandbox: { backend: "sprites" } }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(config.sandbox?.backend, "sprites");
    assert.equal(config.sandbox?.app, undefined);
  });
  withAws({ sandbox: { backend: "aws" } }, ({ path }) => {
    assert.equal(loadConfigAt(path).config.sandbox?.backend, "aws");
  });
  withAws({ sandbox: { backend: "agent37" } }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(config.sandbox?.backend, "agent37");
    assert.equal(sandboxCoreEnv(config).env.SANDBOX_BACKEND, "agent37");
  });
  withAws({ sandbox: { backend: "aws", app: "acme-sandboxes" } }, ({ path }) => {
    assert.throws(
      () => loadConfigAt(path),
      /"sandbox.backend": "aws" runs Lambda MicroVM sandboxes, which ignore "sandbox.app"/,
    );
  });
  withAws({}, ({ path }) => {
    assert.equal(loadConfigAt(path).config.sandbox, undefined);
  });
});

test("aws.services logGroup and stopTimeout adopt live task-def values and validate their shapes", () => {
  const services = (core: Record<string, unknown>): Record<string, unknown> => ({ core: { ...AWS_CORE, ...core } });
  withAws({ aws: { ...AWS, services: services({ logGroup: "/ecs/legacy-core", stopTimeout: 120 }) } }, ({ path }) => {
    const core = loadConfigAt(path).config.aws!.services.core!;
    assert.equal(core.logGroup, "/ecs/legacy-core");
    assert.equal(core.stopTimeout, 120);
  });
  withAws({ aws: { ...AWS, services: services({ logGroup: "bad name" }) } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /logGroup" must be a valid CloudWatch log group name/),
  );
  withAws({ aws: { ...AWS, services: services({ logGroup: "" }) } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /must be a non-empty string/),
  );
  for (const stopTimeout of [1, 121, 30.5, "30"]) {
    withAws({ aws: { ...AWS, services: services({ stopTimeout }) } }, ({ path }) =>
      assert.throws(() => loadConfigAt(path), /stopTimeout" must be an integer between 2 and 120/),
    );
  }
});

test("blank model provider overrides preserve the declared provider in runtime and secrets", () => {
  withAws({ modelProvider: "openrouter", env: { core: { MODEL_PROVIDER: "  " } } }, ({ path }) => {
    const { config } = loadConfigAt(path);
    assert.equal(config.env.core?.MODEL_PROVIDER, undefined);
    assert.equal(serviceEnvironment(config, "core").MODEL_PROVIDER, "openrouter");
    assert.equal(computedSecrets(config).find((secret) => secret.name === "OPENROUTER_API_KEY")?.required, true);
  });
});

test("AWS ownership control is opt-in and reserves deployment identity allocation", () => {
  withAws({}, ({ path }) => assert.equal(loadConfigAt(path).config.aws!.backgroundWorkControl, undefined));
  withAws({ aws: { ...AWS, backgroundWorkControl: true } }, ({ path }) =>
    assert.equal(loadConfigAt(path).config.aws!.backgroundWorkControl, true),
  );
  withAws({ aws: { ...AWS, backgroundWorkControl: "true" } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /backgroundWorkControl/),
  );
  withAws({ env: { core: { BACKGROUND_DEPLOYMENT_ID: "reused" } } }, ({ path }) =>
    assert.throws(() => loadConfigAt(path), /allocated/),
  );
});

test("AWS built-in architecture defaults match published images and retain explicit choices", () => {
  const workloads = ["core", "egress-proxy", "linear"];
  const config = {
    plugins: [{ name: "linear" }],
    imageOverrides: {},
    aws: { services: Object.fromEntries(workloads.map((name) => [name, {}])) },
  } as unknown as QmConfig;
  for (const workload of workloads) {
    assert.equal(awsWorkloadArchitecture(config, workload), workload === "linear" ? "arm64" : "amd64");
    for (const architecture of ["arm64", "amd64"] as const) {
      config.aws!.services[workload]!.architecture = architecture;
      assert.equal(awsWorkloadArchitecture(config, workload), architecture);
    }
  }
});
