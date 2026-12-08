import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tierOf } from "../src/auto-pilot/tier.ts";

const modified = (...paths: string[]) => paths.map((path) => `:100644 100644 aaa bbb M\0${path}\0`).join("");

test("only docs, styles and views go to the tier reviewer; everything else needs a human", () => {
  const held = [
    "db/migrate/20240101_add_nickname.rb",
    "ledger/config.py",
    "test/date_format_test.rb",
    ".github/pull_request_template.md",
    "package.json",
    ".auto-pilot/guardrails.md",
    "docs/CODEOWNERS",
    "AGENTS.md",
    "skills/review/notes.md",
    "config/database.yml.erb",
    "src/auth/AuthContext.tsx",
    "app/api/session/route.tsx",
    "src/components/__tests__/avatar-test.jsx",
    "src/components/Button.stories.tsx",
  ];
  const allowed = [
    "README.md",
    "LICENSE",
    "app/assets/login.css",
    "app/views/settings/show.html.erb",
    "src/components/SignIn.tsx",
  ];
  for (const path of held) assert.equal(tierOf(modified(path)).label, "needs-human", path);
  for (const path of allowed) assert.equal(tierOf(modified(path)).label, "review", path);
  assert.equal(tierOf(modified(...allowed, held[0]!)).reasons.length, 1);
  assert.equal(tierOf("").label, "review");
});

test("a rename is judged by both of its paths and a link always needs a human, as git reports them", () => {
  const repo = mkdtempSync(join(tmpdir(), "auto-pilot-tier-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@x", ...args], { encoding: "utf8" });
  mkdirSync(join(repo, "app/auth"), { recursive: true });
  writeFileSync(join(repo, "app/auth/session.html"), "one\ntwo\nthree\nfour\nfive\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("mv", "app/auth/session.html", "docs.md");
  git("commit", "-qm", "move");
  const raw = () => git("diff", "--raw", "-z", "--find-renames", "main~1...HEAD");
  assert.deepEqual(tierOf(raw()).reasons, [
    "app/auth/session.html (renamed to docs.md): docs, styles or a view, for the tier reviewer to judge",
    "docs.md: docs, styles or a view, for the tier reviewer to judge",
  ]);
  symlinkSync("/etc/hostname", join(repo, "NOTES.md"));
  git("add", "-A");
  git("commit", "-qm", "link");
  assert.deepEqual(tierOf(raw()), { label: "needs-human", reasons: ["NOTES.md: symbolic link or submodule"] });
});
