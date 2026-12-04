import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ToolContextRef } from "../src/agent/agent-tools.ts";
import { createToolKit } from "../src/agent/agent-tools/kit.ts";
import { codeTools } from "../src/agent/agent-tools/code.ts";
import type { ToolContext } from "../src/tools/primitives.ts";

const run = promisify(execFile);

async function machine() {
  const dir = await mkdtemp(join(tmpdir(), "qm-code-"));
  const scripts: string[] = [];
  const hooks: { beforeSplice?: () => Promise<void> } = {};
  const ref: ToolContextRef = {
    current: {
      async execute(command: string) {
        scripts.push(command);
        if (command.includes("changed on the computer after it was read")) await hooks.beforeSplice?.();
        try {
          const r = await run("sh", ["-c", command], {
            cwd: dir,
            env: { ...process.env, HOME: dir },
            maxBuffer: 64 * 1024 * 1024,
          });
          return { stdout: r.stdout, stderr: r.stderr, code: 0, timedOut: false };
        } catch (e) {
          const err = e as { stdout: string; stderr: string; code: number };
          return { stdout: err.stdout, stderr: err.stderr, code: err.code, timedOut: false };
        }
      },
    } as unknown as ToolContext,
  };
  const tools = codeTools(createToolKit(ref));
  const guides: string[] = [];
  const call = async (name: keyof typeof tools, params: Record<string, unknown>) => {
    const r = (await (tools[name].execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c", params)) as {
      content: Array<{ text: string }>;
      details: { guides?: string[] };
    };
    guides.push(...(r.details.guides ?? []));
    return r.content[0]!.text;
  };
  return { dir, call, guides, scripts, ref, hooks, done: () => rm(dir, { recursive: true, force: true }) };
}

test("read numbers lines and pages with offset", async () => {
  const m = await machine();
  try {
    await writeFile(join(m.dir, "a.txt"), "one\ntwo\nthree\n");
    assert.equal(await m.call("read", { path: "a.txt" }), "1\tone\n2\ttwo\n3\tthree");
    assert.equal(
      await m.call("read", { path: "a.txt", offset: 2, limit: 1 }),
      "[a.txt lines 2-2 of 3; read on with offset 3]\n2\ttwo",
    );
    assert.match(await m.call("read", { path: "missing.txt" }), /no such file: missing\.txt/);
    assert.equal(await m.call("read", { path: "~/a.txt" }), "1\tone\n2\ttwo\n3\tthree");
  } finally {
    await m.done();
  }
});

test("edit replaces exact text, keeps permissions, and refuses a file changed since it was read", async () => {
  const m = await machine();
  try {
    const f = join(m.dir, "run.sh");
    await writeFile(f, "#!/bin/sh\necho 'old' \"$1\"\nexit 0\n");
    await chmod(f, 0o755);
    const out = await m.call("edit", { path: "run.sh", edits: [{ oldText: "echo 'old'", newText: "echo 'new'" }] });
    assert.match(out, /Edited run\.sh/);
    assert.equal(await readFile(f, "utf8"), "#!/bin/sh\necho 'new' \"$1\"\nexit 0\n");
    assert.equal((await stat(f)).mode & 0o777, 0o755);
    assert.match(
      await m.call("edit", { path: "run.sh", edits: [{ oldText: "not there", newText: "x" }] }),
      /\[code failed\]/,
    );
    m.hooks.beforeSplice = () => writeFile(f, "rewritten elsewhere\n");
    assert.match(
      await m.call("edit", { path: "run.sh", edits: [{ oldText: "echo 'new'", newText: "echo 'newer'" }] }),
      /changed on the computer after it was read/,
    );
    assert.equal(await readFile(f, "utf8"), "rewritten elsewhere\n");
  } finally {
    await m.done();
  }
});

test("write creates parent directories and large files arrive whole", async () => {
  const m = await machine();
  try {
    const big = "x".repeat(300_000) + "\n";
    assert.match(await m.call("write", { path: "deep/dir/big.txt", content: big }), /Wrote deep\/dir\/big\.txt/);
    assert.equal(await readFile(join(m.dir, "deep/dir/big.txt"), "utf8"), big);
    assert.ok(
      Math.max(...m.scripts.map((s) => s.length)) < 128 * 1024,
      "no single command exceeds the shell argument limit",
    );
    await m.call("edit", { path: "deep/dir/big.txt", edits: [{ oldText: "x\n", newText: "y\n" }] });
    assert.equal(await readFile(join(m.dir, "deep/dir/big.txt"), "utf8"), "x".repeat(299_999) + "y\n");
  } finally {
    await m.done();
  }
});

test("grep and find skip git-ignored files", async () => {
  const m = await machine();
  try {
    await run("git", ["init", "-q"], { cwd: m.dir });
    await writeFile(join(m.dir, ".gitignore"), "ignored/\n");
    await mkdir(join(m.dir, "src"));
    await mkdir(join(m.dir, "ignored"));
    await writeFile(join(m.dir, "src/a.ts"), "const needle = 1;\n");
    await writeFile(join(m.dir, "ignored/b.ts"), "const needle = 2;\n");
    assert.equal(await m.call("grep", { pattern: "needle" }), "src/a.ts:1:const needle = 1;");
    assert.equal(await m.call("grep", { pattern: "needle", glob: "*.js" }), "No matches.");
    assert.equal(await m.call("find", { pattern: "*.ts" }), "src/a.ts");
    await writeFile(join(m.dir, "src/long.txt"), `needle ${"x".repeat(400)}\n`.repeat(300));
    const many = await m.call("grep", { pattern: "needle", path: "src/long.txt" });
    assert.ok(many.endsWith("[more matches; narrow the path, glob or pattern]") && many.length < 60_000);
  } finally {
    await m.done();
  }
});

test("repository instructions are attached once, root first, when work touches a repo", async () => {
  const m = await machine();
  try {
    await run("git", ["init", "-q"], { cwd: m.dir });
    await mkdir(join(m.dir, "pkg"));
    await writeFile(join(m.dir, "AGENTS.md"), "root rules\n");
    await writeFile(join(m.dir, "pkg/CLAUDE.md"), "pkg rules\n");
    await writeFile(join(m.dir, "pkg/x.txt"), "x\n");
    m.ref.guideInContext = (id) => m.guides.includes(id);
    const read = (path: string) => m.call("read", { path });
    const first = await read("pkg/x.txt");
    assert.ok(first.indexOf("root rules") > 0 && first.indexOf("root rules") < first.indexOf("pkg rules"));
    assert.equal(await read("pkg/x.txt"), "1\tx", "instructions still in context are not attached again");
    await writeFile(join(m.dir, "pkg/AGENTS.md"), "late rules\n");
    assert.match(await read("pkg/missing.txt"), /no such file[^]*late rules/);
    m.ref.repoGuidesShown = undefined;
    assert.ok(!(await read("pkg/x.txt")).includes("root rules"), "attached in an earlier turn, still in context");
    m.guides.length = 0;
    m.ref.repoGuidesShown = undefined;
    assert.match(await read("pkg/x.txt"), /root rules/, "attached again once compaction drops them");
  } finally {
    await m.done();
  }
});

test("the first edit in a repo each turn saves a checkpoint of the work tree, untracked files included", async () => {
  const m = await machine();
  try {
    await run("git", ["init", "-q"], { cwd: m.dir });
    await writeFile(join(m.dir, "a.txt"), "before\n");
    const first = await m.call("edit", { path: "a.txt", edits: [{ oldText: "before", newText: "after" }] });
    const commit = first.split("there is commit ")[1]!.split(";")[0]!;
    assert.equal((await run("git", ["show", `${commit}:a.txt`], { cwd: m.dir })).stdout, "before\n");
    const refs = (await run("git", ["for-each-ref", "refs/qm/checkpoints"], { cwd: m.dir })).stdout;
    assert.ok(refs.includes(commit));
    const second = await m.call("write", { path: "b.txt", content: "new\n" });
    assert.ok(!second.includes("checkpoint"), "one checkpoint per repo per turn");
    m.ref.repoCheckpoints = undefined;
    assert.match(await m.call("write", { path: "new/dir/c.txt", content: "c\n" }), /there is commit/);
  } finally {
    await m.done();
  }
});
