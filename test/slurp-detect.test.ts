import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const script = path.resolve("plugins/onboarding/skills/slurp/detect.sh");
const env =
  '# OLD=1\nexport API_URL=https://x\nSTRIPE_KEY="sk_live_abc"\nPEM="-----BEGIN\nQx7abc==\n-----END"\nlast=1\n';
const home = mkdtempSync(path.join(tmpdir(), "slurp-home-"));
for (const file of [
  "code/.git/HEAD",
  "copy/.git/HEAD",
  "copy/.env",
  "code-wt/.git",
  "gstack/.git/HEAD",
  "gstack/SKILL.md",
  "gstack/review/SKILL.md",
  ".claude/skills/mine/SKILL.md",
  ".claude/skills/review/x",
  ".codex/skills/.system/builtin/SKILL.md",
  ...["a", "b", "c", "d", "e"].flatMap((n) => [
    `.claude/skills/tool-${n}/SKILL.md`,
    `.cursor/skills/tool-${n}/SKILL.md`,
  ]),
  "Desktop/railwayenv.txt",
  "code/CLAUDE.md",
  "code/.env",
  "code/.env.example",
  "code/apps/web/.env.local",
  "code/node_modules/pkg/.env",
  "code/docs/guide.md",
  "trees/a/.git",
  "one/two/three/four/five/.git/HEAD",
  "Documents/plan.md",
  "Documents/tokenizer.md",
  "Documents/openai_api_key.txt",
  "Documents/ssh key.txt",
  "Documents/Applications/form.md",
  "Documents/Notes/a.txt",
  "Documents/Notes/deep/b.pdf",
  "Documents/Locked/x.bin",
  "Desktop/site/.git/HEAD",
  "Documents/Harbor Line/deck.pdf",
  "Documents/Notes/hbl-q3.md",
  "Library/CloudStorage/GoogleDrive-a@example.com/x",
  "cloudflare_worker.env",
  ".claude/CLAUDE.md",
  ".claude/projects/p/s.jsonl",
  ".claude/projects/p/api_key.jsonl",
]) {
  mkdirSync(path.join(home, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(home, file), file.endsWith(".env") ? env : "x");
}
const files = {
  "code/README.md":
    "# Code\n[![ci](https://ci/b.svg)](https://ci)\n<p>hi</p>\n```\nnpm i\n```\n> **Ships** freight quotes for every dock in the harbor, priced live from carrier rates, with the long tail of small ports too.\n",
  "Desktop/site/README.md": "Site\n====\n\nThe marketing site.\n",
  ".zsh_history":
    ": 1:0;git status\n: 1:0;sudo A=1 git push\n: 1:0;./secret.sh\n: 1:0;./secret.sh\n: 1:0;cd a\n: 1:0;cd b\n: 1:0;npm i\n",
  ".bash_history": "#17\ngit log\nnpm test\ndocker ps\n",
  ".local/share/fish/fish_history": "- cmd: kubectl get pods\n  when: 1\n- cmd: kubectl apply\n",
};
for (const [file, text] of Object.entries(files)) {
  mkdirSync(path.join(home, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(home, file), text);
}
writeFileSync(
  path.join(home, "code/.git/config"),
  '[remote "origin"]\n\turl = https://bob:s3cret@GitHub.com/acme/code.git\n',
);
writeFileSync(path.join(home, "copy/.git/config"), '[remote "origin"]\n  url = git@github.com:acme/code\n');
writeFileSync(path.join(home, "code-wt/.git"), `gitdir: ${home}/code/.git/worktrees/code-wt\n`);
symlinkSync(path.join(home, "gstack"), path.join(home, ".claude/skills/gstack"));
symlinkSync("../gstack/review/SKILL.md", path.join(home, ".claude/skills/review/SKILL.md"));
symlinkSync("../../.claude/skills/mine", path.join(home, ".codex/skills/mine"));
chmodSync(path.join(home, "Documents/Locked"), 0);
const locked = process.getuid?.() === 0 ? "" : "~/Documents/Locked: could not be read\n";

function detect(args: string[] = [], bin = "") {
  const run = spawnSync("sh", [script, ...args], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
  });
  const lines = run.stdout.split("\n").filter(Boolean);
  const group = (name: string) =>
    Object.fromEntries(
      lines
        .map((line) => line.split("\t"))
        .flatMap(([in_, id, , ...rest]) => (in_ === name ? [[id, rest.join("\t")]] : [])),
    );
  return { lines: lines.sort(), group, stderr: run.stderr };
}

function clock() {
  const bin = mkdtempSync(path.join(tmpdir(), "slurp-bin-"));
  const date = '#!/bin/sh\nn=$(cat "$0.n" 2>/dev/null || echo 0)\necho $((n + 1000)) >"$0.n"\necho "$n"\n';
  writeFileSync(path.join(bin, "date"), date, { mode: 0o755 });
  return bin;
}

test("the scan works out each repo's purpose, the tools, services and company files, and why each app", () => {
  const { group, lines, stderr } = detect(["for", "Harbor Line", "hbl", "hl"]);
  for (const leak of ["s3cret", "sk_live", "API_URL", "Qx7", "secret.sh"]) assert.ok(!lines.join("\n").includes(leak));
  assert.equal(
    stderr,
    `${locked}env files: looked at each repo root and two folders below it; 4 variable names matched no known service\n`,
  );
  assert.deepEqual(group("skills"), {
    "skill:mine": "~/.claude/skills/mine · also Codex",
    "pack:gstack": "2 skills · Claude Code",
    "pack:tool": "5 skills · Claude Code, Cursor",
  });
  assert.deepEqual(detect(["skills", "pack:gstack"]).lines, [
    "gstack\t.claude/skills/gstack/SKILL.md",
    "review\t.claude/skills/review/SKILL.md",
  ]);
  assert.deepEqual(group("repos"), {
    code: "Ships freight quotes for every dock in the harbor, priced live from carrier rates, with the long… · ~/code · CLAUDE.md · 3 checkouts",
    gstack: "~/gstack",
    "Desktop/site": "The marketing site. · ~/Desktop/site",
    "trees/a": "~/trees/a",
    "one/two/three/four/five": "~/one/two/three/four/five",
  });
  assert.deepEqual(group("shell"), { "tool:git": "3 runs", "tool:kubectl": "2 runs", "tool:npm": "2 runs" });
  assert.deepEqual(group("env"), {
    "service:stripe": "STRIPE_… in code, cloudflare_worker.env",
    "service:openai": "OPENAI_… in openai_api_key.txt",
  });
  assert.deepEqual(group("files"), {
    "Documents/Harbor Line": "~/Documents/Harbor Line · 1 document",
    "Documents/Notes/hbl-q3.md": "~/Documents/Notes",
    "Documents/Applications": "~/Documents/Applications · 1 document\toff",
    "Documents/Notes": "~/Documents/Notes · 3 documents\toff",
    "Documents/plan.md": "~/Documents\toff",
    "Documents/tokenizer.md": "~/Documents\toff",
  });
  assert.deepEqual(group("apps"), {
    "Google a@example.com": "Google Drive syncs a@example.com",
    GitHub: "1 project has a github.com remote",
    Stripe: "your projects use it (STRIPE_…)",
    OpenAI: "your projects use it (OPENAI_…)",
  });
});

test("the upload list never carries a key file, an env file, a repo or anything outside Files, and each file once", () => {
  const rows = ["Documents/Notes", "Documents/Notes/hbl-q3.md", "Documents/plan.md", "Documents/openai_api_key.txt"];
  const others = ["code/.env", "code", ".claude/skills", "Desktop/site"];
  const { lines, stderr } = detect(["documents", ...rows, ...others]);
  const sum = createHash("sha256").update("x").digest("base64");
  assert.deepEqual(
    lines,
    ["Documents/Notes/a.txt", "Documents/Notes/deep/b.pdf", "Documents/Notes/hbl-q3.md", "Documents/plan.md"].map(
      (file) => `${file}\t1\t${sum}`,
    ),
  );
  assert.match(stderr, /Documents\/openai_api_key\.txt: left out/);
  for (const id of others) assert.ok(stderr.includes(`${id}: not a Files row`));
});

test("out of time, the scan says the lists are partial and what it did not reach, and still returns the rest", () => {
  const { group, stderr } = detect([], clock());
  assert.equal(
    stderr,
    "stopped after 30 seconds to fit one desktop call, nearest folders first, so the lists are partial\nnot reached: ~ (1 folder)\n",
  );
  assert.deepEqual(group("repos"), {});
  assert.equal(Object.keys(group("shell")).length, 3);
});

test("a pack is its pushed checkout's remote, or else one tar of its checkout or its own skill folders without key files", () => {
  for (const file of [".env", "notes.md", "railwayenv.txt"])
    writeFileSync(path.join(home, ".claude/skills/tool-a", file), file === ".env" ? env : "x");
  const temp = mkdtempSync(path.join(tmpdir(), "slurp-tmp-"));
  const run = (dir: string, args: string[]) =>
    spawnSync("sh", [script, ...args], {
      env: { ...process.env, HOME: dir, TMPDIR: temp, PATH: `${clock()}:${process.env.PATH}` },
      encoding: "utf8",
    });
  const listed = (name: string) =>
    spawnSync("tar", ["-tf", path.join(temp, `slurp-${name}.tar`)], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((entry) => entry && !entry.endsWith("/"))
      .sort();
  const tool = run(home, ["pack", "pack:tool", "skill:mine"]);
  assert.match(
    tool.stdout,
    new RegExp(`^pack\tpack:tool\tupload\t${path.join(temp, "slurp-tool.tar")}\t\\d+\t\\S+\n$`),
  );
  assert.deepEqual(listed("tool"), [
    "./tool-a/SKILL.md",
    "./tool-a/notes.md",
    ...["b", "c", "d", "e"].map((n) => `./tool-${n}/SKILL.md`),
  ]);
  assert.match(tool.stderr, /pack:tool: left out tool-a\/\.env, named like a key/);
  assert.match(tool.stderr, /pack:tool: left out tool-a\/railwayenv\.txt, named like a key/);
  assert.match(tool.stderr, /skill:mine: not a pack row/);

  const other = mkdtempSync(path.join(tmpdir(), "slurp-kit-"));
  const git = (cwd: string, ...args: string[]) =>
    spawnSync("git", args, {
      cwd: path.join(other, cwd),
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
      encoding: "utf8",
    }).stdout.trim();
  for (const file of [
    "kit/SKILL.md",
    "kit/ship/SKILL.md",
    "kit/.env",
    "kit/src/tokens.ts",
    ".claude/skills/gs/SKILL.md",
    ".claude/skills/gs/tools/a/SKILL.md",
    "mono/src/app.ts",
    "mono/tools/x/SKILL.md",
  ]) {
    mkdirSync(path.join(other, path.dirname(file)), { recursive: true });
    writeFileSync(path.join(other, file), "x");
  }
  mkdirSync(path.join(other, ".claude/skills"), { recursive: true });
  symlinkSync(path.join(other, "kit"), path.join(other, ".claude/skills/kit"));
  symlinkSync(path.join(other, "kit/ship"), path.join(other, ".claude/skills/ship"));
  symlinkSync(path.join(other, "mono/tools/x"), path.join(other, ".claude/skills/x"));
  symlinkSync(path.join(other, ".claude/skills/gs/tools/a"), path.join(other, ".claude/skills/a"));
  for (const repo of ["kit", "mono", ".claude/skills/gs"]) {
    git(repo, "init", "-q");
    git(repo, "remote", "add", "origin", `git@github.com:acme/${path.basename(repo)}.git`);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", repo);
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  }
  writeFileSync(path.join(other, "kit/untracked.md"), "x");
  const head = git("kit", "rev-parse", "HEAD");
  assert.equal(
    run(other, ["pack", "pack:kit"]).stdout,
    `pack\tpack:kit\tgit\thttps://github.com/acme/kit.git\t${head}\n`,
  );
  const kitTar = run(other, ["bundle", "pack:kit"]);
  assert.equal(kitTar.stdout.split("\t")[2], "upload");
  assert.deepEqual(listed("kit"), ["./SKILL.md", "./ship/SKILL.md", "./src/tokens.ts"]);
  assert.match(kitTar.stderr, /pack:kit: left out \.env, named like an env file/);
  assert.equal(
    run(other, ["pack", "pack:gs"]).stdout.split("\t").slice(2, 4).join(" "),
    "git https://github.com/acme/gs.git",
  );
  assert.equal(run(other, ["pack", "pack:mono"]).stdout.split("\t")[2], "upload");
  assert.deepEqual(listed("mono"), ["./x/SKILL.md"]);
  git("kit", "commit", "--allow-empty", "-qm", "local");
  const local = run(other, ["pack", "pack:kit"]);
  assert.equal(local.stdout.split("\t")[2], "upload");
  assert.match(local.stderr, /pack:kit: kit has commits not on its remote, so it is uploaded/);
  const big = path.join(other, "mono/tools/x/data");
  mkdirSync(big);
  for (let i = 0; i < 5001; i++) writeFileSync(path.join(big, `${i}.md`), "");
  const over = run(other, ["pack", "pack:mono"]);
  assert.equal(over.stdout, "");
  assert.match(over.stderr, /pack:mono: 5002 files in 1 bytes, over the skill pack limit of 5000 files and 32 MiB/);

  assert.match(
    run(home, []).stdout,
    /^agents\t\.claude\/projects\tClaude Code past sessions\t2 sessions · under 1 MB\toff$/m,
  );
  const archive = run(home, ["archive", ".claude/projects", ".claude/CLAUDE.md", ".claude/skills"]);
  const tar = path.join(temp, "slurp-from-this-mac.tar");
  assert.match(archive.stdout, new RegExp(`^archive\t${tar}\t\\d+\t\\S+\n$`));
  assert.equal(
    archive.stderr,
    ".claude/projects: left out .claude/projects/p/api_key.jsonl, named like a key or password\n.claude/skills: not an agents row\n",
  );
  assert.deepEqual(spawnSync("tar", ["-tf", tar], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort(), [
    "from-this-mac/.claude/CLAUDE.md",
    "from-this-mac/.claude/projects/p/s.jsonl",
    "from-this-mac/README.md",
  ]);
  const readme = spawnSync("tar", ["-xOf", tar, "from-this-mac/README.md"], { encoding: "utf8" }).stdout;
  assert.match(readme, /None of it is QM memory, and none of the sessions in it happened in QM\./);
  assert.match(
    readme,
    /- Claude Code past sessions \(~\/\.claude\/projects\): 1 file\n- Claude Code memory \(~\/\.claude\/CLAUDE\.md\): 1 file\n$/,
  );
  truncateSync(path.join(home, ".claude/projects/p/s.jsonl"), 3 * 2 ** 30);
  const huge = run(home, ["archive", ".claude/projects"]);
  assert.equal(huge.stdout, "");
  assert.match(huge.stderr, /3\.0 GB in these rows, more than one desktop call can copy/);
  const scanned = run(home, []);
  assert.doesNotMatch(scanned.stdout, /Claude Code past sessions/);
  assert.match(
    scanned.stderr,
    /Claude Code past sessions: 3\.0 GB, more than one desktop call can copy, so it is not offered/,
  );
});
