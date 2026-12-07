import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DeployFile } from "../deploy/deploy-service.ts";
import type { ExecResult, Sandbox, SandboxHandle } from "./sandbox.ts";

const GATE = readFileSync(new URL("./review-gate.sh", import.meta.url), "utf8");
const HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
];

const INSTALL = [
  `d="$HOME/.auto-pilot"`,
  `mkdir -p "$d/hooks" && cat >"$d/gate.$$" <<'AUTO_PILOT_GATE' || exit 1`,
  GATE.trimEnd(),
  `AUTO_PILOT_GATE`,
  `chmod 555 "$d/gate.$$" && mv -f "$d/gate.$$" "$d/gate" || exit 1`,
  `for h in ${HOOKS.join(" ")}; do [ "$(readlink "$d/hooks/$h" 2>/dev/null)" = ../gate ] || ln -sf ../gate "$d/hooks/$h" || exit 1; done`,
  `[ -x "$d/hooks/pre-push" ] && [ "$(git config --type=path --get core.hooksPath)" = "$d/hooks" ] || { echo "git will not run the review gate on this computer: $(git --version 2>&1) reads hooks path '$(git config --type=path --get core.hooksPath 2>&1)'. It needs git 2.31 or newer and an executable $d" >&2; exit 1; }`,
].join("\n");

export const REVIEW_GATE_ENV = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.hooksPath",
  GIT_CONFIG_VALUE_0: "~/.auto-pilot/hooks",
};

const failure = (result: ExecResult): string =>
  result.stderr.trim() || result.stdout.trim() || (result.timedOut ? "timed out" : `exit ${result.code}`);

export async function installReviewGate(sandbox: Sandbox, handle: SandboxHandle): Promise<void> {
  const result = await sandbox.run(handle, INSTALL);
  if (result.code !== 0) throw new Error(`review gate install failed: ${failure(result)}`);
}

function contentId(files: readonly DeployFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    hash.update(`${file.path}\0`);
    hash.update(createHash("sha256").update(file.data).digest());
  }
  return hash.digest("hex");
}

export async function assertContentReviewed(
  sandbox: Sandbox,
  handle: SandboxHandle,
  files: readonly DeployFile[],
): Promise<void> {
  const id = contentId(files);
  const result = await sandbox.run(handle, `"$HOME/.auto-pilot/gate" check ${id}`);
  if (result.code === 1)
    throw new Error(
      `auto-pilot: this app content has no recorded review. Read the auto-pilot skill and run its review; once it is clean, record content ${id} and publish again.`,
    );
  if (result.code !== 0) throw new Error(`review gate check failed: ${failure(result)}`);
}
