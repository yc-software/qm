import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

const CORE_DEPLOYMENT_DIRS = ["sandbox-plugins"] as const;

export function deploymentBuildContextArgs(configDir: string, workload: string): string[] {
  if (workload !== "core") return [];
  const args: string[] = [];
  for (const name of CORE_DEPLOYMENT_DIRS) {
    const dir = resolve(configDir, name);
    if (existsSync(dir) && statSync(dir).isDirectory()) args.push("--build-context", `${name}=${dir}`);
  }
  return args;
}
