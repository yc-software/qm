import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runChecks, runCheckCommand } from "../src/commands/check.ts";
import type { QmConfig } from "../src/config.ts";
import { sandboxProviderBuildContext, sandboxProvidersLeftOut } from "../src/sandbox-providers.ts";
import { computedSecrets, renderEnvExample } from "../src/secrets.ts";
import { AWS, AWS_CORE } from "./config-fixture.ts";

const CONFIG: QmConfig = {
  contract: 1,
  orgId: "acme",
  publicUrl: "http://localhost:8080",
  target: "docker",
  services: ["core"],
  plugins: [],
  skills: [],
  env: {},
  imageOverrides: {},
  sandbox: { app: "acme-sandboxes" },
};

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function deployment(setup: (dir: string) => void, config: Partial<QmConfig> = {}): { dir: string; config: QmConfig } {
  const dir = mkdtempSync(join(tmpdir(), "qm-check-"));
  dirs.push(dir);
  setup(dir);
  return { dir, config: { ...CONFIG, ...config } };
}

function writeTool(dir: string, id: string, descriptor: object, withExe = true): void {
  const td = join(dir, "sandbox", "tools", id);
  mkdirSync(td, { recursive: true });
  writeFileSync(join(td, "tool.json"), JSON.stringify(descriptor));
  if (withExe) {
    writeFileSync(join(td, id), "#!/usr/bin/env bash\necho hi\n");
    chmodSync(join(td, id), 0o755);
  }
}

function writeSkill(dir: string, id: string, frontmatter: string): void {
  mkdirSync(join(dir, "sandbox", "skills", id), { recursive: true });
  writeFileSync(join(dir, "sandbox", "skills", id, "SKILL.md"), `---\n${frontmatter}\n---\nbody\n`);
}

function check(d: { dir: string; config: QmConfig }): ReturnType<typeof runChecks> {
  return runChecks(d.config, d.dir, join(d.dir, "sandbox"), { report: false });
}

test("a valid sandbox layer passes and returns the parsed tools + skills", () => {
  const d = deployment((dir) => {
    writeTool(dir, "example-tool", {
      id: "example-tool",
      advertise: "example-tool",
      install: { binary: "example-tool" },
    });
    writeSkill(dir, "greet", "name: greet\ndescription: Greet a teammate.");
  });
  const { layer, plugins } = check(d);
  assert.equal(layer.tools.length, 1);
  assert.equal(layer.skills.length, 1);
  assert.deepEqual(plugins, []);
});

test("every Fly deployment requires durable S3-compatible stores", () => {
  const base = {
    target: "fly" as const,
    region: "sjc",
    flyOrg: "personal",
    services: ["core", "portal"] as QmConfig["services"],
  };
  const ephemeral = deployment(() => {}, base);
  const durable = deployment(() => {}, {
    ...base,
    env: { core: { SNAPSHOT_STORE: "s3", TRANSFER_STORE: "s3", S3_BUCKET: "acme-data", S3_REGION: "auto" } },
  });
  assert.throws(() => check(ephemeral), /Fly deployment requires env\.core\.SNAPSHOT_STORE/);
  assert.doesNotThrow(() => check(durable));
});

test("a malformed tool.json fails the check", () => {
  const d = deployment((dir) => {
    mkdirSync(join(dir, "sandbox", "tools", "bad"), { recursive: true });
    writeFileSync(join(dir, "sandbox", "tools", "bad", "tool.json"), "{ not json }");
  });
  assert.throws(() => check(d), /check failed/);
  assert.throws(() => check(d), /not valid JSON/);
});

test("a SKILL.md missing required frontmatter fails the check", () => {
  const d = deployment((dir) => writeSkill(dir, "broken", "description: no name here"));
  assert.throws(() => check(d), /missing "name"/);
});

test("a tool with no executable and no Dockerfile fails (can't get its binary on PATH)", () => {
  const d = deployment((dir) =>
    writeTool(dir, "needs-bin", { id: "needs-bin", install: { binary: "needs-bin" } }, false),
  );
  assert.throws(() => check(d), /can't get its binary on PATH/);
});

test("a tool with no executable BUT a sandbox/Dockerfile passes (Dockerfile installs it)", () => {
  const d = deployment((dir) => {
    writeTool(dir, "apt-tool", { id: "apt-tool", install: { binary: "apt-tool" } }, false);
    writeFileSync(join(dir, "sandbox", "Dockerfile"), "FROM base\nRUN apt-get install -y apt-tool\n");
  });
  const { layer } = check(d);
  assert.equal(layer.tools.length, 1);
  assert.ok(layer.hasDockerfile);
});

test("duplicate tool ids are flagged", () => {
  const d = deployment((dir) => {
    writeTool(dir, "folderA", { id: "same", install: { binary: "same" } });
    writeTool(dir, "folderB", { id: "same", install: { binary: "same" } });
  });
  assert.throws(() => check(d), /duplicate tool id "same"/);
});

test("duplicate parsed skill names fail sandbox.descriptors with both paths until distinct", () => {
  const d = deployment((dir) => {
    writeSkill(dir, "a", "name: same\ndescription: first");
    writeSkill(dir, "._a", "name: same\ndescription: junk");
    writeSkill(dir, "b", 'name: " same "\ndescription: second');
  });
  const msg = /duplicate skill name "same" in skills\/a\/SKILL\.md, skills\/b\/SKILL\.md.*SKILL\.md.*qm check/;
  assert.throws(() => check(d), { clause: "sandbox.descriptors", message: msg });
  writeSkill(d.dir, "b", "name: Same\ndescription: second");
  assert.equal(check(d).layer.skills.length, 2);
});

test("a plugin that is both a source folder and an image is flagged", () => {
  const d = deployment((dir) => mkdirSync(join(dir, "plugins", "dup"), { recursive: true }), {
    plugins: [{ name: "dup", image: "ghcr.io/x:1" }],
  });
  writeFileSync(join(d.dir, "plugins", "dup", "Dockerfile"), "FROM scratch\n");
  assert.throws(() => check(d), /both a source folder .* and an image/);
});

test("a config plugin naming neither an image nor a source folder is flagged", () => {
  const d = deployment(() => {}, { plugins: [{ name: "ghost" }] });
  assert.throws(() => check(d), /names neither an image nor/);
});

test("sandbox-providers/ holds one <id>/index.ts per provider and reaches core only in an image built with it", () => {
  const d = deployment((dir) => {
    for (const id of ["pool", "e2b", "Bad_Id", "empty", "installed"]) {
      mkdirSync(join(dir, "sandbox-providers", id), { recursive: true });
      if (id !== "empty") writeFileSync(join(dir, "sandbox-providers", id, "index.ts"), "export default {};\n");
    }
    writeFileSync(join(dir, "sandbox-providers", "installed", "package.json"), "{}");
    writeFileSync(join(dir, "sandbox-providers", "notes.md"), "");
    writeFileSync(join(dir, "sandbox-providers", "pool", ".env"), "");
    symlinkSync("/etc/hostname", join(dir, "sandbox-providers", "pool", "linked.ts"));
  });
  const providers = join(d.dir, "sandbox-providers");
  assert.throws(
    () => check(d),
    (error: Error) =>
      [
        "sandbox-providers/Bad_Id/: a provider id is lowercase letters, digits or hyphens",
        "sandbox-providers/e2b/: e2b is already a built-in sandbox backend",
        "sandbox-providers/empty/ has no index.ts",
        "sandbox-providers/installed/package.json: a provider imports Node built-ins and qm/sandbox-provider only",
        "sandbox-providers/pool/.env is hidden; everything in sandbox-providers/ ships in the core image",
        "sandbox-providers/pool/linked.ts is a symlink; the core image would not carry what it points at",
        "sandbox-providers/notes.md is not a provider directory",
      ].every((problem) => error.message.includes(problem)),
  );
  for (const bad of ["e2b", "Bad_Id", "empty", "installed", "notes.md", "pool/.env", "pool/linked.ts"])
    rmSync(join(providers, bad), { recursive: true });
  const { sandboxProviders } = check(d);
  assert.deepEqual(sandboxProviders, ["pool"]);
  assert.deepEqual(sandboxProviderBuildContext(d.dir, "core"), ["--build-context", `sandbox-providers=${providers}`]);
  assert.deepEqual(sandboxProviderBuildContext(d.dir, "slack"), []);
  assert.match(
    sandboxProvidersLeftOut(sandboxProviders, "docker", {}) ?? "",
    /build core from source with --build-from/,
  );
  assert.match(
    sandboxProvidersLeftOut(sandboxProviders, "fly", { buildFrom: true }) ?? "",
    /target fly cannot build it into core/,
  );
  for (const carried of [{ buildFrom: true }, { candidate: "candidate.json" }, { only: ["slack"] }])
    assert.equal(sandboxProvidersLeftOut(sandboxProviders, "aws", carried), null);
  assert.equal(sandboxProvidersLeftOut([], "fly", {}), null);
});

test("a bare deployment (no sandbox/, no plugins) passes", () => {
  const d = deployment(() => {});
  const { layer, plugins } = check(d);
  assert.equal(layer.exists, false);
  assert.deepEqual(plugins, []);
});

test("docker with sandbox.backend local passes without a Fly sandbox app", () => {
  const d = deployment(() => {}, { sandbox: { backend: "local", image: "qm-sandbox-local:latest" } });
  assert.doesNotThrow(() => check(d));
});

test("AWS requires exact ECS/ECR coordinates for discovered plugins", () => {
  const plugin = { name: "linear", image: "ghcr.io/acme/linear:1" };
  const linear = {
    ecrRepository: "linear",
    ecsService: "acme-linear",
    cpu: 256,
    memory: 512,
    architecture: "amd64" as const,
  };
  const aws = { ...AWS, services: { core: AWS_CORE, linear } };
  const d = deployment(() => {}, { target: "aws", plugins: [plugin], aws });
  assert.doesNotThrow(() => check(d));
  delete d.config.aws!.services.linear!.architecture;
  assert.throws(() => check(d), /aws\.services\.linear\.architecture is required/);
  d.config.aws!.services.linear!.architecture = "amd64";
  delete d.config.aws!.services.linear;
  assert.throws(() => check(d), /aws\.services\.linear/);
});

test("AWS accepts retained bundled coordinates only when their host is enabled", () => {
  const d = deployment(() => {}, {
    target: "aws",
    services: ["core", "auth"],
    aws: {
      ...AWS,
      services: Object.fromEntries(
        ["core", "auth"].map((name) => [
          name,
          { ecrRepository: name, ecsService: `acme-${name}`, cpu: 512, memory: 1024 },
        ]),
      ),
    },
  });
  assert.doesNotThrow(() => check(d));
  d.config.services = ["core"];
  assert.doesNotThrow(() => check(d));
  d.config.aws!.services.unused = { ecrRepository: "unused", ecsService: "unused", cpu: 512, memory: 1024 };
  assert.throws(() => check(d), /aws\.services\.unused/);
});

test("optional plugin secrets remain in the computed contract without becoming required", () => {
  const optional: QmConfig = {
    ...CONFIG,
    plugins: [{ name: "linear", image: "ghcr.io/acme/linear:1", secrets: [{ name: "LINEAR_TOKEN", required: false }] }],
  };
  const secret = computedSecrets(optional).find((item) => item.name === "LINEAR_TOKEN");
  assert.equal(secret?.required, false);
  assert.ok(renderEnvExample(optional).includes("# LINEAR_TOKEN=  # optional"));
});

test("check rejects what the core's deployment-layer API would reject: binary skill assets", () => {
  const d = deployment((dir) => {
    writeSkill(dir, "greet", "name: greet\ndescription: g.");
    writeFileSync(
      join(dir, "sandbox", "skills", "greet", "logo.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    );
  });
  assert.throws(() => check(d), /text skill assets/);
});

test("OS junk files and directories in skills and tools pass check without being counted", () => {
  const d = deployment((dir) => {
    writeTool(dir, "welcome", { id: "welcome", advertise: "welcome", install: { binary: "welcome" } });
    mkdirSync(join(dir, "sandbox", "tools", "._welcome"), { recursive: true });
    writeSkill(dir, "greet", "name: greet\ndescription: g.");
    writeSkill(dir, "._greet", "name: greet\ndescription: junk.");
    writeFileSync(
      join(dir, "sandbox", "skills", "greet", ".DS_Store"),
      Buffer.from([0x00, 0x01, 0x42, 0x75, 0x64, 0x31]),
    );
    writeFileSync(join(dir, "sandbox", "skills", "greet", "._notes.md"), Buffer.from([0x00, 0x05, 0x16, 0x07]));
  });
  const { layer } = check(d);
  assert.deepEqual(layer.errors, []);
  assert.deepEqual([layer.tools.map((t) => t.dir), layer.skills.map((s) => s.dir)], [["welcome"], ["greet"]]);
});

test("secret-looking literals in plugin and sandbox env fail config.no-secret-values", () => {
  const viaPlugin = deployment(() => {}, {
    plugins: [{ name: "linear", image: "ghcr.io/x:1", env: { LINEAR_API_KEY: "lin_x" } }],
  });
  const viaSandbox = deployment(() => {}, {
    sandbox: { app: "acme-sandboxes", env: { GH_TOKEN: "ghp_x" } },
  });
  const viaKey = deployment(() => {}, { env: { core: { AWS_SECRET_ACCESS_KEY: "aws_x" } } });
  const viaCred = deployment(() => {}, {
    sandbox: {
      app: "acme-sandboxes",
      env: { PGPASSWORD: "pg_x", GOOGLE_CREDENTIALS: "{}" },
    },
  });
  const benign = deployment(() => {}, {
    sandbox: {
      app: "acme-sandboxes",
      env: { JWT_PUBLIC_KEY: "MFkw...", GOOGLE_APPLICATION_CREDENTIALS: "/run/secrets/gcp.json" },
    },
  });
  assert.throws(() => check(viaPlugin), /plugins\.linear\.LINEAR_API_KEY belongs in the target secret store/);
  assert.throws(() => check(viaSandbox), /sandbox\.GH_TOKEN belongs in the target secret store/);
  assert.throws(() => check(viaKey), /core\.AWS_SECRET_ACCESS_KEY belongs in the target secret store/);
  assert.throws(() => check(viaCred), /sandbox\.PGPASSWORD belongs in the target secret store/);
  assert.throws(() => check(viaCred), /sandbox\.GOOGLE_CREDENTIALS belongs in the target secret store/);
  check(benign);
});

test("secret-looking AWS build arguments fail config.no-secret-values", () => {
  const d = deployment(() => {}, {
    target: "aws",
    aws: { ...AWS, services: { core: { ...AWS_CORE, buildArgs: { NPM_TOKEN: "secret" } } } },
  });
  assert.throws(() => check(d), /aws\.services\.core\.buildArgs\.NPM_TOKEN belongs in the target secret store/);
});

test("check rejects symlinked skill assets before any deploy rolls", () => {
  const d = deployment((dir) => {
    writeSkill(dir, "greet", "name: greet\ndescription: g.");
    symlinkSync(
      join(dir, "sandbox", "skills", "greet", "SKILL.md"),
      join(dir, "sandbox", "skills", "greet", "link.md"),
    );
  });
  assert.throws(() => check(d), /regular file/);
});

test("check rejects files directly under skills/ (the core 400s skills/<id>/<file> violations)", () => {
  const d = deployment((dir) => {
    writeSkill(dir, "greet", "name: greet\ndescription: g.");
    writeFileSync(join(dir, "sandbox", "skills", "README.md"), "stray\n");
  });
  assert.throws(() => check(d), /skills\/<id>\/<file>/);
});

test("check enforces the core API's 1 MB layer limit", () => {
  const d = deployment((dir) => {
    writeSkill(dir, "big", `name: big\ndescription: b.\n---\n${"x".repeat(1_100_000)}`);
  });
  assert.throws(() => check(d), /1 MB/);
});

test("egress accepts CIDR ranges, warns on /0, and still rejects URLs and paths", () => {
  const d = deployment((dir) => {
    writeTool(dir, "net-tool", {
      id: "net-tool",
      egress: ["api.example.com", "10.0.0.0/8", "2001:db8::/32", "0.0.0.0/0"],
    });
  });
  const { layer } = check(d);
  assert.ok(
    layer.warnings.some((warning) => warning.includes("0.0.0.0/0")),
    "broad /0 egress still warns",
  );
  const bad = deployment((dir) => {
    writeTool(dir, "url-tool", { id: "url-tool", egress: ["https://api.example.com", "example.com/path"] });
  });
  assert.throws(() => check(bad), /must name a host or a CIDR range/);
});

test("a secretEnv alias colliding with another secret's delivery on the same workload fails config.secretEnv", () => {
  const collide = deployment(() => {}, {
    secretEnv: { core: { CORE_SIGNING_SECRET: "SOME_OTHER_NAME" } },
  });
  const folded = deployment(() => {}, {
    services: ["core", "slack"],
    secretEnv: { core: { SHARED_NAME: "STORE_A" }, slack: { SHARED_NAME: "STORE_B" } },
  });
  const benign = deployment(() => {}, {
    services: ["core", "slack"],
    secretEnv: { core: { EXTRA_API_KEY: "EXTRA_API_KEY" }, slack: { APPS_ALIAS: "EXTRA_API_KEY" } },
  });
  assert.throws(
    () => check(collide),
    /core would receive env CORE_SIGNING_SECRET from both CORE_SIGNING_SECRET and SOME_OTHER_NAME/,
  );
  assert.throws(() => check(folded), /core would receive env SHARED_NAME from both STORE_A and STORE_B/);
  check(benign);
});

test("plaintext config env colliding with a secretEnv name (plain or alias) fails config.no-secret-values", () => {
  const plain = deployment(() => {}, {
    env: { core: { EXTRA_CDP_URL: "wss://plaintext.example" } },
    secretEnv: { core: { EXTRA_CDP_URL: "EXTRA_CDP_URL" } },
  });
  const aliased = deployment(() => {}, {
    env: { core: { APPS_SESSION_ALIAS: "plaintext" } },
    secretEnv: { core: { APPS_SESSION_ALIAS: "PORTAL_SESSION_SECRET" } },
  });
  assert.throws(() => check(plain), /core\.EXTRA_CDP_URL belongs in the target secret store/);
  assert.throws(() => check(aliased), /core\.APPS_SESSION_ALIAS belongs in the target secret store/);
});

test("a delivered secret name shadowing renderer-derived env fails config.secretEnv (aws target)", () => {
  const base = { target: "aws" as const, aws: AWS, env: { core: { AWS_DEPLOY_IMAGE: "acme-sandbox" } } };
  const shadowed = deployment(() => {}, { ...base, secretEnv: { core: { S3_BUCKET: "SOME_SECRET_BUCKET_URL" } } });
  const overridden = deployment(() => {}, {
    ...base,
    env: { core: { AWS_DEPLOY_IMAGE: "acme-sandbox", S3_BUCKET: "adopted-bucket" } },
    secretEnv: { core: { S3_BUCKET: "SOME_SECRET_BUCKET_URL" } },
  });
  const benign = deployment(() => {}, { ...base, secretEnv: { core: { EXTRA_API_KEY: "EXTRA_API_KEY" } } });
  const dockerTarget = deployment(() => {}, { secretEnv: { core: { ORG_ID: "SOME_STORE_NAME" } } });
  assert.throws(
    () => check(shadowed),
    /core env S3_BUCKET is derived by the deployment target and cannot also be delivered as a secret/,
  );
  assert.throws(
    () => check(overridden),
    /core\.S3_BUCKET belongs in the target secret store|core env S3_BUCKET/,
    "a config-env override colliding with a delivered secret is still an error",
  );
  check(benign);
  check(dockerTarget);
});

test("quiet checks reject invalid supplied sandbox credentials just like human checks", async (t) => {
  const { dir, config } = deployment(() => {});
  writeFileSync(join(dir, ".env"), "FLY_SANDBOX_API_TOKEN=fm2_invalid\n");
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 403 }));
  for (const report of [false, true]) {
    await assert.rejects(
      runCheckCommand(config, dir, join(dir, "sandbox"), undefined, report),
      /cannot access the Fly app/,
    );
  }
});

test("check says a sandbox/Dockerfile is not used by AWS MicroVM sandboxes (#376)", (t) => {
  const run = (config: Partial<QmConfig>): string => {
    const d = deployment((dir) => {
      mkdirSync(join(dir, "sandbox"), { recursive: true });
      writeFileSync(join(dir, "sandbox", "Dockerfile"), "FROM scratch\n");
    }, config);
    t.after(() => rmSync(d.dir, { recursive: true, force: true }));
    const out: string[] = [];
    const log = console.log;
    const warnFn = console.warn;
    const errFn = console.error;
    console.log = console.warn = console.error = (...a: unknown[]): void => void out.push(a.join(" "));
    try {
      runChecks(d.config, d.dir, join(d.dir, "sandbox"));
    } finally {
      console.log = log;
      console.warn = warnFn;
      console.error = errFn;
    }
    return out.join("\n");
  };
  assert.match(run({ target: "aws", sandbox: undefined }), /Dockerfile is ignored on AWS MicroVM sandboxes/);
  assert.doesNotMatch(run({}), /ignored on AWS MicroVM/);
});
