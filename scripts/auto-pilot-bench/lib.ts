import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DATA = fileURLToPath(new URL(".", import.meta.url));
const IDENTITY = {
  GIT_AUTHOR_NAME: "Bench",
  GIT_AUTHOR_EMAIL: "bench@example.com",
  GIT_COMMITTER_NAME: "Bench",
  GIT_COMMITTER_EMAIL: "bench@example.com",
};

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
}

export function buildFixture(dir: string): void {
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "core.hooksPath", ".githooks");
  git(dir, "apply", "--index", join(DATA, "fixture.patch"));
  git(dir, "commit", "--quiet", "--message", "Tenant dashboard");
}
