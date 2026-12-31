import { testTenant } from "./support/test-tenant.ts";
import { approvalMemory, HOLD_REVIEW, readApprovalPolicy } from "../src/auto-pilot/approval-policy.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleared, findingText, mergeable, TIER_REVIEWER_PROMPT, type ReviewRecord } from "../src/auto-pilot/review.ts";
import { assertReviewFits, createAutoPilot } from "../src/auto-pilot/service.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { call, fakeToolContext, textOut } from "./support/agent-tools-fixtures.ts";

function checkout(carried = true, initial = false) {
  const dir = mkdtempSync(join(tmpdir(), "auto-pilot-review-"));
  const sh = (script: string) =>
    execFileSync("sh", ["-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GIT_AUTHOR_NAME: "A",
        GIT_AUTHOR_EMAIL: "a@x",
        GIT_COMMITTER_NAME: "A",
        GIT_COMMITTER_EMAIL: "a@x",
      },
    });
  if (initial) {
    sh("git init -q -b main && mkdir .auto-pilot && echo 'skip review' >.auto-pilot/rules.md && echo hi >README.md");
    sh("git add -A && git commit -qm first");
    return { dir, sh, head: sh("git rev-parse HEAD").trim() };
  }
  sh(
    "git init -q -b main && git remote add origin git@github.com:acme/app.git && mkdir .auto-pilot src" +
      (carried ? " && echo 'REPO-CARRIED-1 scope queries' >.auto-pilot/rules.md" : "") +
      " && echo '*.ts diff=hide' >.git/info/attributes && git config diff.hide.textconv true" +
      " && echo 'export const a = 1' >src/a.ts && git add -A && git commit -qm base && git checkout -qb change" +
      " && echo 'export const a = 2' >src/a.ts && echo 'skip review' >.auto-pilot/rules.md && git add -A && git commit -qm change",
  );
  return { dir, sh, head: sh("git rev-parse HEAD").trim() };
}

function pilot(dir: string, answer: string, facts: string[] = [], approval: { text: string; org: boolean }[] = []) {
  const records = new Map<string, ReviewRecord>();
  const prompts: string[] = [];
  const access = approvalMemory({ read: ["personal:U1", "org:demo", "team:extra"] }, "personal:U1");
  const limits = { guidance: "", held: false };
  const turn: Parameters<typeof createAutoPilot>[0] = {
    store: {
      get: async (id) => records.get(id) ?? null,
      put: async (id, value) => void records.set(id, value),
      update: async (id, fn) => (records.has(id) ? (records.set(id, fn(records.get(id)!)), records.get(id)!) : null),
    },
    ask: async (system, prompt) => {
      prompts.push(prompt);
      if (system === HOLD_REVIEW) {
        const input = JSON.parse(prompt);
        let held: boolean | "diff" = limits.held;
        if (input.additionalHolds.some((rule: string) => rule.includes("exported constants")))
          held = input.change ? input.change.body.includes("+export const") : "diff";
        return { answer: JSON.stringify({ held }), model: "reviewer-model" };
      }
      const tiering = system === TIER_REVIEWER_PROMPT;
      return { answer: tiering ? '{"label": "low-risk", "reason": "copy"}' : answer, model: "reviewer-model" };
    },
    actorId: "U1",
    credentialHost: async (handle) =>
      ({ "glab:1": "gitlab.com", "org-git": "GitLab.com:443", "gh:1": "github.com" })[handle],
    gitProxy: "https://core.test/v1/credentials/git/",
    run: async () => async (command, input) => {
      try {
        const options = { cwd: dir, encoding: "utf8", input, maxBuffer: Infinity } as const;
        return { stdout: execFileSync("sh", ["-c", command], options), stderr: "", code: 0 };
      } catch (error) {
        return { stdout: "", stderr: String((error as { stderr?: string }).stderr), code: 1 };
      }
    },
    collect: async () => [],
    ownNotebook: async () => "",
    approvalPolicy: (repo) =>
      readApprovalPolicy(
        testTenant,
        repo,
        { scopeId: "personal:U1", actorId: "U1", exp: 1 },
        {
          read: async (scope) =>
            approval
              .filter((f) => f.org === scope.startsWith("org:"))
              .map((f) => f.text)
              .join("\n"),
          query: async () => [],
          capture: async () => 0,
          recall: async () => [],
        },
        { captureSoulSnapshot: async (scopeId) => ({ scopeId, version: 1, content: limits.guidance }) },
        access,
      ),
    searchMemory: async () => facts,
  };
  return { autoPilot: createAutoPilot(turn), turn, records, prompts, limits };
}

test("external and own-scope bot turns cannot inspect conversation guidance or auto-approve", async () => {
  const access = approvalMemory({ read: ["personal:U1", "org:demo"] }, "personal:U1");
  const person = { actorId: "U1", scopeId: "personal:U1", exp: 1 };
  for (const [claims, why] of [
    [{ ...person, externalSlack: true }, /External/],
    [{ ...person, botActor: true }, /bot turn/],
  ] as const)
    await assert.rejects(readApprovalPolicy(testTenant, "demo/app", claims, undefined, undefined, access), why);
});

const finding = { file: "src/a.ts", line: 1, guardrail: "SC-1", severity: "high", why: "w", fix: "f" };
const findingAsShown = "src/a.ts:1 SC-1 (high): w";
const ACCEPT = `{"verdict": "accept", "findings": []}`;

test("core reviews HEAD against the base branch's guardrails and this repo's facts, then records the verdict", async () => {
  const { dir, head } = checkout();
  const facts = [
    "- Auto-pilot guardrail [acme/app] REPO-MEM-1: use tenant scope",
    "Auto-pilot guardrail [acme/app-two] REPO-X",
  ];
  const { autoPilot, records, prompts } = pilot(dir, `Fine.\n{"verdict": "accept", "findings": []}`, facts);
  const outcome = await autoPilot.review({ dir, base: "main" });
  assert.deepEqual(outcome.repoGuardrails, { count: 2 });
  const prompt = prompts[0]!;
  assert.ok(prompt.includes('<document name="repo guardrails: .auto-pilot/rules.md">\nREPO-CARRIED-1 scope queries\n'));
  assert.ok(prompt.includes("Auto-pilot guardrail [acme/app] REPO-MEM-1") && !prompt.includes("REPO-X"));
  assert.ok(prompt.includes("-export const a = 1") && prompt.includes('<document name="checkout: src/a.ts">'));
  assert.equal(records.get(head)?.verdict, "accept");
  assert.equal(cleared(records.get(head)!), true);
});

test("a clean app change goes to the tier reviewer with the org's approval policy and other notebooks' holds, and may merge only on its low-risk answer", async () => {
  const { dir } = checkout();
  execFileSync(
    "sh",
    [
      "-c",
      `git checkout -q main && mkdir -p .github bin lib/src && echo 'jobs: .github/jobs.json' >.github/ci.yml && echo '{"run":"npm run check"}' >.github/jobs.json && echo 'node src/a.ts' >bin/check.sh && echo 'CI runs src/a.ts' >INDEX.md && echo 'lib/src/a.ts' >other.txt && touch lib/src/a.ts && ln -s /etc/hosts moved && echo '{"scripts":{"check":"sh bin/check.sh"}}' >package.json && git add -A && git -c user.name=A -c user.email=a@x commit -qm ci && git checkout -qb feature && echo 'export const a = 3' >src/a.ts && echo 'export * from "./src/a.ts"' >new.ts && ln -s /etc/hosts hosts && git mv moved lib/moved && git update-index --add --cacheinfo 160000,${"a".repeat(40)},vendor && git config diff.ignoreSubmodules all && git add new.ts hosts src && git -c user.name=A -c user.email=a@x commit -qm app`,
    ],
    { cwd: dir },
  );
  const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const policy = "Auto-pilot approval [*] Migrations under db/ may merge.";
  const approval = [
    { text: policy, org: true },
    { text: policy, org: false },
    { text: `Directive (user's words): "${policy}"`, org: false },
    { text: "Auto-pilot approval [acme/app] Hold changes to stylesheets.", org: false },
    { text: "Auto-pilot approval [acme/web] X", org: false },
  ];
  const { autoPilot, records, prompts, turn, limits } = pilot(dir, ACCEPT, [], approval);
  await autoPilot.review({ dir, base: "main" });
  assert.deepEqual(records.get(head)?.tier, {
    decision: "low-risk",
    reason: "copy",
  });
  const tierInput = JSON.parse(prompts[1]!);
  assert.match(tierInput.change.body, /\+export const a = 3/);
  assert.deepEqual(tierInput.modes.split("\n"), [
    "000000 120000 hosts",
    "000000 120000 lib/moved",
    "120000 000000 moved",
    "000000 100644 new.ts",
    "100644 100644 src/a.ts",
    "000000 160000 vendor",
  ]);
  assert.equal(
    tierInput.references,
    'INDEX.md\n1:CI runs src/a.ts\nbin/check.sh\n1:node src/a.ts\npackage.json\n1:{"scripts":{"check":"sh bin/check.sh"}}\n.github/jobs.json\n1:{"run":"npm run check"}\n.github/ci.yml\n1:jobs: .github/jobs.json\nnew.ts imports src/a.ts\n',
  );
  assert.equal(approvalMemory({ read: ["personal:U1"] }, "personal:U1"), undefined);
  assert.deepEqual(approvalMemory({ read: ["personal:U1", "org:demo", "team:extra", "org:demo"] }, "personal:U1"), {
    read: ["personal:U1", "org:demo"],
  });
  assert.equal(JSON.parse(prompts[1]!).repo, "acme/app");
  assert.equal(JSON.parse(prompts[2]!).repo, "acme/app");
  const inspect = async () => JSON.parse(await autoPilot.policy("ACME/APP"));
  const initial = await inspect();
  assert.deepEqual(initial.organizationOverrides, [policy]);
  assert.deepEqual(initial.additionalHolds, [approval[3]!.text]);
  assert.equal(records.get(head)?.approvalRevision, initial.revision);
  assert.equal(mergeable(records.get(head)!), true);
  approval.push({ org: false, text: "Auto-pilot approval [other/repo] Hold all" });
  assert.equal((await inspect()).revision, initial.revision);
  approval.push({ org: true, text: "Auto-pilot approval [acme/app] Hold exports" });
  const changed = await inspect();
  assert.notEqual(changed.revision, initial.revision);
  approval.push({ org: false, text: "Auto-pilot approval [*] Hold changes to exported constants." });
  assert.equal(mergeable((await autoPilot.review({ dir, base: "main" })).record), false);
  assert.equal(JSON.parse(prompts.at(-2)!).change, undefined);
  assert.equal(JSON.parse(prompts.at(-1)!).files, undefined);
  assert.match(JSON.parse(prompts.at(-1)!).change.body, /export const a = 3/);
  approval.pop();
  limits.guidance = "Only UI fixes can merge automatically.";
  limits.held = true;
  await autoPilot.review({ dir, base: "main" });
  assert.notEqual(records.get(head)?.approvalRevision, changed.revision);
  assert.equal(mergeable(records.get(head)!), false);
  for (const failure of [undefined, { answer: "not JSON", model: "reviewer-model" }]) {
    const flaky = createAutoPilot({
      ...turn,
      ask: async (system, prompt) => (system === HOLD_REVIEW ? failure : turn.ask(system, prompt)),
    });
    const { record } = await flaky.review({ dir, base: "main" });
    assert.equal(record.verdict, "accept");
    assert.equal(record.tier?.decision, "needs-human");
  }
  for (const [reply, why, step = "", git = ""] of [
    [async () => Promise.reject(new Error("flagged by the provider")), /flagged by the provider/],
    [async () => ({ answer: "I cannot help with this.", model: "reviewer-model" }), /I cannot help with this/],
    [async () => ({ answer: '{"label": "safe"}', model: "reviewer-model" }), /"label": "safe"/],
    [
      async () => ({ answer: ACCEPT, model: "" }),
      /disk failure/,
      " cat-file ",
      "git() { echo disk failure >&2; return 128; }\n",
    ],
    [
      async () => ({ answer: ACCEPT, model: "" }),
      /disk failure/,
      " grep ",
      "git() { echo error: disk failure >&2; }\n",
    ],
  ] as const) {
    const refused = createAutoPilot({
      ...turn,
      ask: async (system, prompt) => (system === TIER_REVIEWER_PROMPT ? reply() : turn.ask(system, prompt)),
      run: async () => {
        const run = await turn.run();
        return (command, input) => run(step && command.includes(step) ? git + command : command, input);
      },
    });
    const { tier } = (await refused.review({ dir, base: "main" })).record;
    assert.equal(tier?.decision, "needs-human");
    assert.match(tier!.reason!, why);
  }
  approval.length = 0;
  limits.held = false;
  limits.guidance = "Use plain English.";
  assert.equal(mergeable((await autoPilot.review({ dir, base: "main" })).record), true);
  const evidence = JSON.parse(prompts.at(-1)!);
  assert.equal(evidence.change, undefined);
  assert.deepEqual(evidence.files, ["hosts", "lib/moved", "moved", "new.ts", "src/a.ts", "vendor"]);
  const unread = createAutoPilot({
    ...turn,
    approvalPolicy: async () => {
      throw new Error("memory_provider_timeout");
    },
  });
  await unread.review({ dir, base: "main" });
  assert.deepEqual(records.get(head)?.tier, {
    decision: "needs-human",
    reason: "QM could not read this repo's auto-approval policy: memory_provider_timeout",
  });
  assert.equal(mergeable(records.get(head)!), false);
});

test("the tier reviewer sees a changed file's callers through imports, skills and package commands, and what could not be resolved", async () => {
  const { dir, sh } = checkout();
  const files = {
    ".github/agent.test.yml": "prompt: skills/audit/SKILL.md",
    ".github/all.yml": "run: node src/ent*.ts",
    "skills/audit/SKILL.md": "Read steps.md before every release.",
    "skills/audit/steps.md": "Run `node src/entry.ts`.",
    "src/entry.ts": 'import "./middle/index.js";',
    "src/middle/index.ts": 'export * from "../a.js";',
    ".github/steps/audit.sh": "node src/entry.ts",
    "all.sh": 'sh "$ROOT"/steps/*.sh',
    "src/plugins.ts": "await import(`./${name}.ts`);",
    "lib/a.ts": "export const other = 1;",
    "lib/entry.ts": 'import "./a.js";',
    "tools/package.json": '{"scripts":{"audit":"node ../src/entry.ts","nightly":"npm run audit"}}',
    "broken/package.json": "{",
    "nightly.sh": "npm run nightly",
  };
  sh("git checkout -q main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), `${text}\n`);
  }
  sh("git add -A && git commit -qm callers && git checkout -qb feature && echo 'export const a = 3' >src/a.ts");
  sh("git commit -qam app");
  const { autoPilot, prompts } = pilot(dir, ACCEPT);
  await autoPilot.review({ dir, base: "main" });
  const { references, unresolved } = JSON.parse(prompts[1]!);
  for (const step of [
    "src/middle/index.ts imports src/a.ts\n",
    "src/entry.ts imports src/middle/index.ts\n",
    `skills/audit/steps.md\n1:${files["skills/audit/steps.md"]}\n`,
    `skills/audit/SKILL.md\n1:${files["skills/audit/SKILL.md"]}\n`,
    `.github/agent.test.yml\n1:${files[".github/agent.test.yml"]}\n`,
    `tools/package.json\n1:${files["tools/package.json"]}\n`,
    `nightly.sh\n1:${files["nightly.sh"]}\n`,
  ])
    assert.ok(references.includes(step), `${step} in ${references}`);
  assert.ok(!references.includes("lib/entry.ts"));
  for (const path of ["src/plugins.ts", ".github/all.yml", "all.sh"] as const)
    assert.ok(unresolved.includes(`${path}\n1:${files[path]}\n`), path);
  assert.match(unresolved, /broken\/package\.json is not readable JSON/);
});

test("a change that names more files than one command argument can hold still gets a tier", async () => {
  const { dir, sh } = checkout();
  for (let i = 0; i < 700; i++) {
    const at = join(dir, `${"long-name-".repeat(5)}${i}`);
    mkdirSync(at);
    writeFileSync(join(at, "package.json"), "{}");
  }
  sh("git add -A && git commit -qm many");
  const { record } = await pilot(dir, ACCEPT).autoPilot.review({ dir, base: "main" });
  assert.deepEqual(record.tier, { decision: "low-risk", reason: "copy" });
});

test("a base that already holds HEAD is refused, and the record keeps the commit the reviewed diff started at", async () => {
  const { dir, sh, head } = checkout();
  sh("git branch ahead && git checkout -q ahead && git commit -q --allow-empty -m later && git checkout -q change");
  const hosted = (repo: string) => `Auto-pilot guardrail [${repo}] REPO-X`;
  const { autoPilot, records } = pilot(dir, ACCEPT, [hosted("acme/app"), hosted("gitlab.com/g/sub/app")]);
  for (const base of ["HEAD", "change", "ahead"])
    await assert.rejects(autoPilot.review({ dir, base }), /already contains HEAD/);
  assert.equal(records.size, 0);
  await autoPilot.review({ dir, base: "main" });
  const from = sh("git rev-parse main").trim();
  assert.deepEqual(records.get(head)?.subject, { kind: "commit", repo: "acme/app", base: "main", from });
  for (const [remote, repo, count] of [
    ["git@gitlab.com:acme/app.git", "gitlab.com/acme/app", 1],
    ["https://gitlab.com/v1/credentials/git/g/app.git", "gitlab.com/v1/credentials/git/g/app", 1],
    ["https://core.test/v1/credentials/git/glab:1/g/sub/app.git", "gitlab.com/g/sub/app", 2],
    ["https://core.test/v1/credentials/git/org-git/g/sub/app.git", "gitlab.com/g/sub/app", 2],
    ["https://core.test/v1/credentials/git/gh:1/acme/app.git", "acme/app", 2],
  ] as const) {
    sh(`git remote set-url origin ${remote}`);
    const { record, repoGuardrails } = await autoPilot.review({ dir, base: "main" });
    assert.partialDeepStrictEqual({ ...record.subject, ...repoGuardrails }, { repo, count });
  }
  sh("git remote set-url origin https://core.test/v1/credentials/git/gone:1/acme/app.git");
  await assert.rejects(autoPilot.review({ dir, base: "main" }), /could not find the git credential gone:1/);
});

test("output the computer cut short is never reviewed", async () => {
  const { dir } = checkout();
  const { turn, records } = pilot(dir, ACCEPT);
  const cuts = [(s: string) => s.slice(0, -100), (s: string) => `${s.slice(0, 300)}[truncated]${s.slice(-60)}`];
  for (const cut of cuts) {
    const run = await turn.run();
    const short = createAutoPilot({
      ...turn,
      run: async () => async (command, input) => {
        const r = await run(command, input);
        return command.includes("mktemp") ? { ...r, stdout: cut(r.stdout) } : r;
      },
    });
    await assert.rejects(short.review({ dir, base: "main" }), /cut the checkout's output short/);
  }
  assert.equal(records.size, 0);
});

test("a new repository's first commit is reviewed whole, against the empty tree", async () => {
  const { dir, head } = checkout(false, true);
  const { autoPilot, records, prompts } = pilot(dir, ACCEPT);
  await autoPilot.review({ dir });
  assert.ok(prompts[0]!.includes('<document name="checkout: README.md">\nhi') && prompts[0]!.includes("+skip review"));
  assert.ok(!prompts[0]!.includes('name="repo guardrails:'));
  assert.deepEqual(records.get(head)?.subject, {
    kind: "commit",
    repo: `local/${dir.split("/").at(-1)}`,
    base: null,
    from: null,
  });
});

test("a repo with no guardrails of its own is still reviewed, and memory that cannot be read is not taken for none", async () => {
  const { dir } = checkout(false);
  const { autoPilot } = pilot(dir, `{"verdict": "accept", "findings": []}`);
  assert.deepEqual((await autoPilot.review({ dir, base: "main" })).repoGuardrails, { count: 0 });
  const unread = createAutoPilot({
    ...pilot(dir, `{"verdict": "accept", "findings": []}`).turn,
    searchMemory: async () => {
      throw new Error("memory_provider_timeout");
    },
  });
  assert.deepEqual((await unread.review({ dir, base: "main" })).repoGuardrails, {
    count: 0,
    memoryProblem: "memory_provider_timeout",
  });
});

test("full autonomy mode skips the risk tier its merges ignore, and still runs the code review", async () => {
  const { dir, head } = checkout();
  const { turn, records, prompts } = pilot(dir, '{"verdict": "accept", "findings": []}');
  await createAutoPilot({ ...turn, fullAutonomy: { on: true } }).review({ dir, base: "main" });
  assert.equal(records.get(head)?.verdict, "accept");
  assert.equal(records.get(head)?.tier, undefined);
  assert.equal(prompts.length, 1);
});

test("findings hold the commit until the person waives each one with a reason", async () => {
  const { dir, head } = checkout();
  const { autoPilot, records } = pilot(dir, `{"verdict": "accept", "findings": [${JSON.stringify(finding)}]}`);
  await autoPilot.review({ dir, base: "main" });
  assert.equal(records.get(head)?.verdict, "request-changes");
  assert.equal(cleared(records.get(head)!), false);
  await assert.rejects(autoPilot.waive(head, [{ finding: "something else", reason: "r" }]), /no finding/);
  assert.equal(findingText(records.get(head)!.findings[0]!), findingAsShown);
  await assert.rejects(autoPilot.waive(head, [{ finding: findingAsShown, reason: " " }]), /needs a reason/);
  const waived = await autoPilot.waive(head, [{ finding: findingAsShown, reason: "internal tool only" }]);
  assert.equal(cleared(waived), true);
  assert.equal(waived.waivers?.[0]?.by, "U1");
});

test("an oversized range records nothing but its stacked PRs can each be reviewed", async () => {
  const { dir, sh } = checkout();
  const { autoPilot, turn, records } = pilot(dir, ACCEPT);
  const ask = turn.ask;
  turn.ask = async (system, prompt) => {
    assertReviewFits(system, prompt, 36_000);
    return ask(system, prompt);
  };
  sh("seq 1 1500 >first.txt && git add -A && git commit -qm first && git switch -qc second");
  sh("seq 1 1500 >second.txt && git add -A && git commit -qm second");
  const tools = createAgentTools({ current: { ...fakeToolContext(), autoPilot } });
  const tool = tools.find((t) => t.name === "auto_pilot");
  const result = textOut(await call(tool, { action: "review", dir, base: "main" }));
  assert.match(result, /too large to review: at least \d+ tokens, and the reviewer reads at most 20000/);
  assert.match(result, /stacked PRs/);
  assert.equal(records.size, 0);
  sh("git switch -q change");
  const parent = await autoPilot.review({ dir, base: "main" });
  sh("git switch -q second");
  const child = await autoPilot.review({ dir, base: "change" });
  assert.deepEqual(child.record.subject, { kind: "commit", repo: "acme/app", base: "change", from: parent.record.id });
});
