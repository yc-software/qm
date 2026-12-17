import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const script = path.resolve("plugins/onboarding/skills/slurp/detect.sh");
const home = mkdtempSync(path.join(tmpdir(), "slurp-home-"));
for (const file of [
  "code/.git/HEAD",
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
  "Desktop/site/.git/HEAD",
  "Desktop/site/README.md",
  "cloudflare_worker.env",
  ".zsh_history",
]) {
  mkdirSync(path.join(home, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(home, file), "x");
}

function detect(args: string[] = [], seconds = "30") {
  const run = spawnSync("sh", [script, ...args], {
    env: { ...process.env, HOME: home, SLURP_SECONDS: seconds },
    encoding: "utf8",
  });
  const lines = run.stdout.split("\n").filter(Boolean);
  const group = (name: string) =>
    Object.fromEntries(
      lines.map((line) => line.split("\t")).flatMap(([in_, id, , detail]) => (in_ === name ? [[id, detail]] : [])),
    );
  return { lines: lines.sort(), group, stderr: run.stderr };
}

test("the scan lists a dev home by name, stops at repos and keeps key files out of Files", () => {
  const { group, stderr } = detect();
  assert.deepEqual(group("repos"), {
    code: "~/code · CLAUDE.md",
    "Desktop/site": "~/Desktop/site",
    "trees/a": "~/trees/a",
  });
  assert.match(stderr, /looked 4 folders deep; folders further down were not checked, under ~\/one \(1\)/);
  assert.deepEqual(Object.keys(group("env")).sort(), [
    "Documents/openai_api_key.txt",
    "Documents/ssh key.txt",
    "cloudflare_worker.env",
    "code/.env",
    "code/apps/web/.env.local",
  ]);
  assert.deepEqual(group("files"), {
    "Documents/Applications": "~/Documents/Applications · 1 document",
    "Documents/Notes": "~/Documents/Notes · 2 documents",
    "Documents/plan.md": "~/Documents",
    "Documents/tokenizer.md": "~/Documents",
  });
  assert.deepEqual(group("shell"), { ".zsh_history": "~/.zsh_history" });
});

test("a checked folder's upload list leaves out anything named like a key", () => {
  const { lines, stderr } = detect(["documents", "Documents"]);
  assert.deepEqual(lines, [
    "Documents/Applications/form.md",
    "Documents/Notes/a.txt",
    "Documents/Notes/deep/b.pdf",
    "Documents/plan.md",
    "Documents/tokenizer.md",
  ]);
  assert.match(stderr, /Documents\/openai_api_key\.txt: left out/);
});

test("out of time, the scan says which lists are partial and still returns the rest", () => {
  const { group, stderr } = detect([], "0");
  assert.match(stderr, /repos, keys and files: stopped after 0 seconds, so these lists are partial/);
  assert.deepEqual(group("repos"), {});
  assert.deepEqual(group("shell"), { ".zsh_history": "~/.zsh_history" });
});
