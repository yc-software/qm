import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { externalTools } from "../src/core/orchestrator/external-tools.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import { call, textOut } from "./support/agent-tools-fixtures.ts";
import { testMap } from "./support/test-database.ts";
import { testDeployService } from "./support/deploy-service.ts";
import { testTenant } from "./support/test-tenant.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createToolContext, type ToolContextDeps } from "../src/tools/primitives.ts";
import { scopeId } from "../src/types.ts";
import type { Sandbox, SandboxHandle } from "../src/sandbox/sandbox.ts";
import type { SandboxAccessPlan } from "../src/sandbox/sandbox-resources.ts";

const conversation = scopeId("channel", "C1");
const other = scopeId("channel", "C2");
const defaultBox: SandboxHandle = { id: "default", rootDir: "/workspace" };
const selectedBox: SandboxHandle = { id: "selected", rootDir: "/workspace" };

function plan(id: string, ownerScopeId: string, crossScope = false): SandboxAccessPlan {
  return {
    resource: { id, ownerScopeId, backingScopeId: `sandbox-${id}` },
    crossScope,
  } as unknown as SandboxAccessPlan;
}

function agent(opts: { access?: SandboxAccessPlan; extra?: Partial<ToolContextDeps> } = {}) {
  const disks = new Map<string, Map<string, string>>([
    ["default", new Map([["notes.md", "default copy"]])],
    [
      "selected",
      new Map([
        ["notes.md", "selected copy"],
        ["app/server.js", "listen()"],
      ]),
    ],
  ]);
  const deployed: Array<Record<string, unknown>> = [];
  let defaultProvisions = 0;
  const sandbox = {
    profile: { backend: "modal" },
    readFile: async (h: SandboxHandle, path: string) => disks.get(h.id)?.get(path) ?? null,
    readFileBytes: async (h: SandboxHandle, path: string) => {
      const v = disks.get(h.id)?.get(path);
      return v === undefined ? null : new TextEncoder().encode(v);
    },
    writeFile: async (h: SandboxHandle, path: string, data: string) => {
      disks.get(h.id)!.set(path, data);
    },
    listDir: async (h: SandboxHandle) => [...disks.get(h.id)!.keys()].filter((p) => p.startsWith("app/")),
  } as unknown as Sandbox;
  const ctx = createToolContext({
    tenant: testTenant,
    sandbox,
    provision: async () => {
      defaultProvisions += 1;
      return defaultBox;
    },
    sandboxResources: { resolve: async () => ({ id: "default" }) } as never,
    accessSandboxResource: async (id) => {
      if (!opts.access || opts.access.resource.id !== id) throw new Error(`sandbox not found: ${id}`);
      return opts.access;
    },
    provisionResource: async (input, authorize) => {
      authorize?.(input as SandboxAccessPlan);
      return selectedBox;
    },
    writableScopeId: conversation,
    readOnlyScopeIds: [],
    commandPolicy: () => ({ mode: "denylist", rules: [] }),
    authorizeCommand: () => false,
    grantedHandles: [],
    files: {} as never,
    acl: {} as never,
    deploy: {
      getApp: async () => ({ entrypoint: "node server.js" }),
      deployOrUpdate: async (input: Record<string, unknown>) => {
        deployed.push(input);
        return { id: "d1", name: "site", currentVersion: 2, createdInScope: input.createdInScope };
      },
      appGrantees: async () => [],
    } as never,
    createdBy: "U1",
    ...opts.extra,
  });
  return { ctx, disks, deployed, provisions: () => defaultProvisions };
}

test("a selected sandbox read never falls back to the default computer", async () => {
  const h = agent({ access: plan("sb1", conversation) });
  assert.deepEqual(await h.ctx.read("notes.md", undefined, "sb1"), {
    content: "selected copy",
    sourceScopeId: conversation,
  });
  await assert.rejects(h.ctx.read("notes.md", undefined, "missing"), /sandbox not found: missing/);
  await assert.rejects(h.ctx.read("notes.md", undefined, ""), /must name a sandbox/);
  assert.equal(h.provisions(), 0);
});

test("a selected write lands on that computer, not the conversation default", async () => {
  const h = agent({ access: plan("sb1", conversation) });
  await h.ctx.write("notes.md", "edited", "sb1");
  assert.equal(h.disks.get("selected")!.get("notes.md"), "edited");
  assert.equal(h.disks.get("default")!.get("notes.md"), "default copy");
  assert.equal(h.provisions(), 0);
});

test("another conversation's computer can be read but not written", async () => {
  const h = agent({ access: plan("sb2", other, true) });
  assert.equal((await h.ctx.read("notes.md", undefined, "sb2")).sourceScopeId, other);
  await assert.rejects(h.ctx.write("notes.md", "x", "sb2"), /owned by this conversation/);
  assert.equal(h.disks.get("selected")!.get("notes.md"), "selected copy");
});

test("an opted-in guest chat can create an owner-only app without deployment credentials", async () => {
  const h = agent({
    access: plan("sb1", conversation),
    extra: {
      allowGuestActions: async () => true,
      layerAuth: { credentialPaths: [], splitEnvTemplates: [{ TEST_KEY: "private" }] },
      inInternalRoom: async () => false,
      writableScopeId: scopeId("group", "guests:room"),
    },
  });
  const app = await h.ctx.publish({ dir: "app", name: "site", entrypoint: "node server.js", sandboxId: "sb1" });
  assert.equal(app.audience?.kind, "owner");
  assert.equal(h.deployed[0]?.stampEnv, undefined);
});

test("guest publish reviews the exact files before deploying without exposing other auto-pilot actions", async () => {
  const here = scopeId("group", "guests:room");
  let accept = false;
  const h = agent({
    access: plan("sb1", here),
    extra: {
      writableScopeId: here,
      allowGuestActions: async () => true,
      autoPilot: {
        store: testMap(),
        credentialHost: async () => undefined,
        ask: async (_system, prompt) => {
          assert.match(prompt, /listen\(\)/);
          return {
            answer: JSON.stringify(
              accept
                ? { verdict: "accept", findings: [] }
                : { verdict: "request-changes", findings: [{ why: "missing route" }] },
            ),
            model: "test",
          };
        },
      },
    },
  });
  const tools = externalTools(h.ctx, undefined, undefined, false, true);
  assert.equal(tools.autoPilot, undefined);
  const publish = () => tools.publish({ dir: "app", name: "site", entrypoint: "node server.js", sandboxId: "sb1" });
  await assert.rejects(publish(), /missing route/);
  assert.equal(h.deployed.length, 0);
  accept = true;
  await assert.rejects(publish(), /missing route/);
  h.disks.get("selected")!.set("app/server.js", "addRoute(); listen()");
  assert.equal((await publish()).name, "site");
  assert.equal(h.deployed.length, 1);
});

test("a review looks up the host of a git credential only when this turn may use that credential", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-origin-"));
  const sh = (command: string) => execFileSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" });
  const commit = "git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m";
  sh(`git init -q && ${commit} one && echo a > a && git add a && ${commit} two`);
  const looked: string[] = [];
  const { ctx } = agent({
    extra: {
      provision: async () => ({ id: "default", rootDir: dir }),
      sandbox: {
        run: async (_h: SandboxHandle, c: string) => ({ stdout: sh(c), stderr: "", code: 0 }),
        writeFile: async (h: SandboxHandle, path: string, data: string) => writeFileSync(join(h.rootDir, path), data),
      } as never,
      commandCredentials: [{ handle: "org-git" }],
      controlClaims: { scopeId: conversation, actorId: "U1", exp: 1 },
      memory: { read: async () => "" } as never,
      memoryScopeId: conversation,
      memoryAccess: { read: [conversation, "org:demo"] } as never,
      config: { captureSoulSnapshot: async () => null } as never,
      autoPilot: {
        store: testMap(),
        gitProxy: "https://core.test/git/",
        credentialHost: async (handle) => {
          looked.push(handle);
          return "gitlab.com";
        },
        ask: async () => ({
          answer: '{"verdict":"accept","findings":[],"label":"low-risk","reason":"ok"}',
          model: "test",
        }),
      },
    },
  });
  sh("git remote add origin https://core.test/git/other-org-key/g/sub/r.git");
  await assert.rejects(ctx.autoPilot!.review({ dir, base: "HEAD~1" }), /not available on this turn: other-org-key/);
  assert.deepEqual(looked, []);
  sh("git remote set-url origin https://core.test/git/org-git/g/sub/r.git");
  const { record } = await ctx.autoPilot!.review({ dir, base: "HEAD~1" });
  assert.partialDeepStrictEqual(record.subject, { repo: "gitlab.com/g/sub/r" });
  assert.deepEqual(looked, ["org-git"]);
  assert.deepEqual(record.tier, { decision: "low-risk", reason: "ok" });
  assert.deepEqual(readdirSync(dir), [".git", "a"]);
});

test("manage an app only from its guest chat as its owner", async () => {
  const { deploy } = testDeployService();
  const here = scopeId("group", "guests:room");
  const caller = (createdBy: string, writableScopeId = here) =>
    agent({
      access: plan("sb1", here),
      extra: { deploy, createdBy, writableScopeId, allowGuestActions: async () => true },
    }).ctx;
  const owner = caller("U1");
  const apps = createAgentTools({ current: owner }, { controlTools: true }).find((tool) => tool.name === "apps");
  const publish = { dir: "app", entrypoint: "node server.js", name: "site", sandboxId: "sb1" };
  await assert.rejects(owner.publish({ ...publish, name: undefined }), /app name/);
  const { id } = await owner.publish(publish);
  await assert.rejects(owner.publish(publish), /requires expected/);
  await assert.rejects(owner.publish({ ...publish, name: "other", expected: { id, version: 1 } }), /no app named/);
  assert.deepEqual(await owner.manageApp!("list"), [{ id, name: "site", currentVersion: 1, status: "running" }]);
  const { expected } = JSON.parse(textOut(await call(apps, { action: "get", id })));
  assert.equal(expected.id, id);
  assert.equal((await owner.publish({ ...publish, expected })).version, 2);
  for (const other of [caller("U2"), caller("U1", scopeId("group", "guests:other"))]) {
    assert.deepEqual(await other.manageApp!("list"), []);
    await assert.rejects(other.manageApp!("archive", id), /your own app/);
    await assert.rejects(other.publish({ ...publish, expected: { id, version: 2 } }), /your own app/);
  }
  assert.match(textOut(await call(apps, { action: "share", id, toScope: "org", move: true })), /Invalid arguments/);
  await call(apps, { action: "archive", id });
  assert.equal((await deploy.getApp(id))?.status, "archived");
  await call(apps, { action: "restore", id });
  assert.equal((await deploy.getApp(id))?.status, "running");
});

test("publish reads files from the selected sandbox while the app stays owned by its creator", async () => {
  const h = agent({ access: plan("sb2", other, true) });
  await h.ctx.publish({ dir: "app", entrypoint: "node server.js", name: "site", sandboxId: "sb2" });
  assert.equal(h.provisions(), 0);
  const [deploy] = h.deployed;
  assert.equal(deploy!.ownerScopeId, scopeId("personal", "U1"));
  assert.equal(deploy!.createdInScope, conversation);
  assert.deepEqual(
    (deploy!.files as Array<{ path: string }>).map((f) => f.path),
    ["server.js"],
  );
});

test("metadata-only publish needs no computer but still rejects an unknown sandbox", async () => {
  const h = agent();
  await h.ctx.publish({ name: "site", rollbackTo: 1 });
  assert.equal(h.provisions(), 0);
  await assert.rejects(h.ctx.publish({ name: "site", rollbackTo: 1, sandboxId: "missing" }), /sandbox not found/);
  assert.equal(h.deployed.length, 1);
});

test("an absolute path inside a computer's workspace reads and writes like its workspace path", async () => {
  const h = agent({ access: plan("sb1", conversation) });
  assert.equal((await h.ctx.read("/workspace/notes.md", undefined, "sb1")).content, "selected copy");
  assert.equal((await h.ctx.read("/workspace/./notes.md")).content, "default copy");
  await h.ctx.write("/workspace/notes.md", "edited", "sb1");
  assert.equal(h.disks.get("selected")!.get("notes.md"), "edited");
});

test("an absolute path outside the workspace reads nothing and says so", async () => {
  const h = agent({ access: plan("sb1", conversation) });
  for (const path of ["/elsewhere/notes.md", "/workspace/../etc/notes.md"])
    assert.deepEqual(await h.ctx.read(path, undefined, "sb1"), {
      content: null,
      sourceScopeId: null,
      outsideWorkspace: true,
    });
  assert.deepEqual(await h.ctx.read("/workspace/absent.md", undefined, "sb1"), { content: null, sourceScopeId: null });
  await assert.rejects(h.ctx.write("/etc/notes.md", "x", "sb1"), /not in the computer's workspace/);
  assert.equal(h.disks.get("selected")!.has("etc/notes.md"), false);
});

test("a computer that acts as its creator refuses command credentials", async () => {
  const access = plan("sb1", conversation);
  access.resource.actsAsCreator = true;
  const h = agent({ access, extra: { commandCredentials: [{ handle: "token", env: [] }] } });
  await assert.rejects(
    h.ctx.execute("true", { sandboxId: "sb1", credentials: ["token"] }),
    /already holds its creator's own credentials; run without credentials/,
  );
});
