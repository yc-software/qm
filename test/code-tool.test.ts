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

async function machine(skillBody: string | null = null) {
  const dir = await mkdtemp(join(tmpdir(), "qm-code-"));
  const scripts: string[] = [];
  const hooks: { beforeSplice?: () => Promise<void> } = {};
  const ref: ToolContextRef = {
    current: {
      skill: async () => ({ content: skillBody, sourceScopeId: null }),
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
  const content = async (name: keyof typeof tools, params: Record<string, unknown>) => {
    const r = (await (tools[name].execute as unknown as (id: string, p: unknown) => Promise<unknown>)("c", params)) as {
      content: Array<{ type: string; text: string; data?: string; mimeType?: string }>;
      details: { guides?: string[] };
    };
    guides.push(...(r.details.guides ?? []));
    return r.content;
  };
  const call = async (name: keyof typeof tools, params: Record<string, unknown>) =>
    (await content(name, params))[0]!.text;
  return { dir, call, content, guides, scripts, ref, hooks, done: () => rm(dir, { recursive: true, force: true }) };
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

test("read returns png, jpeg, gif and webp files as images the model sees, typed by their bytes", async () => {
  const m = await machine();
  try {
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.write("IHDR", 12, "ascii");
    png.writeUInt32BE(40, 16);
    png.writeUInt32BE(30, 20);
    await writeFile(join(m.dir, "shot.JPG"), png);
    assert.deepEqual(await m.content("read", { path: "shot.JPG" }), [
      { type: "text", text: "[shot.JPG: image/png image, 40x30]" },
      { type: "image", mimeType: "image/png", data: png.toString("base64") },
    ]);
    await writeFile(join(m.dir, "fake.png"), "not an image");
    assert.match(
      await m.call("read", { path: "fake.png" }),
      /fake\.png is not a readable png, jpeg, gif or webp image/,
    );
    await writeFile(join(m.dir, "huge.webp"), Buffer.alloc(5_000_001));
    assert.match(await m.call("read", { path: "huge.webp" }), /huge\.webp is 5000001 bytes; images over 5000000 bytes/);
  } finally {
    await m.done();
  }
});

test("edit refuses lossy decoding and changes only unique literal spans", async () => {
  const m = await machine();
  const path = "menu.csv";
  const f = join(m.dir, path);
  const edit = (...targets: string[]) =>
    m.call("edit", { path, edits: targets.map((oldText) => ({ oldText, newText: "new" })) });
  try {
    const latin = Buffer.from("café\nold,12\n", "latin1");
    await writeFile(f, latin);
    assert.match(await edit("old"), /menu\.csv.*UTF-8/);
    assert.deepEqual(await readFile(f), latin);
    const original = "\uFEFFDon’t,Ready–Now\r\ncafé,aaa\nold,12\r\n";
    await writeFile(f, original);
    assert.match(await edit("old", "Ready-Now"), /menu\.csv.*edits\[1\]/);
    assert.match(await edit("aa"), /unique/);
    assert.match(await edit("Ready–Now", "Now"), /overlap/);
    const same = "aaa\nold";
    assert.match(await m.call("edit", { path, edits: [{ oldText: same, newText: same }] }), /No changes/);
    assert.deepEqual(await readFile(f), Buffer.from(original));
    assert.match(await edit("old", "Ready–Now\ncafé"), /Edited menu\.csv/);
    assert.deepEqual(await readFile(f), Buffer.from("\uFEFFDon’t,new,aaa\nnew,12\r\n"));
    const edits = [
      { oldText: "\uFEFFDon’t", newText: "Keep" },
      { oldText: "aaa\nnew", newText: "b\nc" },
    ];
    assert.match(await m.call("edit", { path, edits }), /Edited menu\.csv/);
    assert.deepEqual(await readFile(f), Buffer.from("\uFEFFKeep,new,b\nc,12\r\n"));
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

test("the coding skill and AGENTS.md attach on a turn's first computer call, unless still in context", async () => {
  const m = await machine("coding rules");
  try {
    await run("git", ["init", "-q"], { cwd: m.dir });
    await writeFile(join(m.dir, "AGENTS.md"), "root rules\n");
    m.ref.guideInContext = (id) => m.guides.includes(id);
    const turn = (path: string) => {
      m.ref.codingSkillShown = undefined;
      return m.call("read", { path });
    };
    const first = await turn("/no/such.txt");
    assert.ok(first.includes("no such file") && first.endsWith("coding rules"));
    const second = await m.call("read", { path: "AGENTS.md" });
    assert.ok(second.includes("[instructions from") && !second.includes("coding rules"));
    assert.equal(await turn("AGENTS.md"), "1\troot rules");
    m.guides.length = 0;
    assert.ok((await turn("AGENTS.md")).endsWith("coding rules"));
  } finally {
    await m.done();
  }
});
