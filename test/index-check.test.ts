import assert from "node:assert/strict";
import test from "node:test";
import { indexProblems } from "../scripts/index-check.ts";

const index = (covers: string, body: string) => `# Index\n\nCovers: \`${covers}\`\n\n${body}\n`;
const tree = {
  "INDEX.md": index(
    "./",
    "Root files: `tsconfig.json`, `skills-seed/greet/SKILL.md`.\n\n| File | What |\n| --- | --- |\n| `assets/icons/` | Icons |",
  ),
  "tsconfig.json": "{}",
  "package.json": "{}",
  "assets/icons/a.svg": "<svg/>",
  "README.md": "# qm",
  "skills-seed/greet/SKILL.md": "greet",
  "src/runs/INDEX.md": index(
    "src/runs/",
    "The queue. `src/runs/worker.ts#claimRun` claims a run.\n\n| File | What |\n| --- | --- |\n| `src/runs/store.ts` | SQL |",
  ),
  "src/runs/worker.ts": "export function claimRun() {}",
  "src/runs/store.ts": "export const sql = 1;",
  "src/runs/worker.test.ts": "test",
  "src/runs/logo.png": "binary",
  "test/fixtures/sample.json": "{}",
};
const problems = (files: Record<string, string>, changed?: string[]) =>
  indexProblems(
    { files: Object.keys(files), binary: new Set(["src/runs/logo.png"]), read: (path) => files[path] ?? "" },
    changed,
  );

test("a tree whose indexes name every file they cover passes", () => {
  assert.deepEqual(problems(tree), []);
});

test("any doc that is not an index, a kept root file or product markdown fails", () => {
  assert.deepEqual(
    problems({ ...tree, "src/runs/README.md": "notes", "docs/plan.md": "plan", "test/README.md": "notes" }),
    [
      "src/runs/README.md: the only docs are INDEX.md files. Move what it says into the INDEX.md that covers the code.",
      "docs/plan.md: the only docs are INDEX.md files. Move what it says into the INDEX.md that covers the code.",
      "test/README.md: the only docs are INDEX.md files. Move what it says into the INDEX.md that covers the code.",
    ],
  );
});

test("a new file must be named by the index with the longest matching cover", () => {
  assert.deepEqual(problems({ ...tree, "src/runs/lease.ts": "", "src/acl/grant.ts": "", "assets/icons/b.svg": "" }), [
    "src/runs/INDEX.md: does not name src/runs/lease.ts. Give it a row in the Files table.",
    "INDEX.md: does not name src/acl/grant.ts. Give it a row in the Files table.",
  ]);
  const prose = {
    ...tree,
    "INDEX.md": index("./", "`tsconfig.json` `skills-seed/greet/SKILL.md`. Icons are in `assets/icons/`."),
  };
  assert.deepEqual(problems(prose), ["INDEX.md: does not name assets/icons/a.svg. Give it a row in the Files table."]);
});

test("an index needs covers that match files, and no two indexes may tie for a file", () => {
  const bare = { ...tree, "src/runs/INDEX.md": "The queue: `src/runs/worker.ts` and `src/runs/store.ts`." };
  assert.deepEqual(problems(bare), [
    'src/runs/INDEX.md: needs a line declaring the paths it covers, e.g. "Covers: `src/runs/`".',
    "INDEX.md: does not name src/runs/worker.ts. Give it a row in the Files table.",
    "INDEX.md: does not name src/runs/store.ts. Give it a row in the Files table.",
  ]);
  const rival = index("src/runs/", "`src/runs/worker.ts` `src/runs/store.ts`");
  assert.deepEqual(problems({ ...tree, "src/INDEX.md": index("src/gone/", ""), "src/other/INDEX.md": rival }), [
    "src/INDEX.md: covers src/gone/, which matches no file.",
    "src/runs/worker.ts: covered equally by src/runs/INDEX.md and src/other/INDEX.md; one index must own it.",
    "src/runs/store.ts: covered equally by src/runs/INDEX.md and src/other/INDEX.md; one index must own it.",
  ]);
});

test("a citation must name a file that exists and text that file still contains", () => {
  const renamed = { ...tree, "src/runs/worker.ts": "export function claim() {}" };
  assert.deepEqual(problems(renamed), [
    'src/runs/INDEX.md: cites `src/runs/worker.ts#claimRun`, but src/runs/worker.ts does not contain "claimRun".',
  ]);
  const { "src/runs/worker.ts": _moved, ...moved } = tree;
  assert.deepEqual(problems(moved), [
    "src/runs/INDEX.md: cites `src/runs/worker.ts#claimRun`, but src/runs/worker.ts does not exist.",
  ]);
});

test("a change to covered code must come with a change to the index that covers it", () => {
  assert.deepEqual(problems(tree, ["src/runs/worker.ts", "src/runs/old.ts", "tsconfig.json", "src/runs/INDEX.md"]), [
    "INDEX.md: not updated, but this change touches code it covers: tsconfig.json.",
  ]);
  const unbound = ["src/runs/worker.test.ts", "package.json", "README.md", "src/runs/logo.png", "test/fixtures/x.json"];
  assert.deepEqual(problems(tree, unbound), []);
  assert.deepEqual(problems(tree, ["src/runs/worker.ts", "src/runs/old.ts"]), [
    "src/runs/INDEX.md: not updated, but this change touches code it covers: src/runs/worker.ts, src/runs/old.ts.",
  ]);
});
