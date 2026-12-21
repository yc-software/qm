import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILENAME } from "../src/config.ts";

const BASE = { contract: 1, orgId: "acme", publicUrl: "http://localhost:8080", target: "docker", services: ["core"] };

export const AWS_CORE = { ecrRepository: "core", ecsService: "acme-core", cpu: 512, memory: 1024 };

export const AWS = {
  accountId: "123456789012",
  region: "us-west-2",
  cluster: "acme",
  deployRoleArn: "arn:aws:iam::123456789012:role/deploy",
  secretsPrefix: "acme/",
  imageLabel: "release",
  networking: { cloudMapNamespace: "acme.internal" },
  services: { core: AWS_CORE },
};

function writeConfig(extra: Record<string, unknown>): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "qm-cfg-"));
  const path = join(dir, CONFIG_FILENAME);
  const env =
    extra.target === "aws"
      ? {
          ...(extra.env as Record<string, unknown> | undefined),
          core: {
            AWS_DEPLOY_IMAGE: "acme-sandbox",
            ...(extra.env as { core?: Record<string, unknown> } | undefined)?.core,
          },
        }
      : extra.env;
  const publicUrl = extra.target === "aws" ? { publicUrl: "https://agent.acme.example" } : {};
  writeFileSync(path, JSON.stringify({ ...BASE, ...publicUrl, ...extra, ...(env === undefined ? {} : { env }) }));
  return { dir, path };
}

export function withConfig(extra: Record<string, unknown>, fn: (r: { dir: string; path: string }) => void): void {
  const r = writeConfig(extra);
  try {
    fn(r);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
}

export function withAws(extra: Record<string, unknown>, fn: (r: { dir: string; path: string }) => void): void {
  withConfig({ target: "aws", aws: AWS, ...extra }, fn);
}
