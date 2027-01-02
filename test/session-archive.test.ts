import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { createSessionArchives, sweepExpiredArchives, type ArchiveExpiry } from "../src/harness/session-archive.ts";
import type { SandboxResource } from "../src/sandbox/sandbox-resources.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { scopeId } from "../src/types.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";

const owner = scopeId("channel", "C1");
const root = mkdtempSync(join(tmpdir(), "qm-archive-"));
const computer = {
  id: "box-1",
  backend: "box",
  ownerScopeId: owner,
  createdBy: "U1",
  name: "box",
  state: "ready",
  createdAt: "2026-01-01T00:00:00Z",
};
const requested = { ...computer, id: "box-3" };
let clock = Date.now();

function archives(
  retentionDays: number,
  { files, expiries } = {
    files: createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore()),
    expiries: testMap<ArchiveExpiry>(),
  },
) {
  const service = createSessionArchives({
    files,
    expiries,
    retentionDays,
    webUrl: "https://qm.example",
    now: () => clock,
    sandbox: {
      provision: async () => ({ id: "box-1", rootDir: root }),
      run: async (_handle, command) => {
        const stdout = execFileSync("bash", ["-c", command], { env: { ...process.env, HOME: root } }).toString();
        return { stdout, stderr: "", code: 0, timedOut: false };
      },
      writeFile: async (_handle, path, data) => {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), data);
      },
      readFileBytes: async (_handle, path) => readFileSync(join(root, path)),
      teardown: async () => {},
    },
    computers: {
      getMany: async (ids) => [computer, requested].filter((c) => c.id === ids[0]) as SandboxResource[],
    },
    backends: {
      box: {
        releaseNotices: {
          authorized: (auth) => auth === "Bearer ok",
          logPaths: [`${root}/app.log`, `${root}/supervisord.log`, `${root}/web.log`],
        },
      },
    },
    liveHarnessSessions: async () => [],
    toolCallsOnComputer: async (scope, sandboxId) =>
      scope === owner && sandboxId === "box-1"
        ? [
            {
              sessionId: "s1",
              title: "Speed up the directory page",
              at: clock,
              tool: "execute",
              command: "npm test",
              action: null,
              path: null,
              purpose: "Running tests",
              code: 1,
              timedOut: false,
              result: "2 failing\n[exit 1]",
              isError: false,
            },
          ]
        : [],
    collectorSource: async () => readFileSync("skills-seed/harness/scripts/collect-logs.mjs", "utf8"),
  });
  return { files, expiries, service, sweep: () => sweepExpiredArchives({ files, expiries }, clock) };
}

test("an archive is saved once, without a post, and deleted when its retention runs out", async () => {
  const { files, service, sweep } = archives(90);
  const archive = {
    ownerScopeId: owner,
    createdBy: "U1",
    body: { archiveId: randomUUID(), report: "# Session report", logs: Buffer.from("tarball").toString("base64") },
  };
  const first = await service.save(archive);
  assert.deepEqual(await service.save(archive), first);
  assert.equal(await text((await files.open(first.logs!.id))!.stream), "tarball");

  assert.equal(await sweep(), 0);
  clock += 91 * 86_400_000;
  assert.equal(await sweep(), 1);
  assert.equal(await files.get(first.report.id), null);
  assert.equal(await files.get(first.logs!.id), null);
});

test("a release notice from the computer's provider saves its logs; anyone else is refused", async () => {
  const { files, service, sweep } = archives(0);
  writeFileSync(
    join(root, "app.log"),
    'booted\nERROR password=hunter2hunter2 secret_key=topsecretvalue failed\nwatcher: add: app/errors/x_error.rb\n{"level":50,"msg":"db down"}\n',
  );
  writeFileSync(join(root, "web.log"), "listening\nCannot find module 'he'\n");
  writeFileSync(
    join(root, "supervisord.log"),
    "2026-01-01 00:00:01,000 INFO exited: web (exit status 1; not expected)\n2026-01-01 00:00:09,000 INFO gave up: web entered FATAL state, too many start retries too quickly\n",
  );
  assert.equal(await service.releaseNotice("box-1", "Bearer wrong", { reason: "idle" }), "unauthorized");
  assert.equal(await service.releaseNotice("box-2", "Bearer wrong", { reason: "idle" }), "unauthorized");
  assert.equal(await service.releaseNotice("box-2", "Bearer ok", { reason: "idle" }), "not_found");

  const saved = await service.releaseNotice("box-1", "Bearer ok", { reason: "idle" });
  assert.ok(typeof saved === "object");
  const report = await text((await files.open(saved.report.id))!.stream);
  assert.ok(report.includes("ERROR password=[redacted] secret_key=[redacted] failed"), report);
  assert.ok(report.startsWith("# Session report: Speed up the directory page (box): idle"), report);
  const problems = report.split("\n").filter((line) => line.startsWith("- **"));
  assert.deepEqual(
    problems.map((line) => line.slice(4, line.indexOf("**", 4))),
    ["crash", "crash", "agent command failed", "error", "error"],
    report,
  );
  assert.ok(problems[2]!.includes("execute exit 1 (Running tests): npm test"), report);
  assert.ok(report.includes("  Cannot find module 'he'") && report.includes("  2 failing"), report);
  assert.ok(report.includes("- `qm/agent-commands.jsonl`"), report);
  assert.ok(saved.logs);
  assert.equal(await sweep(), 0);

  assert.ok(await service.beforeRetire(requested as SandboxResource));

  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const session = await sessions.getOrCreateByThread(`web:${randomUUID()}`, "channel", owner);
  await sessions.updateTitle(session.id, "Fix the page");
  const call = (callId: string, sandbox_id: string) => ({
    kind: "ToolCall",
    tool: "execute",
    callId,
    body: { command: "ls", sandbox_id },
  });
  await sessions.appendMany({ sessionId: session.id }, [
    call("c1", "box-1"),
    { kind: "ToolResult", callId: "c1", text: "nope\n[exit 2]", body: { code: 2, timedOut: false } },
    call("c2", "box-9"),
  ] as never);
  const calls = await sessions.toolCallsOnComputer(owner, "box-1", Date.now() - 60_000);
  assert.deepEqual(
    calls.map(({ title, tool, command, code, result }) => ({ title, tool, command, code, result })),
    [{ title: "Fix the page", tool: "execute", command: "ls", code: 2, result: "nope\n[exit 2]" }],
  );
  assert.equal(await service.beforeRetire({ ...requested, backend: "plain" } as SandboxResource), undefined);
});

test("an admin lists the org's archives saved since a time, across owners, pages and retention changes", async () => {
  const before = archives(30);
  const { service, sweep } = archives(365, before);
  const save = (svc: typeof service, ownerScopeId: typeof owner, createdBy: string, logs: boolean) =>
    svc.save({
      ownerScopeId,
      createdBy,
      body: {
        archiveId: randomUUID(),
        report: "# Session report",
        ...(logs ? { logs: Buffer.from("tarball").toString("base64") } : {}),
      },
    });
  const dm = scopeId("personal", "U2");
  clock = Date.now();
  const early = await save(before.service, owner, "U1", true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const since = Date.now();
  const fromChannel = await save(before.service, owner, "U1", true);
  const fromDm = await save(service, dm, "U2", false);

  const mine = (page: Awaited<ReturnType<typeof service.listSince>>) =>
    page.archives.filter((a) => [early, fromChannel, fromDm].some((s) => s.report.id === a.report.id));
  const all = await service.listSince(since, { limit: 500 });
  assert.deepEqual(
    mine(all).map((a) => ({ scope: a.ownerScopeId, by: a.createdBy, report: a.report.id, logs: a.logs?.id })),
    [
      { scope: owner, by: "U1", report: fromChannel.report.id, logs: fromChannel.logs!.id },
      { scope: dm, by: "U2", report: fromDm.report.id, logs: undefined },
    ],
  );
  assert.ok(mine(all).every((a) => a.report.url?.startsWith("https://qm.example/") && a.createdAt >= since));
  assert.equal(mine(await service.listSince(since - 60_000, { limit: 500 })).length, 3);

  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await service.listSince(since, { limit: 1, ...(cursor ? { cursor } : {}) });
    seen.push(...mine(page).map((a) => a.report.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, [fromChannel.report.id, fromDm.report.id]);

  clock = Date.now() + 366 * 86_400_000;
  await sweep();
  assert.deepEqual(mine(await service.listSince(0, { limit: 500 })), []);
});
