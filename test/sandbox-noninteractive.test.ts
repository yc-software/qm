import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSpritesSandbox } from "../src/sandbox/sprites-sandbox.ts";
import { scopeId } from "../src/types.ts";
import { nonInteractiveShellPrefix, NONINTERACTIVE_ENV } from "../src/sandbox/sandbox-env.ts";
import { installFakeSprites, type FakeSprites } from "./support/fake-sprites.ts";
import { testAdvisoryLock, testMap } from "./support/test-database.ts";

let ff: FakeSprites;
before(() => {
  ff = installFakeSprites();
});
after(() => ff.cleanup());

function spritesHandle(env?: Record<string, string>) {
  const sandbox = createSpritesSandbox({
    initializationStore: testMap(),
    advisoryLock: testAdvisoryLock(),
    token: "test-token",
    baseUrl: ff.baseUrl,
  });
  const scope = scopeId("personal", "U1");
  return { sandbox, scope, ...(env ? { env } : {}) };
}

test("the shell prefix detaches stdin and exports every non-interactive default", () => {
  const prefix = nonInteractiveShellPrefix();
  assert.match(prefix, /exec <\/dev\/null;/);
  assert.match(prefix, /export PAGER="\$\{PAGER:-cat\}"/);
  assert.match(prefix, /export GIT_TERMINAL_PROMPT="\$\{GIT_TERMINAL_PROMPT:-0\}"/);
  assert.match(prefix, /export AWS_PAGER="\$\{AWS_PAGER-\}"/);
  for (const [name] of NONINTERACTIVE_ENV) assert.ok(prefix.includes(`export ${name}=`));
});

test("a command reading stdin gets EOF instead of burning the timeout", async () => {
  const { sandbox, scope } = spritesHandle();
  const handle = await sandbox.provision(scope);
  const r = await sandbox.run(handle, "cat", { timeoutMs: 3000 });
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
});

test("pager/frontend/terminal-prompt defaults are present in the command environment", async () => {
  const { sandbox, scope } = spritesHandle();
  const handle = await sandbox.provision(scope);
  const r = await sandbox.run(
    handle,
    'printf "%s|%s|%s|%s|[%s]" "$PAGER" "$GIT_PAGER" "$GIT_TERMINAL_PROMPT" "$DEBIAN_FRONTEND" "$AWS_PAGER"',
  );
  assert.equal(r.stdout, "cat|cat|0|noninteractive|[]");
});

test("an explicit per-turn env value wins over the non-interactive default", async () => {
  const { sandbox, scope, env } = spritesHandle({ PAGER: "less" });
  const handle = await sandbox.provision(scope, env ? { env } : undefined);
  const r = await sandbox.run(handle, 'printf "%s" "$PAGER"');
  assert.equal(r.stdout, "less");
});

test("commands run under bash, or sh on a computer without bash", async (t) => {
  const bin = mkdtempSync(join(homedir(), ".only-sh-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  for (const tool of ["sh", "cat", "rm"])
    symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(bin, tool));
  for (const [env, shell] of [
    [undefined, "bash"],
    [{ PATH: bin }, "sh"],
  ] as const) {
    const { sandbox, scope } = spritesHandle(env);
    const handle = await sandbox.provision(scope, env ? { env } : undefined);
    const r = await sandbox.run(handle, '[ -n "$BASH_VERSION" ] && echo bash || echo sh');
    assert.equal(r.stdout.trim(), shell);
  }
});
