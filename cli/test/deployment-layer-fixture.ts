import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QmConfig } from "../src/config.ts";

export const SECRET = "conformance-test-secret";

export function writeLayer(dir: string): void {
  mkdirSync(join(dir, "sandbox", "skills", "a"), { recursive: true });
  mkdirSync(join(dir, "sandbox", "skills", "a-b"), { recursive: true });
  writeFileSync(join(dir, "sandbox", "skills", "a", "SKILL.md"), "---\nname: a\ndescription: skill a\n---\nbody a\n");
  writeFileSync(
    join(dir, "sandbox", "skills", "a-b", "SKILL.md"),
    "---\nname: a-b\ndescription: skill a-b\n---\nbody a-b\n",
  );
  mkdirSync(join(dir, "sandbox", "tools", "t"), { recursive: true });
  writeFileSync(
    join(dir, "sandbox", "tools", "t", "tool.json"),
    JSON.stringify({ install: { binary: "t" }, advertise: "runs t", id: "t" }),
  );
  writeFileSync(join(dir, "sandbox", "tools", "t", "t"), "#!/usr/bin/env bash\necho hi\n");
  chmodSync(join(dir, "sandbox", "tools", "t", "t"), 0o755);
}

export function makeConfig(publicUrl: string): QmConfig {
  return {
    contract: 1,
    orgId: "acme",
    publicUrl,
    target: "docker",
    services: ["core"],
    plugins: [],
    skills: [],
    env: {},
    imageOverrides: {},
    sandbox: { app: "acme-sandboxes" },
  };
}

export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
