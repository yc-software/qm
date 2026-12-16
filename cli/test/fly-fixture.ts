import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type { QmConfig } from "../src/config.ts";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const S3_ENV = { SNAPSHOT_STORE: "s3", TRANSFER_STORE: "s3", S3_BUCKET: "acme-data", S3_REGION: "auto" };

export function flyConfig(overrides: Partial<QmConfig> = {}): QmConfig {
  return {
    contract: 1,
    orgId: "acme",
    publicUrl: "https://acme.example.com",
    target: "fly",
    region: "sjc",
    flyOrg: "personal",
    services: ["core"],
    plugins: [],
    skills: [],
    env: { core: {} },
    imageOverrides: {},
    ...overrides,
  };
}

const SECRETS: Record<string, string> = {
  PUBLIC_API_URL: "https://acme.example.com",
  CAPABILITY_SECRET: "capability-secret-that-is-long-enough",
  CONNECTOR_SECRET_KEY: "connector".repeat(4),
  CORE_SIGNING_SECRET: "core-signing".repeat(3),
  PORTAL_IDENTITY_SECRET: "portal-identity-secret-that-is-long-enough",
  OIDC_CLIENT_ID: "client",
  OIDC_CLIENT_SECRET: "oidc",
  PORTAL_EXPECTED_TEAM_ID: "T1",
  PORTAL_SESSION_SECRET: "portal-session".repeat(3),
  SKILL_SIGNING_SECRET: "skill-signing".repeat(3),
};

export function setEnv(t: TestContext, name: string, value: string | undefined): void {
  const prior = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  });
}

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qm-cli-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function writeDotEnv(dir: string, overrides: Record<string, string> = {}): void {
  const entries = Object.entries({ ...SECRETS, ...overrides });
  writeFileSync(join(dir, ".env"), entries.map(([name, value]) => `${name}=${value}`).join("\n"));
}

export function fakeFly(dir: string, script: string): { log: string; restore: () => void } {
  const bin = join(dir, "fly-fake");
  const log = join(dir, "fly.log");
  writeFileSync(log, "");
  writeFileSync(
    bin,
    `#!/usr/bin/env node\nconst fs = require("node:fs");\nconst a = process.argv.slice(2).join(" ");\nfs.appendFileSync(${JSON.stringify(log)}, a + "\\n");\n${script}\n`,
  );
  chmodSync(bin, 0o755);
  const prior = process.env.FLY_BIN;
  process.env.FLY_BIN = bin;
  return {
    log,
    restore: () => {
      if (prior === undefined) delete process.env.FLY_BIN;
      else process.env.FLY_BIN = prior;
    },
  };
}
