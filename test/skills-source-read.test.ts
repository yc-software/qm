import "./support/auto-fake-sprites.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import type { TurnRequest } from "../src/types.ts";
import { personalScope } from "../src/types.ts";

async function fixture(t: TestContext) {
  const built = buildApp(testConfig({ securityScreen: "off" }));
  await built.deploymentLayerReady();
  for (const actor of ["U1", "U2"]) {
    const computer = await built.sandboxResources.create(actor, personalScope(actor), "sprites", "default");
    await built.sandboxResources.setDefault(actor, personalScope(actor), computer.id);
  }
  t.after(() => (built.scheduler.stop(), built.runtime.stop()));
  let provisions = 0;
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = async (...args) => (provisions++, provision(...args));
  const turn = async (text: string, actor = "U1", conversation?: TurnRequest["conversation"]) => {
    const result = await built.app.turn({
      surface: "test",
      origin: { kind: "human" },
      actor: { externalId: actor, type: "internal" },
      conversation: conversation ?? { kind: "dm", threadRef: `dm:${actor}:skill-source` },
      text,
    } as TurnRequest);
    assert.equal(result.status, "ok", JSON.stringify(result));
    return result.reply ?? "";
  };
  const publish = async (scopeId: string, body: string, packId?: string, name = "source-helper") => {
    const skill = await built.skills.create({
      scopeId,
      createdBy: "U1",
      ...(packId ? { pack: { packId, commit: "c", upstreamName: name } } : {}),
      manifest: {
        name,
        description: "source test",
        body,
        requiredCapabilities: [],
        files: [{ path: "references/example.txt", content: "PUBLISHED_ASSET" }],
      },
    });
    await built.skills.review(skill.id, "reviewer", []);
    await built.skills.publish(skill.id);
    return skill;
  };
  return { ...built, turn, publish, provisions: () => provisions };
}

test("published skill sources and assets read without a sandbox, respecting scope and archive", async (t) => {
  const b = await fixture(t);
  const skill = await b.publish(personalScope("U1"), "PUBLISHED_BODY");
  assert.match(await b.turn("!sysprompt"), /^- source-helper — /m);
  assert.match(
    await b.turn("!skill source-helper"),
    /^\/.+\/\.agent-skills\/\w+\/[a-f0-9]{16}\/source-helper\nPUBLISHED_BODY$/,
  );
  assert.match(await b.turn("!skill source-helper references/example.txt"), /\nPUBLISHED_ASSET$/);
  assert.equal(await b.turn("!skill-run source-helper cat {dir}/references/example.txt"), "PUBLISHED_ASSET");
  await b.config.setSharingPosture("org:default-org", "open");
  const members = ["U1", "U2"].map((principalId) => ({ channelId: "C1", principalId }));
  await b.directory.replaceChannels([{ channelId: "C1", name: "C1", isPrivate: false }], members);
  const ch = await b.sandboxResources.create("U1", "channel:C1", "sprites", "ch");
  await b.sandboxResources.setDefault("U1", "channel:C1", ch.id);
  const audience = ["U1", "U2"].map((externalId) => ({ externalId, type: "internal" as const }));
  const t1 = { kind: "channel" as const, channelRef: "C1", threadRef: "ch:C1:t1", audience, publishMembers: audience };
  const chDir = (await b.turn("!skill source-helper", "U1", t1)).split("\n")[0]!;
  await b.turn("!run echo hi", "U2", { ...t1, threadRef: "ch:C1:t2" });
  assert.equal(await b.turn(`!run cat ${chDir}/references/example.txt`, "U1", t1), "PUBLISHED_ASSET");
  assert.match(await b.turn("!skill source-helper", "U2"), /no skill file/);
  await b.skills.archive(skill.id);
  assert.match(await b.turn("!skill source-helper"), /no skill file/);
  assert.match(await b.turn(`!run cat ${chDir}/references/example.txt`, "U1", t1), /No such file/);
  assert.equal(b.provisions(), 7);
});

test("a body-only skill loads without any sandbox work", async (t) => {
  const b = await fixture(t);
  const skill = await b.skills.create({
    scopeId: personalScope("U1"),
    createdBy: "U1",
    manifest: { name: "notes-only", description: "text only", body: "JUST_TEXT", requiredCapabilities: [] },
  });
  await b.skills.review(skill.id, "reviewer", []);
  await b.skills.publish(skill.id);
  assert.equal(await b.turn("!skill notes-only"), "JUST_TEXT");
  assert.equal(await b.turn("!run echo hi"), "hi");
  assert.equal(b.provisions(), 1);
});

test("published skill loads reject invalid and control paths without provisioning", async (t) => {
  const b = await fixture(t);
  await b.publish(personalScope("U1"), "PUBLISHED_BODY");
  for (const [name, path] of [
    ["missing", "SKILL.md"],
    ["source-helper", "../SKILL.md"],
    ["source-helper", ".tree"],
    ["..", "SKILL.md"],
    ["source-helper", "/SKILL.md"],
    ["source-helper", "./SKILL.md"],
    ["source-helper", "references/../../secret"],
    ["source-helper", "%2e%2e/secret"],
  ])
    assert.match(await b.turn(`!skill ${name} ${path}`), /no skill file/, `${name}/${path}`);
  assert.equal(b.provisions(), 0);
});

test("published source follows scope shadowing and preserves sandbox-authored working copies", async (t) => {
  const b = await fixture(t);
  await b.publish("org:default-org", "ORG_BODY");
  const personal = await b.publish(personalScope("U1"), "PERSONAL_BODY");
  assert.match(await b.turn("!skill source-helper"), /\nPERSONAL_BODY$/);
  await b.turn("!write skills/source-helper/SKILL.md LOCAL_EDIT");
  assert.match(await b.turn("!skill source-helper"), /\nPERSONAL_BODY$/);
  assert.equal(await b.turn("!read skills/source-helper/SKILL.md"), "LOCAL_EDIT");
  await b.skills.archive(personal.id);
  assert.match(await b.turn("!skill source-helper"), /\nORG_BODY$/);
});

test("a body read avoids sandbox work and a file request materializes that skill under the skills root", async () => {
  const { createTurnSandboxes } = await import("../src/core/orchestrator/sandboxes.ts");
  const { SandboxAccessError } = await import("../src/sandbox/sandbox-resources.ts");
  type TurnSandboxContext = import("../src/core/orchestrator/sandboxes.ts").TurnSandboxContext;
  type SkillResolution = import("../src/skills/skill-store.ts").SkillResolution;
  const files = new Map<string, string>();
  let provisions = 0;
  const sandboxIds: Array<string | undefined> = [];
  let resolution = {
    skill: {
      id: "s",
      version: 1,
      scopeId: personalScope("U1"),
      manifest: {
        name: "source-helper",
        body: "BODY",
        files: [{ path: "references/example.txt", content: "v1" }],
      },
    },
    shadowed: [],
  } as unknown as SkillResolution;
  const unrelated = structuredClone(resolution);
  unrelated.skill!.id = "other";
  unrelated.skill!.manifest.name = "unrelated";
  unrelated.skill!.pack = { packId: "other-pack", commit: "c", upstreamName: "unrelated" };
  const visible = [resolution, unrelated];
  const handle = { id: "box", rootDir: "/workspace" };
  const turn = createTurnSandboxes({
    deps: {
      skills: { recordUse: async () => {} },
      sandboxResources: {
        resolve: async () => ({ id: "box", ownerScopeId: personalScope("U1") }),
        access: async (_actor: string, id: string) => {
          if (id !== "resource-1" && id !== "box") throw new SandboxAccessError("sandbox not found");
          return { id, ownerScopeId: personalScope("U1") };
        },
      },
      sandbox: {
        provision: async (_owner: unknown, options?: { sandboxId?: string }) => {
          sandboxIds.push(options?.sandboxId);
          provisions++;
          return { ...handle, id: options?.sandboxId ?? handle.id };
        },
        listDir: async () => [],
        removeDir: async () => {},
        readFile: async (_handle: unknown, path: string) => files.get(path) ?? null,
        writeFile: async (_handle: unknown, path: string, content: string) => void files.set(path, content),
      },
    },
    input: { origin: { kind: "human" } },
    actor: { id: "U1" },
    session: { id: "s" },
    resolution: { writableScopeId: personalScope("U1"), readOnlyScopeIds: [] },
    scopeId: personalScope("U1"),
    memoryScopeId: personalScope("U1"),
    turnSessionKey: "s",
    connectorEnv: {},
    visibleSkillsForTurn: async () => visible,
    perf: { credsMs: 0 },
  } as unknown as TurnSandboxContext);
  const bodyOnly = structuredClone(unrelated);
  bodyOnly.skill!.id = "body-only";
  bodyOnly.skill!.manifest.name = "body-only";
  bodyOnly.skill!.manifest.files = [];
  delete bodyOnly.skill!.pack;
  visible.push(bodyOnly);
  assert.deepEqual(await turn.useSkill("body-only", "SKILL.md"), {
    content: "BODY",
    sourceScopeId: personalScope("U1"),
  });
  await assert.rejects(turn.useSkill("source-helper", "SKILL.md", ""), /non-empty/);
  await assert.rejects(turn.useSkill("source-helper", "SKILL.md", "missing"), /sandbox not found/);
  assert.equal(provisions, 0);
  await turn.provision();
  assert.equal(provisions, 1);
  assert.equal(files.size, 0);
  resolution = structuredClone(resolution);
  resolution.skill!.manifest.files![0]!.content = "v2";
  visible[0] = resolution;
  const loaded = await turn.useSkill("source-helper", "references/example.txt");
  assert.equal(loaded.content, "v2");
  assert.match(loaded.dir!, /^\/workspace\/\.agent-skills\/s\/[a-f0-9]{16}\/source-helper$/);
  const root = loaded.dir!.slice("/workspace/".length, -"/source-helper".length);
  assert.equal(provisions, 1);
  assert.equal(files.get(`${root}/source-helper/references/example.txt`), "v2");
  files.set(`${root}/source-helper/references/example.txt`, "local edit");
  assert.equal((await turn.useSkill("source-helper", "SKILL.md")).dir, loaded.dir);
  assert.equal(files.get(`${root}/source-helper/references/example.txt`), "local edit");
  await turn.useSkill("source-helper", "SKILL.md", "box");
  assert.equal(files.get(`${root}/source-helper/references/example.txt`), "local edit");
  resolution.skill!.pack = { packId: "pack", commit: "c", upstreamName: "source-helper" };
  resolution.screenedBundles = [
    { packId: "pack", commit: "c", hash: "pack-hash", files: [{ path: "lib.txt", content: "PACK_RESOURCE" }] },
  ];
  const beforeResource = new Map(files);
  await turn.provisionResource("resource-1");
  assert.deepEqual(files, beforeResource);
  const onResource = await turn.useSkill("source-helper", "SKILL.md", "resource-1");
  assert.equal(onResource.dir, loaded.dir);
  assert.equal(onResource.packDir, `/workspace/${root}/.packs/pack`);
  assert.deepEqual(sandboxIds, ["box", "box", "resource-1"]);
  assert.equal(files.get(`${root}/.packs/pack/lib.txt`), "PACK_RESOURCE");
  assert.equal(
    [...files.keys()].some((path) => path.includes("/unrelated/")),
    false,
  );
});

test("pack assets run from the skills root and stay across turns", async (t) => {
  const { computeBundleHash } = await import("../src/skills/skill-bundle-store.ts");
  const b = await fixture(t);
  const skill = await b.publish(personalScope("U1"), "PACK_BODY", "source-pack");
  const files = [{ path: "example.sh", content: "printf PACK_ASSET" }];
  await b.skillBundles.put({ packId: "source-pack", commit: "c", files, hash: computeBundleHash(files) });
  assert.match(await b.turn("!skill source-helper"), /\.agent-skills\/\w+\/[a-f0-9]{16}\/\.packs\/source-pack/);
  assert.equal(b.provisions(), 1);
  assert.equal(await b.turn("!skill-run source-helper sh {dir}/../.packs/source-pack/example.sh"), "PACK_ASSET");
  assert.equal(await b.turn("!run find . -name example.sh | wc -l | tr -d ' '"), "1");
  await b.skills.archive(skill.id);
  assert.match(await b.turn("!skill source-helper"), /no skill file/);
});
