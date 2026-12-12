import { test } from "node:test";
import assert from "node:assert/strict";
import { canReshare, createControlService as createRefusingControlService } from "../src/api/control-service.ts";
import { AdminError } from "../src/admin/admin-service.ts";
import type { App } from "../src/api/app.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import type { Grant, ScopeId } from "../src/types.ts";
import { parseScopeId, scopeId, personalScope } from "../src/types.ts";
import type { ArtifactHome, ArtifactType } from "../src/api/artifact-share.ts";
import type { RecipientResolution } from "../src/directory/directory-store.ts";
import { shareArtifact as shareRoute } from "../src/api/routes/surface.ts";
import { changeShares, readShares } from "../src/api/routes/sharing.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import { createSkillStore, type Skill } from "../src/skills/skill-store.ts";
import { sleep } from "../src/util/async.ts";
import { splitToScope, sharedSkillRefused } from "../src/api/artifact-share.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { type FileArtifactStore } from "../src/files/file-artifact-store.ts";
import { createMemoryDurableByteStore } from "../src/files/durable-byte-store.ts";
import type { ManagesArtifactHome } from "../src/resolution/scope-membership.ts";
import { createPostgresFileArtifactStore } from "../src/files/postgres-file-artifact-store.ts";
import { testDatabaseUrl, testAdvisoryLock, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { allGrants } from "./support/acl-grants.ts";
import { signOffs } from "./support/signed-off-action.ts";
import { liveRunClaims, liveRunStore } from "./support/live-run.ts";
import type { PendingApprovalRecord } from "../src/types.ts";
import type { Tenant } from "../src/tenants/context.ts";
import { testTenant } from "./support/test-tenant.ts";

const ORG = "default-org";

const approved = async () => true;

function createControlService(app: App) {
  const control = createRefusingControlService(app);
  const shareArtifact: typeof control.shareArtifact = (req, claims, signOff = approved) =>
    control.shareArtifact(req, claims, signOff);
  return Object.assign(Object.create(control), { shareArtifact }) as typeof control;
}

interface FakeState {
  artifacts: Record<string, ArtifactHome & { type: ArtifactType }>;
  scopesByPrincipal: Record<string, ScopeId[]>;
  moves: Array<{ type: ArtifactType; id: string; toScope: ScopeId; movedBy: string }>;
  promotes: Array<{ id: string; targetScopeId: ScopeId; actorId: string }>;
  admins: Set<string>;
  recipients: Record<string, RecipientResolution>;
  privateChannels: Set<string>;
  acl: ReturnType<typeof createAclStore>;
  aclDatabaseUrl: string;
  files: FileArtifactStore;
}

function fakeManages(state: FakeState): ManagesArtifactHome {
  return async (homeScopeId, createdBy, principalId) => {
    if (!principalId) return false;
    const { kind, ref } = parseScopeId(homeScopeId);
    const memberManaged = kind === "group" || (kind === "channel" && state.privateChannels.has(ref));
    if (memberManaged && (state.scopesByPrincipal[principalId] ?? []).includes(homeScopeId)) return true;
    if (kind === "team") return (state.scopesByPrincipal[principalId] ?? []).includes(homeScopeId);
    if (createdBy !== principalId) return false;
    if (kind === "personal") return ref === principalId;
    if (kind === "channel") return !state.privateChannels.has(ref);
    return false;
  };
}

function authorOfGrant(state: FakeState, ownerScopeId: ScopeId, ref: string): string | undefined {
  const { kind } = parseScopeId(ownerScopeId);
  if (kind !== "channel" && kind !== "group") return undefined;
  return Object.values(state.artifacts).find((a) => a.ownerScopeId === ownerScopeId && a.grantRef === ref)?.createdBy;
}

async function grantPermission(state: FakeState, ownerScopeId: ScopeId, ref: string, principalId: string) {
  const mine = state.scopesByPrincipal[principalId] ?? [scopeId("personal", principalId)];
  const held = (await state.acl.grantsFor(testTenant, ownerScopeId, ref)).filter((g) =>
    mine.includes(g.granteeScopeId),
  );
  if (held.some((g) => g.permission === "write")) return "write";
  return held.length ? "read" : null;
}

function fakeApp(state: FakeState): App {
  return {
    async getArtifactHome(type: ArtifactType, idOrName: string) {
      return state.artifacts[`${type}:${idOrName}`] ?? null;
    },
    async channelName() {
      return undefined;
    },
    async roomAudience(claims: CapabilityClaims) {
      return { internalRoom: claims.internalAudience === true, members: claims.members ?? [] };
    },
    async belongsToScope(principalId: string, scope: ScopeId) {
      if (parseScopeId(scope).kind === "org") return true;
      if (scope === scopeId("personal", principalId)) return true;
      const mine = state.scopesByPrincipal[principalId] ?? [scopeId("personal", principalId), scopeId("org", ORG)];
      return mine.includes(scope);
    },
    async authorizesAudienceScope(claims: CapabilityClaims, scope: ScopeId) {
      if (parseScopeId(scope).kind === "org") return true;
      if (scope === scopeId("personal", claims.actorId)) return true;
      const mine = state.scopesByPrincipal[claims.actorId] ?? [
        scopeId("personal", claims.actorId),
        scopeId("org", ORG),
      ];
      return mine.includes(scope);
    },
    canManageArtifactHome(homeScopeId: ScopeId, createdBy: string, principalId: string) {
      return fakeManages(state)(homeScopeId, createdBy, principalId);
    },
    async getCron(id: string) {
      const home = state.artifacts[`cron:${id}`];
      return home ? { id, owner: home.createdBy, createdBy: home.createdBy, ownerScopeId: home.ownerScopeId } : null;
    },
    samePerson: async (a: string, b: string) => a === b,
    isCurrentSharedScopeMember: async () => false,
    artifactGrantPermission: (ownerScopeId: ScopeId, ref: string, principalId: string) =>
      grantPermission(state, ownerScopeId, ref, principalId),
    async canManageApp(id: string, caller: CapabilityClaims) {
      const home = state.artifacts[`deploy:${id}`]!;
      if (state.admins.has(caller.actorId)) return true;
      return (await grantPermission(state, home.ownerScopeId, home.grantRef, caller.actorId)) === "write";
    },
    membershipControlsScope: async () => false,
    managesScope: async () => false,
    async grantees(t: Tenant, ownerScopeId: ScopeId, ref: string) {
      return (await state.acl.grantsFor(t, ownerScopeId, ref)).map((g) => ({
        scope: g.granteeScopeId,
        permission: g.permission,
      }));
    },
    async grant(t: Tenant, g: Grant) {
      await state.acl.grant(t, g, authorOfGrant(state, g.ownerScopeId, g.ref));
    },
    async revokeGrant(t: Tenant, ownerScopeId: ScopeId, ref: string, granteeScopeId: ScopeId, revokedBy: string) {
      await state.acl.revoke(t, ownerScopeId, ref, granteeScopeId, revokedBy, authorOfGrant(state, ownerScopeId, ref));
    },
    async moveArtifactHome(_tenant: Tenant, type: ArtifactType, id: string, toScope: ScopeId, movedBy: string) {
      if (type !== "skill" && type !== "deploy")
        throw new Error(`moving a ${type}'s home isn't supported — share it instead (add a grant)`);
      state.moves.push({ type, id, toScope, movedBy });
    },
    async promoteSkill(id: string, targetScopeId: ScopeId, actorId: string, personAuthority: boolean) {
      if (personAuthority !== true)
        throw new AdminError(403, "promoting a skill org-wide takes a person's own authority");
      if (!state.admins.has(actorId)) throw new AdminError(403, "only an org admin can promote a skill org-wide");
      state.promotes.push({ id, targetScopeId, actorId });
      return { id: `org-${id}` } as never;
    },
    isOrgAdmin: async (actorId: string) => state.admins.has(actorId),
    administersScope: async (actorId: string) => state.admins.has(actorId),
    async resolveRecipient(query: string) {
      return state.recipients[query.toLowerCase()] ?? { kind: "none" };
    },
  } as unknown as App;
}

const cap = (actorId: string, scope?: ScopeId, personAuthority = true): CapabilityClaims =>
  ({
    actorId,
    scopeId: scope ?? scopeId("personal", actorId),
    audienceScopeId: scope ?? scopeId("personal", actorId),
    exp: 9_999_999_999,
    internalAudience: true,
    personAuthority,
  }) as CapabilityClaims;

function baseState(over: Partial<FakeState> = {}): FakeState {
  const files = createPostgresFileArtifactStore(testDatabaseUrl(), createMemoryDurableByteStore());
  const aclDatabaseUrl = testDatabaseUrl();
  const state: FakeState = {
    artifacts: {},
    scopesByPrincipal: {},
    moves: [],
    promotes: [],
    admins: new Set(),
    recipients: {},
    privateChannels: new Set(),
    files,
    aclDatabaseUrl,
    acl: createAclStore(createPostgresGrantStore(aclDatabaseUrl), {
      manages: (p, s, a) => manages(s, a ?? "", p),
      reshares: (p, s, ref) => canReshare(fakeApp(state), { actorId: p }, s, ref),
      resolveFiles: (refs) => files.resolveByIds(refs),
    }),
    ...over,
  };
  const manages = fakeManages(state);
  return state;
}

const grantsOf = (state: FakeState) => allGrants(state.aclDatabaseUrl);

async function ownerState(): Promise<FakeState> {
  const home = (type: ArtifactType, id: string): ArtifactHome & { type: ArtifactType } => ({
    type,
    id,
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    grantRef: type === "file" ? id : `${type === "deploy" ? "deployment" : type}:${id}`,
  });
  const state = baseState({
    artifacts: {
      "file:F1": home("file", "F1"),
      "skill:S1": home("skill", "S1"),
      "deploy:D1": home("deploy", "D1"),
      "cron:K1": home("cron", "K1"),
    },
    scopesByPrincipal: {
      U1: [scopeId("personal", "U1"), scopeId("org", ORG), scopeId("channel", "C1")],
      U2: [scopeId("personal", "U2"), scopeId("org", ORG)],
    },
    recipients: { carol: { kind: "one", member: { principalId: "U-carol", displayName: "Carol", type: "internal" } } },
  });
  await state.files.put({
    id: "F1",
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    name: "doc.md",
    path: "artifacts/F1/doc.md",
    mimetype: "text/markdown",
    data: Buffer.from("hello"),
    direction: "out",
  });
  return state;
}

test("share adds a grant for EVERY artifact type — one verb, one store, uniform across file/skill/deploy/cron", async () => {
  for (const type of ["file", "skill", "deploy", "cron"] as const) {
    const state = await ownerState();
    const svc = createControlService(fakeApp(state));
    const id = { file: "F1", skill: "S1", deploy: "D1", cron: "K1" }[type];
    const r = await svc.shareArtifact({ type, id, scope: scopeId("channel", "C1") }, cap("U1"));
    assert.ok(r.ok, `${type}: ${JSON.stringify(r)}`);
    assert.equal(r.verb, "share");
    const grants = await grantsOf(state);
    assert.equal(grants.length, 1, `${type}: exactly one grant`);
    const g = grants[0]!;
    assert.equal(g.ownerScopeId, scopeId("personal", "U1"), `${type}: home scope unchanged`);
    assert.equal(g.granteeScopeId, scopeId("channel", "C1"));
    assert.equal(g.grantedBy, "U1");
    assert.equal(g.permission, "read");
    const expectedPath = type === "file" ? id : `${type === "deploy" ? "deployment" : type}:${id}`;
    assert.equal(g.ref, expectedPath, `${type}: keyed on the artifact ID`);
  }
});

test("share resolves a teammate by name → a frictionless person grant (the person-follows model, §3)", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "file", id: "F1", recipient: "carol" }, cap("U1"));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.target.scope, scopeId("personal", "U-carol"));
  assert.equal(r.target.label, "Carol");
  assert.equal((await grantsOf(state))[0]!.granteeScopeId, scopeId("personal", "U-carol"));
});

test("a cron that posts to a channel stays one cron: sharing it with a person grants access, with no copy", async () => {
  const state = await ownerState();
  const app = fakeApp(state);
  const getCron = app.getCron.bind(app);
  app.getCron = async (id) => {
    const cron = await getCron(id);
    return cron && { ...cron, destination: { type: "slack", target: "C1", audienceScopeId: scopeId("channel", "C1") } };
  };
  app.shareCron = async () => assert.fail("a channel cron is not copied");
  const r = await createControlService(app).shareArtifact({ type: "cron", id: "K1", recipient: "carol" }, cap("U1"));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.copy, undefined);
  assert.deepEqual(
    (await grantsOf(state)).map((g) => [g.ref, g.granteeScopeId]),
    [["cron:K1", scopeId("personal", "U-carol")]],
  );
});

test("share into a scope you belong to is frictionless; permission:write is honored", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact(
    { type: "deploy", id: "D1", scope: scopeId("channel", "C1"), permission: "write" },
    cap("U1"),
  );
  assert.ok(r.ok);
  assert.equal(r.permission, "write");
  assert.equal((await grantsOf(state))[0]!.permission, "write");
});

test("move changes the home scope (skills); the creator is untouched; no grant is written", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact(
    { type: "skill", id: "S1", scope: scopeId("channel", "C1"), move: true },
    cap("U1"),
  );
  assert.ok(r.ok);
  assert.equal(r.verb, "move");
  assert.deepEqual(state.moves, [{ type: "skill", id: "S1", toScope: scopeId("channel", "C1"), movedBy: "U1" }]);
  assert.equal((await grantsOf(state)).length, 0, "a move adds no grant");
});

test("move into a teammate's personal scope is refused — a move re-homes only into a context you belong to", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "skill", id: "S1", recipient: "carol", move: true }, cap("U1"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
  assert.equal(state.moves.length, 0);
});

test("moving a DEPLOY to a teammate's personal scope is an ownership transfer, applied once its card is approved", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const req = { type: "deploy", id: "D1", recipient: "carol", move: true } as const;
  const card = await createRefusingControlService(fakeApp(state)).shareArtifact(req, cap("U1"));
  assert.equal(card.ok ? "" : card.code, "approval_required");
  assert.equal(state.moves.length, 0, "nothing moves before the card is approved");
  const r = await svc.shareArtifact({ type: "deploy", id: "D1", recipient: "carol", move: true }, cap("U1"));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.verb, "move");
  assert.deepEqual(state.moves, [{ type: "deploy", id: "D1", toScope: scopeId("personal", "U-carol"), movedBy: "U1" }]);
  assert.equal((await grantsOf(state)).length, 0, "a move adds no grant at this layer");
});

test("a deploy ownership transfer needs its owner's own authority", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact(
    { type: "deploy", id: "D1", recipient: "carol", move: true },
    cap("U1", undefined, false),
  );
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
  assert.equal(state.moves.length, 0);
});

test("moving a deploy into a channel you belong to re-homes it there (group ownership)", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact(
    { type: "deploy", id: "D1", scope: scopeId("channel", "C1"), move: true },
    cap("U1"),
  );
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.verb, "move");
  assert.deepEqual(state.moves, [{ type: "deploy", id: "D1", toScope: scopeId("channel", "C1"), movedBy: "U1" }]);
});

test("move is refused for a type whose home isn't movable (file) — directed to share", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "file", id: "F1", scope: scopeId("channel", "C1"), move: true }, cap("U1"));
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, "share_failed");
    assert.match(r.message, /isn't supported/);
  }
});

test("ceding a skill to the ORG is admin-gated — a non-admin share to org is forbidden, never a silent grant", async () => {
  const state = await ownerState();
  const svc = createRefusingControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "skill", id: "S1", scope: "org" }, cap("U1"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
  assert.equal((await grantsOf(state)).length, 0, "no grant is written for a refused org-skill cede");
});

test("an org admin CAN cede a skill to the org — share to org promotes once its card is approved", async () => {
  const state = await ownerState();
  state.admins.add("U1");
  const svc = createControlService(fakeApp(state));
  const card = await createRefusingControlService(fakeApp(state)).shareArtifact(
    { type: "skill", id: "S1", scope: "org" },
    cap("U1"),
  );
  assert.equal(card.ok ? "" : card.code, "approval_required");
  assert.deepEqual(state.promotes, []);
  const r = await svc.shareArtifact({ type: "skill", id: "S1", scope: "org" }, cap("U1"));
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.verb, "promote");
    assert.equal(r.id, "org-S1", "the promoted org record's id is returned, not the source's");
  }
  assert.deepEqual(state.promotes, [{ id: "S1", targetScopeId: scopeId("org", ORG), actorId: "U1" }]);
});

test("an org admin can promote a TEAMMATE'S skill org-wide — admin-ness, not ownership, is the authority", async () => {
  const state = await ownerState();
  state.admins.add("U9");
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "skill", id: "S1", scope: "org" }, cap("U9"));
  assert.equal(r.ok, true);
  assert.deepEqual(state.promotes, [{ id: "S1", targetScopeId: scopeId("org", ORG), actorId: "U9" }]);
});

test("a token without the person's authority cannot cede a skill to the org, even as an admin", async () => {
  const state = await ownerState();
  state.admins.add("U1");
  const svc = createRefusingControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "skill", id: "S1", scope: "org" }, cap("U1", undefined, false));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
  assert.equal(state.promotes.length, 0);
});

test("ceding a skill to the org via MOVE is also refused for a non-admin (admin gate, not a frictionless move)", async () => {
  const state = await ownerState();
  const svc = createRefusingControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "skill", id: "S1", scope: "org", move: true }, cap("U1"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
});

test("a non-member can't share into a scope they're not in (forbidden)", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "file", id: "F1", scope: scopeId("channel", "C9") }, cap("U1"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
  assert.equal((await grantsOf(state)).length, 0);
});

test("a non-owner without manage access cannot share a personal-homed artifact", async () => {
  const state = await ownerState();
  state.scopesByPrincipal["U2"] = [scopeId("personal", "U2"), scopeId("org", ORG), scopeId("channel", "C1")];
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "file", id: "F1", scope: scopeId("channel", "C1") }, cap("U2"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
});

test("manage access lets a teammate reshare any artifact type, but not move it or change the owner; view access cannot", async () => {
  for (const type of ["file", "skill", "deploy", "cron"] as const) {
    const state = await ownerState();
    state.scopesByPrincipal["U3"] = [scopeId("personal", "U3"), scopeId("org", ORG)];
    const svc = createControlService(fakeApp(state));
    state.artifacts["cron:KC"] = {
      type: "cron",
      id: "KC",
      ownerScopeId: scopeId("channel", "C1"),
      createdBy: "U1",
      grantRef: "cron:KC",
    };
    const id = { file: "F1", skill: "S1", deploy: "D1", cron: "KC" }[type];
    const owner = await svc.shareArtifact({ type, id, recipient: "carol", permission: "write" }, cap("U1"));
    assert.ok(owner.ok, JSON.stringify(owner));
    assert.ok((await svc.shareArtifact({ type, id, scope: scopeId("personal", "U3") }, cap("U1"))).ok);

    const editor = await svc.shareArtifact({ type, id, scope: scopeId("personal", "U2") }, cap("U-carol"));
    assert.ok(editor.ok, `${type}: ${JSON.stringify(editor)}`);
    const regrant = (await grantsOf(state)).find((g) => g.granteeScopeId === scopeId("personal", "U2"));
    assert.equal(regrant?.grantedBy, "U-carol");
    assert.equal(
      (await svc.shareArtifact({ type, id, scope: scopeId("personal", "U2"), permission: "none" }, cap("U-carol"))).ok,
      true,
    );
    const view = await svc.shareArtifact({ type, id, scope: scopeId("personal", "U2") }, cap("U3"));
    assert.equal(view.ok ? "" : view.code, "forbidden", `${type}: view access cannot reshare`);
    const ownerScope = state.artifacts[`${type}:${id}`]!.ownerScopeId;
    const demote = await svc.shareArtifact({ type, id, scope: ownerScope, permission: "none" }, cap("U-carol"));
    assert.equal(demote.ok ? "" : demote.code, "forbidden", `${type}: the owner's access is untouchable`);
    if (type !== "cron") {
      const move = await svc.shareArtifact({ type, id, scope: "org", move: true }, cap("U-carol"));
      assert.equal(move.ok ? "" : move.code, "forbidden", `${type}: only the owner moves it`);
    }
    if (type === "file" || type === "skill") {
      assert.equal((await svc.shareAccess(type, id, cap("U-carol"), testTenant)).ok, true);
      assert.equal((await svc.shareAccess(type, id, cap("U3"), testTenant)).ok, false);
    }
    assert.deepEqual(state.moves, []);
  }
});

test("an org admin can share a teammate's personal artifact without holding any grant on it", async () => {
  for (const type of ["file", "skill", "deploy", "cron"] as const) {
    const state = await ownerState();
    state.admins.add("U9");
    const svc = createControlService(fakeApp(state));
    state.artifacts["cron:KC"] = {
      type: "cron",
      id: "KC",
      ownerScopeId: scopeId("channel", "C1"),
      createdBy: "U1",
      grantRef: "cron:KC",
    };
    const id = { file: "F1", skill: "S1", deploy: "D1", cron: "KC" }[type];
    const r = await svc.shareArtifact({ type, id, scope: scopeId("personal", "U2") }, cap("U9"));
    assert.ok(r.ok, `${type}: ${JSON.stringify(r)}`);
    assert.equal((await grantsOf(state))[0]?.grantedBy, "U9");
    const owner = await svc.shareArtifact(
      { type, id, scope: state.artifacts[`${type}:${id}`]!.ownerScopeId, permission: "none" },
      cap("U9"),
    );
    assert.equal(owner.ok ? "" : owner.code, "forbidden", `${type}: an admin can't remove the owner either`);
  }
});

test("a member of a shared home (private channel/group) can share it even if they didn't create it (PR2 manage parity)", async () => {
  const state = await ownerState();
  state.privateChannels.add("C1");
  state.artifacts["skill:CS"] = {
    type: "skill",
    id: "CS",
    ownerScopeId: scopeId("channel", "C1"),
    createdBy: "U1",
    grantRef: "skill:CS",
  };
  state.scopesByPrincipal["U2"] = [
    scopeId("personal", "U2"),
    scopeId("org", ORG),
    scopeId("channel", "C1"),
    scopeId("group", "G9"),
  ];
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact(
    { type: "skill", id: "CS", scope: scopeId("group", "G9") },
    cap("U2", scopeId("channel", "C1")),
  );
  assert.ok(r.ok, JSON.stringify(r));
  const grants = await grantsOf(state);
  assert.equal(grants[0]!.granteeScopeId, scopeId("group", "G9"));
  assert.equal(grants[0]!.grantedBy, "U2", "the sharing member is recorded, not the creator");
});

test("a Slack bot's turn can't share a private channel's artifact it didn't create", async () => {
  const state = await ownerState();
  state.privateChannels.add("C1");
  state.artifacts["skill:CS"] = {
    type: "skill",
    id: "CS",
    ownerScopeId: scopeId("channel", "C1"),
    createdBy: "U1",
    grantRef: "skill:CS",
  };
  state.scopesByPrincipal["release-bot"] = [
    scopeId("personal", "release-bot"),
    scopeId("org", ORG),
    scopeId("channel", "C1"),
    scopeId("group", "G9"),
  ];
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact(
    { type: "skill", id: "CS", scope: scopeId("group", "G9") },
    { ...cap("release-bot", scopeId("channel", "C1")), botActor: true },
  );
  assert.equal(r.ok ? "" : r.code, "forbidden");
  assert.deepEqual(await grantsOf(state), []);
});

test("an author who LEFT a private channel can no longer share its artifact (parity with canManageSkill — membership, not authorship)", async () => {
  const state = await ownerState();
  state.privateChannels.add("C1");
  state.artifacts["skill:CS"] = {
    type: "skill",
    id: "CS",
    ownerScopeId: scopeId("channel", "C1"),
    createdBy: "U1",
    grantRef: "skill:CS",
  };
  state.scopesByPrincipal["U1"] = [scopeId("personal", "U1"), scopeId("org", ORG)];
  const svc = createRefusingControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "skill", id: "CS", scope: "org" }, cap("U1"));
  assert.equal(r.ok, false, "the ex-member author must not pass the manage check on a private channel");
  if (!r.ok) assert.equal(r.code, "forbidden");
  state.artifacts["deploy:PD"] = {
    type: "deploy",
    id: "PD",
    ownerScopeId: scopeId("channel", "C2"),
    createdBy: "U1",
    grantRef: "deployment:PD",
  };
  const pub = await svc.shareArtifact({ type: "deploy", id: "PD", scope: "org" }, cap("U1"), approved);
  assert.ok(pub.ok, "a public-channel author still manages via the owner door");
});

test("a PUBLIC-channel artifact's author can share it end to end — both authz gates agree (#986 regression)", async () => {
  const state = await ownerState();
  state.artifacts["cron:PK"] = {
    type: "cron",
    id: "PK",
    ownerScopeId: scopeId("channel", "C2"),
    createdBy: "U1",
    grantRef: "cron:PK",
  };
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "cron", id: "PK", scope: "org" }, cap("U1"));
  assert.ok(r.ok, `a public-channel author must share their own cron end to end: ${JSON.stringify(r)}`);
  const g = (await grantsOf(state)).find((x) => x.ref === "cron:PK");
  assert.ok(g, "the grant is actually persisted through the real acl guard");
  assert.equal(g!.granteeScopeId, scopeId("org", ORG));
  assert.equal(g!.grantedBy, "U1");
});

test("a non-owner non-member CANNOT share a PUBLIC-channel artifact — the author door is author-only", async () => {
  const state = await ownerState();
  state.artifacts["cron:PK"] = {
    type: "cron",
    id: "PK",
    ownerScopeId: scopeId("channel", "C2"),
    createdBy: "U1",
    grantRef: "cron:PK",
  };
  state.scopesByPrincipal["U2"] = [scopeId("personal", "U2"), scopeId("org", ORG), scopeId("channel", "C2")];
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "cron", id: "PK", scope: "org" }, cap("U2"));
  assert.equal(r.ok, false, "a non-author public-channel member must not share it");
  if (!r.ok) assert.equal(r.code, "forbidden");
  assert.equal(
    (await grantsOf(state)).find((x) => x.ref === "cron:PK"),
    undefined,
    "no grant is persisted",
  );
});

test("a non-member of a shared home cannot share it (membership-gated, not just creator-gated)", async () => {
  const state = await ownerState();
  state.artifacts["skill:CS"] = {
    type: "skill",
    id: "CS",
    ownerScopeId: scopeId("channel", "C1"),
    createdBy: "U1",
    grantRef: "skill:CS",
  };
  state.scopesByPrincipal["U3"] = [scopeId("personal", "U3"), scopeId("org", ORG)];
  const svc = createRefusingControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "skill", id: "CS", scope: "org" }, cap("U3"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
});

test("an unknown artifact is a not_found; a bad scope id is a bad_request; an unknown teammate is recipient_not_found", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const missing = await svc.shareArtifact({ type: "file", id: "ghost", scope: "org" }, cap("U1"));
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, "not_found");
    assert.match(missing.message, /GET \/v1\/files\/upload-client/);
  }
  const path = await svc.shareArtifact({ type: "file", id: "artifacts/F1/doc.md", scope: "org" }, cap("U1"));
  assert.equal(path.ok, false);
  if (!path.ok) assert.match(path.message, /GET \/v1\/files\/upload-client/);

  const badScope = await svc.shareArtifact({ type: "file", id: "F1", scope: "not-a-scope" }, cap("U1"));
  assert.equal(badScope.ok, false);
  if (!badScope.ok) assert.equal(badScope.code, "bad_request");

  const noOne = await svc.shareArtifact({ type: "file", id: "F1", recipient: "nobody" }, cap("U1"));
  assert.equal(noOne.ok, false);
  if (!noOne.ok) assert.equal(noOne.code, "recipient_not_found");
});

test("sharing a non-skill to the org is a plain visibility grant (org is everyone's floor — no review)", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "deploy", id: "D1", scope: "org" }, cap("U1"));
  assert.ok(r.ok);
  assert.equal(r.target.scope, scopeId("org", ORG));
  assert.equal((await grantsOf(state))[0]!.granteeScopeId, scopeId("org", ORG));
});

test("sharing into a TEAM the actor belongs to is frictionless (team is a my_scopes context, §3)", async () => {
  const state = await ownerState();
  state.scopesByPrincipal["U1"] = [scopeId("personal", "U1"), scopeId("org", ORG), scopeId("team", "T1")];
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "file", id: "F1", scope: scopeId("team", "T1") }, cap("U1"));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal((await grantsOf(state))[0]!.granteeScopeId, scopeId("team", "T1"));
});

test("sharing into a team the actor is NOT on is forbidden", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact({ type: "file", id: "F1", scope: scopeId("team", "T9") }, cap("U1"));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "forbidden");
});

test("a move records the acting principal in the audit, not the artifact's creator", async () => {
  const state = await ownerState();
  state.privateChannels.add("C1");
  state.artifacts["skill:CM"] = {
    type: "skill",
    id: "CM",
    ownerScopeId: scopeId("channel", "C1"),
    createdBy: "U1",
    grantRef: "skill:CM",
  };
  state.scopesByPrincipal["U2"] = [
    scopeId("personal", "U2"),
    scopeId("org", ORG),
    scopeId("channel", "C1"),
    scopeId("group", "G9"),
  ];
  const svc = createControlService(fakeApp(state));
  const r = await svc.shareArtifact(
    { type: "skill", id: "CM", scope: scopeId("group", "G9"), move: true },
    cap("U2", scopeId("channel", "C1")),
  );
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(state.moves[0]!.movedBy, "U2", "the mover is recorded, not the creator U1");
});

test("a token without the person's authority cannot MOVE a skill out of its shared home — the move-verb sibling of the shared-skill mutation guard", async () => {
  const state = await ownerState();
  state.privateChannels.add("C1");
  state.artifacts["skill:CM"] = {
    type: "skill",
    id: "CM",
    ownerScopeId: scopeId("channel", "C1"),
    createdBy: "U1",
    grantRef: "skill:CM",
  };
  state.scopesByPrincipal["U2"] = [
    scopeId("personal", "U2"),
    scopeId("org", ORG),
    scopeId("channel", "C1"),
    scopeId("group", "G9"),
  ];
  const svc = createControlService(fakeApp(state));

  const withoutAuthority = cap("U2", scopeId("personal", "U2"), false);
  const blocked = await svc.shareArtifact(
    { type: "skill", id: "CM", scope: scopeId("group", "G9"), move: true },
    withoutAuthority,
  );
  assert.equal(blocked.ok, false, "a token without the person's authority cannot move a shared skill out of its home");
  if (!blocked.ok) assert.equal(blocked.code, "forbidden");
  assert.equal(state.moves.length, 0, "nothing was re-homed");

  const moved = await svc.shareArtifact(
    { type: "skill", id: "CM", scope: scopeId("group", "G9"), move: true },
    cap("U2", scopeId("channel", "C1")),
  );
  assert.ok(moved.ok, JSON.stringify(moved));
  assert.equal(state.moves.length, 1, "a member's move with their own authority goes through");
});

test("a team member who didn't create a team-owned skill can share it onward; a token without their authority cannot move it out", async () => {
  const state = await ownerState();
  state.artifacts["skill:TS"] = {
    type: "skill",
    id: "TS",
    ownerScopeId: scopeId("team", "alpha"),
    createdBy: "U1",
    grantRef: "skill:TS",
  };
  state.scopesByPrincipal["U2"] = [
    scopeId("personal", "U2"),
    scopeId("org", ORG),
    scopeId("team", "alpha"),
    scopeId("channel", "C7"),
  ];
  state.scopesByPrincipal["U3"] = [scopeId("personal", "U3"), scopeId("org", ORG), scopeId("channel", "C7")];
  const svc = createControlService(fakeApp(state));

  const shared = await svc.shareArtifact(
    { type: "skill", id: "TS", scope: scopeId("channel", "C7"), permission: "write" },
    cap("U2"),
  );
  assert.ok(shared.ok, JSON.stringify(shared));
  assert.ok((await grantsOf(state)).some((g) => g.ref === "skill:TS" && g.granteeScopeId === scopeId("channel", "C7")));

  const channelEditor = await svc.shareArtifact(
    { type: "skill", id: "TS", scope: scopeId("personal", "U4") },
    cap("U3"),
  );
  assert.ok(channelEditor.ok, "a channel write grant makes its members editors who can share onward");
  const viewer = await svc.shareArtifact({ type: "skill", id: "TS", scope: scopeId("personal", "U5") }, cap("U4"));
  assert.equal(viewer.ok, false, "a non-member with view access cannot manage the team's skill");

  const withoutAuthority = await svc.shareArtifact(
    { type: "skill", id: "TS", scope: scopeId("personal", "U2"), move: true },
    cap("U2", scopeId("personal", "U2"), false),
  );
  assert.equal(withoutAuthority.ok, false, "a token without the person's authority cannot take a team skill out");
  assert.equal(state.moves.length, 0);
});

test("skill mutations without the person's authority are refused for team homes, like channel and group homes", () => {
  assert.equal(sharedSkillRefused(scopeId("team", "alpha"), {}), true);
  assert.equal(sharedSkillRefused(scopeId("team", "alpha"), { personAuthority: true }), false);
  assert.equal(sharedSkillRefused(scopeId("personal", "U1"), {}), false);
});

test("a token without the person's authority cannot MOVE a personal skill INTO a shared scope either — a move that authors a group-wide skill is guarded like create", async () => {
  const state = await ownerState();
  state.scopesByPrincipal["U1"] = [scopeId("personal", "U1"), scopeId("org", ORG), scopeId("channel", "C1")];
  const svc = createControlService(fakeApp(state));
  const withoutAuthority = cap("U1", scopeId("personal", "U1"), false);
  const blocked = await svc.shareArtifact(
    { type: "skill", id: "S1", scope: scopeId("channel", "C1"), move: true },
    withoutAuthority,
  );
  assert.equal(blocked.ok, false, "a token without the person's authority cannot move a skill into a shared home");
  if (!blocked.ok) assert.equal(blocked.code, "forbidden");
  assert.equal(state.moves.length, 0);

  const moved = await svc.shareArtifact(
    { type: "skill", id: "S1", scope: scopeId("channel", "C1"), move: true },
    cap("U1"),
  );
  assert.ok(moved.ok, JSON.stringify(moved));
  assert.equal(state.moves[0]!.toScope, scopeId("channel", "C1"));
});

function callShareRoute(state: FakeState, capability: CapabilityClaims | null, body: unknown, signOff = true) {
  const out: { status?: number; body?: any } = {};
  const res = {
    getHeader() {},
    writeHead(s: number) {
      out.status = s;
    },
    end(d?: string) {
      out.body = d ? JSON.parse(d) : undefined;
    },
  };
  const signedOff = signOffs({ getItems: async () => [] });
  const run = { actorId: capability?.actorId ?? "", sessionId: "dm:live", runId: `live:${capability?.actorId}` };
  const headers = capability && signOff ? signedOff.approve(run, { method: "POST", path: "/v1/share", body }) : {};
  const ctx = {
    res,
    method: "POST",
    url: new URL("http://localhost/v1/share"),
    req: { headers },
    deps: {
      control: createRefusingControlService(fakeApp(state)),
      runs: liveRunStore(),
      sessions: signedOff.sessions,
      approvals: testMap<PendingApprovalRecord>(),
    },
    body,
    capability: capability && { ...liveRunClaims(capability.actorId), sessionId: "dm:live", ...capability },
  } as unknown as ApiCtx;
  return shareRoute(ctx).then(() => out);
}

test("POST /v1/share: a single toScope (scope id) → 200 grant; a name → directory-resolved", async () => {
  const byScope = await callShareRoute(await ownerState(), cap("U1"), {
    type: "file",
    id: "F1",
    toScope: scopeId("channel", "C1"),
  });
  assert.equal(byScope.status, 200);
  assert.equal(byScope.body.verb, "share");
  assert.equal(byScope.body.target.scope, scopeId("channel", "C1"));

  const byName = await callShareRoute(await ownerState(), cap("U1"), { type: "file", id: "F1", toScope: "carol" });
  assert.equal(byName.status, 200);
  assert.equal(byName.body.target.label, "Carol");

  const state = await ownerState();
  const callBrowser = async (fn: (ctx: ApiCtx) => Promise<void>, body?: unknown) => {
    const out: { status?: number; body?: any } = {};
    const res = {
      getHeader() {},
      writeHead(s: number) {
        out.status = s;
      },
      end(d?: string) {
        out.body = d ? JSON.parse(d) : undefined;
      },
    };
    const app = fakeApp(state);
    await fn({
      res,
      app,
      method: body ? "POST" : "GET",
      url: new URL("http://localhost/v1/shares/file/F1"),
      params: { type: "file", id: "F1" },
      req: { headers: {} },
      tenant: testTenant,
      deps: { control: createControlService(app) },
      actor: { p: "U1", exp: 9_999_999_999 },
      body,
    } as unknown as ApiCtx);
    return out;
  };
  assert.equal((await callBrowser(readShares)).status, 200);
  const posted = await callBrowser(changeShares, { scope: scopeId("channel", "C1"), access: "view" });
  assert.equal(posted.status, 200);
  assert.equal(posted.body.target.scope, scopeId("channel", "C1"));
});

test("POST /v1/share: no capability → 403; bad type/missing fields → 400; non-admin org cede → 403", async () => {
  const state = await ownerState();
  assert.equal((await callShareRoute(state, null, { type: "file", id: "F1", toScope: "org" })).status, 403);
  assert.equal((await callShareRoute(state, cap("U1"), { type: "bogus", id: "F1", toScope: "org" })).status, 400);
  assert.equal((await callShareRoute(state, cap("U1"), { type: "file", toScope: "org" })).status, 400);
  assert.equal((await callShareRoute(state, cap("U1"), { type: "file", id: "F1" })).status, 400);
  assert.equal(
    (await callShareRoute(state, cap("U1"), { type: "skill", id: "S1", toScope: "org" }, false)).status,
    403,
    "non-admin org skill cede → forbidden (403)",
  );
  const deploy = { type: "deploy", id: "D1", toScope: "org" };
  const card = await callShareRoute(state, cap("U1"), deploy, false);
  assert.deepEqual(
    [card.status, card.body.error],
    [202, "approval_required"],
    "sharing an app raises an approval card",
  );
  assert.deepEqual(await grantsOf(state), []);
  assert.equal((await callShareRoute(state, cap("U1"), deploy)).status, 200, "the approved request applies");
  assert.equal((await grantsOf(state))[0]!.granteeScopeId, scopeId("org", ORG));
});

test("splitToScope: tool and route classify identically — a real scope id vs a name (incl. a colon name)", () => {
  assert.deepEqual(splitToScope("org"), { scope: "org" });
  assert.deepEqual(splitToScope("channel:C1"), { scope: "channel:C1" });
  assert.deepEqual(splitToScope(personalScope("U7")), { scope: personalScope("U7") });
  assert.deepEqual(
    splitToScope("not:valid"),
    { recipient: "not:valid" },
    "an invalid kind: prefix is a name, not a scope",
  );
  assert.deepEqual(splitToScope("Carol"), { recipient: "Carol" });
  assert.deepEqual(splitToScope("  Ann Lee  "), { recipient: "Ann Lee" }, "trimmed");
});

test("SkillStore.move changes the home scope in place; org move is refused (use promote)", async () => {
  const store = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
  const created = await store.create({
    scopeId: scopeId("personal", "U1"),
    manifest: { name: "tidy", description: "d", requiredCapabilities: [], body: "b" },
    createdBy: "U1",
  });
  const moved = await store.move(created.id, scopeId("channel", "C1"));
  assert.equal(moved.id, created.id, "same record id");
  assert.equal(moved.version, created.version, "version unchanged by a move");
  assert.equal(moved.createdBy, "U1", "creator is immutable");
  assert.equal(moved.scopeId, scopeId("channel", "C1"), "home scope changed");
  await assert.rejects(() => store.move(created.id, scopeId("org", ORG)), /admin-gated/);
});

test("SkillStore.move refuses a scope that already has a live skill of that name", async () => {
  const store = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
  const manifest = { name: "tidy", description: "d", requiredCapabilities: [], body: "b" };
  const resident = await store.create({ scopeId: scopeId("channel", "C1"), manifest, createdBy: "U2" });
  const incoming = await store.create({ scopeId: scopeId("personal", "U1"), manifest, createdBy: "U1" });
  await assert.rejects(() => store.move(incoming.id, scopeId("channel", "C1")), /already exists/);
  const inChannel = (await store.list()).filter((x) => x.scopeId === scopeId("channel", "C1"));
  assert.deepEqual(
    inChannel.map((x) => x.id),
    [resident.id],
  );
});

test("SkillStore.promote of two same-name skills at once leaves one org record", async () => {
  const backing = testMap<Skill>();
  const store = createSkillStore({
    advisoryLock: testAdvisoryLock(),
    backing: {
      ...backing,
      async all() {
        const rows = await backing.all();
        await sleep(50);
        return rows;
      },
      async select(query) {
        const rows = await backing.select(query);
        await sleep(50);
        return rows;
      },
    },
  });
  const sources: string[] = [];
  for (const user of ["U1", "U2"]) {
    const src = await store.create({
      scopeId: scopeId("personal", user),
      manifest: { name: "tidy", description: "d", requiredCapabilities: [], body: "b" },
      createdBy: user,
    });
    await store.review(src.id, "R1", []);
    await store.publish(src.id);
    sources.push(src.id);
  }
  const promoted = await Promise.all(sources.map((id) => store.promote(id, scopeId("org", ORG))));
  assert.deepEqual(
    promoted.map((p) => p.version).toSorted((a, b) => a - b),
    [1, 2],
  );
  const orgRecords = (await store.list()).filter((x) => x.scopeId === scopeId("org", ORG) && x.status === "published");
  assert.equal(orgRecords.length, 1);
});

test("SkillStore.promote supersedes a draft org record of the same name instead of adding a second", async () => {
  const store = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
  const manifest = { name: "tidy", description: "d", requiredCapabilities: [], body: "b" };
  const draft = await store.create({ scopeId: scopeId("org", ORG), manifest, createdBy: "U2" });
  const src = await store.create({ scopeId: scopeId("personal", "U1"), manifest, createdBy: "U1" });
  await store.review(src.id, "R1", []);
  await store.publish(src.id);
  const promoted = await store.promote(src.id, scopeId("org", ORG));
  const live = (await store.list()).filter((x) => x.scopeId === scopeId("org", ORG) && x.status !== "archived");
  assert.deepEqual(
    live.map((x) => [x.id, x.status]),
    [[draft.id, "published"]],
  );
  assert.equal(promoted.version, draft.version + 1);
});

test("SkillStore.promote supersedes an existing same-name org record instead of duplicating it", async () => {
  const store = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
  const src = await store.create({
    scopeId: scopeId("personal", "U1"),
    manifest: { name: "tidy", description: "d", requiredCapabilities: [], body: "b" },
    createdBy: "U1",
  });
  await store.review(src.id, "R1", []);
  await store.publish(src.id);
  const first = await store.promote(src.id, scopeId("org", ORG));
  const second = await store.promote(src.id, scopeId("org", ORG));
  assert.equal(second.id, first.id, "retry re-uses the org record");
  assert.equal(second.version, first.version + 1);
  const orgRecords = (await store.list()).filter((x) => x.scopeId === scopeId("org", ORG) && x.status === "published");
  assert.equal(orgRecords.length, 1);
});

test("shared-room, guest-room, and cross-scope tokens cannot inspect or share a personal file", async () => {
  const state = await ownerState();
  const svc = createControlService(fakeApp(state));
  const ch = scopeId("channel", "C1");
  const tokens: CapabilityClaims[] = [
    cap("U1", ch),
    { ...cap("U1", ch), internalAudience: false },
    {
      ...cap("U1"),
      audienceScopeId: undefined,
      destination: { type: "slack", target: "C1", audienceScopeId: ch },
    },
  ];
  for (const tok of tokens) {
    const access = await svc.shareAccess("file", "F1", tok, { id: "default" } as Tenant);
    assert.ok(!access.ok && access.code === "not_found");
    const shared = await svc.shareArtifact({ type: "file", id: "F1", scope: ch }, tok);
    assert.ok(!shared.ok && shared.code === "not_found");
  }
  assert.equal((await grantsOf(state)).length, 0);
});
