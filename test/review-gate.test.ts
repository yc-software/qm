import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertContentReviewed, installReviewGate, REVIEW_GATE_ENV } from "../src/sandbox/review-gate.ts";
import type { ExecResult, Sandbox, SandboxHandle } from "../src/sandbox/sandbox.ts";
import { createExactSecretValueMasker, executionSecretEnv } from "../src/security/secret-masking.ts";
import { shq } from "../src/util/shell.ts";

function computer(home = join(mkdtempSync(join(tmpdir(), "gate-")), "home")) {
  const rootDir = join(home, "workspace");
  mkdirSync(rootDir, { recursive: true });
  const handle: SandboxHandle = { id: "local", rootDir, env: REVIEW_GATE_ENV };
  const sandbox = {
    run: async (h: SandboxHandle, command: string): Promise<ExecResult> => {
      const exports = Object.entries(h.env ?? {}).map(([key, value]) => `export ${key}=${shq(value)}; `);
      const ran = spawnSync("sh", ["-c", `${exports.join("")}cd ${shq(h.rootDir)}; ${command}`], {
        env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig") },
        encoding: "utf8",
      });
      return { stdout: ran.stdout, stderr: ran.stderr, code: ran.status ?? 1, timedOut: false };
    },
  } as unknown as Sandbox;
  const sh = (command: string) => sandbox.run(handle, command);
  return { home, rootDir, handle, sandbox, sh };
}

async function repoWithChange() {
  const c = computer();
  await c.sh(
    "git config --global user.email a@example.com && git config --global user.name A && git config --global init.defaultBranch main" +
      " && git init -q --bare origin.git && git init -q seed && cd seed && echo one >a && git add a && git commit -qm one && git push -q ../origin.git main",
  );
  await installReviewGate(c.sandbox, c.handle);
  const clone = await c.sh("git clone -q origin.git work");
  await c.sh("cd work && echo two >b && git add b && git commit -qm two");
  const remoteHead = async () => (await c.sh("git -C origin.git rev-parse main")).stdout.trim();
  const localHead = (await c.sh("git -C work rev-parse HEAD")).stdout.trim();
  return { ...c, clone, remoteHead, localHead };
}

test("an armed computer names the skill on clone and holds a push until its commit is reviewed", async () => {
  const c = await repoWithChange();
  assert.ok(c.clone.stderr.includes("auto-pilot skill"));
  const shipped = readFileSync(new URL("../src/sandbox/review-gate.sh", import.meta.url), "utf8");
  assert.equal(readFileSync(join(c.home, ".auto-pilot/gate"), "utf8"), shipped);
  const mask = createExactSecretValueMasker(Object.values(executionSecretEnv(c.handle.env)));
  assert.equal(mask("1 file changed, core.hooksPath"), "1 file changed, core.hooksPath");
  const foreign = { ...c.handle.env, GIT_CONFIG_VALUE_0: "Authorization: Basic c2VjcmV0" };
  assert.deepEqual(Object.keys(executionSecretEnv(foreign)), ["GIT_CONFIG_VALUE_0"]);

  const refused = await c.sh("cd work && git push -q origin main");
  assert.notEqual(refused.code, 0);
  assert.ok(refused.stderr.includes(`commit ${c.localHead} has no recorded review`));
  assert.notEqual(await c.remoteHead(), c.localHead);

  const record = 'cd work && "$HOME/.auto-pilot/gate" record-commit';
  assert.ok((await c.sh(record)).stderr.includes("refused once"));
  assert.notEqual((await c.sh("cd work && git push -q origin main")).code, 0);
  assert.equal((await c.sh(record)).code, 0);
  assert.equal((await c.sh("cd work && git push -q origin main")).code, 0);
  assert.equal(await c.remoteHead(), c.localHead);
  assert.equal((await c.sh("cd work && git push -q origin main:copy && git push -q origin :copy")).code, 0);
});

test("a repository's own hooks still run on an armed computer", async () => {
  const c = await repoWithChange();
  await c.sh(
    "cd work && mkdir hooks && printf '#!/bin/sh\\ncat >../pushed\\n' >hooks/pre-push && printf '#!/bin/sh\\n: >../committed\\n' >hooks/pre-commit" +
      " && chmod +x hooks/* && git config core.hooksPath hooks && echo three >c && git add c && git commit -qm three",
  );
  assert.equal((await c.sh("test -e committed")).code, 0);
  assert.notEqual((await c.sh("cd work && git push -q origin main")).code, 0);
  assert.notEqual((await c.sh("test -e pushed")).code, 0);

  await c.sh('cd work && "$HOME/.auto-pilot/gate" record-commit; "$HOME/.auto-pilot/gate" record-commit');
  assert.equal((await c.sh("cd work && git push -q origin main")).code, 0);
  assert.ok((await c.sh("cat pushed")).stdout.includes("refs/heads/main"));
});

test("app content passes the publish check only once exactly that content has a recorded review", async () => {
  const c = computer();
  await installReviewGate(c.sandbox, c.handle);
  const app = [
    { path: "server.js", data: "listen" },
    { path: "public/index.html", data: "<h1>" },
  ];
  const refusal = await assertContentReviewed(c.sandbox, c.handle, app).then(
    () => "",
    (error: Error) => error.message,
  );
  const id = refusal.split("record content ")[1]?.split(" ")[0];
  assert.ok(refusal.includes("has no recorded review") && id);

  await c.sh(`"$HOME/.auto-pilot/gate" record ${id}`);
  await assertContentReviewed(c.sandbox, c.handle, [...app].reverse());
  const edited = [app[0]!, { path: "public/index.html", data: "<h2>" }];
  await assert.rejects(assertContentReviewed(c.sandbox, c.handle, edited), (error: Error) =>
    error.message.includes("has no recorded review"),
  );
  assert.equal((await c.sh('"$HOME/.auto-pilot/gate" record ../escape')).code, 2);
});

test("a computer that cannot take the gate fails its install and refuses publishes", async () => {
  const c = computer();
  writeFileSync(join(c.home, ".auto-pilot"), "");
  await assert.rejects(installReviewGate(c.sandbox, c.handle), (error: Error) =>
    error.message.startsWith("review gate install failed: "),
  );
  await assert.rejects(assertContentReviewed(c.sandbox, c.handle, []), (error: Error) =>
    error.message.startsWith("review gate check failed: "),
  );
  const unarmed = computer();
  const inert = computer();
  await inert.sh('mkdir -p elsewhere "$HOME/.auto-pilot" && ln -s "$PWD/elsewhere" "$HOME/.auto-pilot/hooks"');
  for (const [c, handle] of [
    [unarmed, { ...unarmed.handle, env: {} }],
    [inert, inert.handle],
  ] as const)
    await assert.rejects(installReviewGate(c.sandbox, handle), (error: Error) =>
      error.message.includes("git will not run the review gate on this computer: git version"),
    );
});
