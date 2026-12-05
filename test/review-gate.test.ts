import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installReviewGate, REVIEW_GATE_ENV } from "../src/sandbox/review-gate.ts";
import type { ExecResult, Sandbox, SandboxHandle } from "../src/sandbox/sandbox.ts";
import { createExactSecretValueMasker, executionSecretEnv } from "../src/security/secret-masking.ts";
import { shq } from "../src/util/shell.ts";

async function core() {
  const reviewed = new Map<string, string | null>();
  const rejected = new Set<string>();
  const mergeable = new Set<string>();
  const asked: string[] = [];
  const server = createServer((req, res) => {
    const [id = "", merge] = req.url!.split("/").slice(4);
    asked.push(`${req.headers["x-agent-capability"]} ${id}`);
    const known = [reviewed.has(id) && 200, rejected.has(id) && 409].find(Boolean) || 404;
    const status = merge ? (mergeable.has(id) && 200) || 409 : known;
    const from = reviewed.get(id);
    res.writeHead(status, from === undefined || merge ? {} : { "X-Auto-Pilot-From": from ?? "whole-tree" }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  return { reviewed, rejected, mergeable, asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function computer(home = join(mkdtempSync(join(tmpdir(), "gate-")), "home"), url = "http://127.0.0.1:9") {
  const rootDir = join(home, "workspace");
  mkdirSync(rootDir, { recursive: true });
  const env = { ...REVIEW_GATE_ENV, AGENT_API_URL: url, AUTO_PILOT_REVIEW_TOKEN: "tok" };
  const handle: SandboxHandle = { id: "local", rootDir, env };
  const sandbox = {
    run: (h: SandboxHandle, command: string): Promise<ExecResult> => {
      const exports = Object.entries(h.env ?? {}).map(([key, value]) => `export ${key}=${shq(value)}; `);
      return new Promise((resolve) =>
        execFile(
          "sh",
          ["-c", `exec </dev/null; ${exports.join("")}cd ${shq(h.rootDir)}; bash -c ${shq(command)}`],
          { env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig") } },
          (error, stdout, stderr) =>
            resolve({ stdout, stderr, code: error ? Number(error.code ?? 1) : 0, timedOut: false }),
        ),
      );
    },
  } as unknown as Sandbox;
  const sh = (command: string) => sandbox.run(handle, command);
  return { home, rootDir, handle, sandbox, sh };
}

async function repoWithChange() {
  const qm = await core();
  const c = computer(undefined, qm.url);
  await c.sh(
    "git config --global user.email a@example.com && git config --global user.name A && git config --global init.defaultBranch main" +
      " && git init -q --bare origin.git && git init -q seed && cd seed && echo one >a && git add a && git commit -qm one && git push -q ../origin.git main",
  );
  await installReviewGate(c.sandbox, c.handle);
  const clone = await c.sh("git clone -q origin.git work");
  await c.sh("cd work && echo two >b && git add b && git commit -qm two");
  const remoteHead = async () => (await c.sh("git -C origin.git rev-parse main")).stdout.trim();
  const localHead = (await c.sh("git -C work rev-parse HEAD")).stdout.trim();
  return { ...c, qm, clone, remoteHead, localHead };
}

test("an armed computer names the skill on clone and holds a push until its commit is reviewed", async () => {
  const c = await repoWithChange();
  assert.ok(c.clone.stderr.includes("auto-pilot skill"));
  const shipped = readFileSync(new URL("../src/sandbox/review-gate.sh", import.meta.url), "utf8");
  assert.equal(readFileSync(join(c.home, ".auto-pilot/gate"), "utf8"), shipped);
  const mask = createExactSecretValueMasker(Object.values(executionSecretEnv(c.handle.env)));
  assert.equal(mask("1 file changed, core.hooksPath"), "1 file changed, core.hooksPath");
  const foreign = { ...REVIEW_GATE_ENV, GIT_CONFIG_VALUE_0: "Authorization: Basic c2VjcmV0" };
  assert.deepEqual(Object.keys(executionSecretEnv(foreign)), ["GIT_CONFIG_VALUE_0"]);

  const refused = await c.sh("cd work && git push -q origin main");
  assert.notEqual(refused.code, 0);
  assert.ok(refused.stderr.includes(`commit ${c.localHead} has no review recorded by QM`));
  assert.deepEqual(c.qm.asked, [`tok ${c.localHead}`]);
  assert.notEqual(await c.remoteHead(), c.localHead);

  assert.ok(
    (await c.sh("cd work && AGENT_API_URL= git push -q origin main")).stderr.includes(
      "no QM address or review token on this computer",
    ),
  );
  c.qm.rejected.add(c.localHead);
  assert.ok((await c.sh("cd work && git push -q origin main")).stderr.includes("neither fixed nor waived"));
  c.qm.reviewed.set(c.localHead, c.localHead);
  assert.ok((await c.sh("cd work && git push -q origin main")).stderr.includes("which origin does not have yet"));
  c.qm.reviewed.set(c.localHead, await c.remoteHead());
  assert.equal((await c.sh("cd work && git push -q origin main")).code, 0);
  assert.equal(await c.remoteHead(), c.localHead);
  assert.equal((await c.sh("cd work && git push -q origin main:copy && git push -q origin :copy")).code, 0);
  assert.equal(c.qm.asked.length, 4);

  const away = await c.sh(
    `cd work && echo four >d && git add d && git commit -qm four && AGENT_API_URL=http://127.0.0.1:9 git push -q origin main`,
  );
  assert.ok(away.code !== 0 && away.stderr.includes("could not ask QM whether commit"));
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

  c.qm.reviewed.set((await c.sh("git -C work rev-parse HEAD")).stdout.trim(), null);
  assert.equal((await c.sh("cd work && git push -q origin main")).code, 0);
  assert.ok((await c.sh("cat pushed")).stdout.includes("refs/heads/main"));
});

test("gh merges only a commit QM cleared to merge without a human, with the host's head guard, and never through gh api", async () => {
  const qm = await core();
  const c = computer(undefined, qm.url);
  await c.sh(`mkdir -p fake && printf '#!/bin/sh\\necho "real gh $*"\\n' >fake/gh && chmod +x fake/gh`);
  await installReviewGate(c.sandbox, c.handle);
  const run = (command: string) => c.sh(`PATH="$HOME/.auto-pilot/bin:$PWD/fake:$PATH"; ${command}`);
  const refused = async (command: string, why: string) => {
    const r = await run(command);
    assert.ok(r.code !== 0 && r.stderr.includes(why), `${command}: ${r.stderr}`);
  };
  assert.equal((await run("gh api repos/o/r/pulls/5")).stdout, "real gh api repos/o/r/pulls/5\n");
  await refused("gh pr merge 5 --squash", "--match-head-commit <reviewed commit>");
  await refused("gh pr merge 5 --admin --match-head-commit abc", "--admin");
  await refused("gh pr merge 5 --match-head-commit abc", "commit abc may not merge without a human");
  await refused("gh api -X PUT repos/o/r/pulls/5/merge -f sha=abc", "never through gh api");
  await refused("gh api graphql -f query='mutation { mergePullRequest }'", "never through gh api");
  assert.equal((await run("gh api graphql -f query='{ viewer }'")).code, 0);
  qm.mergeable.add("abc");
  assert.equal(
    (await run("gh pr merge 5 --match-head-commit=abc")).stdout,
    "real gh pr merge 5 --match-head-commit=abc\n",
  );
});

test("a computer that cannot take the gate fails its install", async () => {
  const c = computer();
  writeFileSync(join(c.home, ".auto-pilot"), "");
  await assert.rejects(installReviewGate(c.sandbox, c.handle), (error: Error) =>
    error.message.startsWith("review gate install failed: "),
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
