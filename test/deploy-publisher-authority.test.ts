import { test } from "node:test";
import assert from "node:assert/strict";
import { testDeployService } from "./support/deploy-service.ts";
import { personalScope } from "../src/types.ts";
import { publisherAuthority } from "../src/api/publisher-authority.ts";
import { currentVersionOf } from "../src/deploy/deploy-store.ts";

const actor = "U1";
const home = personalScope(actor);
const version = { entrypoint: "node main.js", snapshotDir: "/unused" };
const app = { createdBy: actor, ownerScopeId: home, ...version };
const publisher = { createdBy: actor, signOff: async () => true };

test("only the publisher's private person-authority turn retains a loan through rollback", async () => {
  const { deploy, deployStore } = testDeployService();
  const { id } = await deployStore.create(app);
  assert.equal(
    await deploy.canManageApp(id, { actorId: actor, botActor: true }),
    false,
    "unmarked apps do not establish bot ownership",
  );
  const dm = {
    actorId: actor,
    scopeId: home,
    audienceScopeId: home,
    internalAudience: true,
    personAuthority: true,
    exp: Date.now() + 60000,
  };
  const rollback = async (claims: typeof dm) => {
    await deploy.setAppConnectors(id, ["slack.com"], publisher);
    await deploy.rollbackApp(id, 1, { actor, publisherAuthority: publisherAuthority(claims) });
    return (await deploy.getApp(id))?.connectors;
  };
  assert.deepEqual(await rollback(dm), ["slack.com"]);
  assert.equal(await rollback({ ...dm, personAuthority: false }), undefined);
  for (const scopeId of ["channel:C1", "group:G1"])
    assert.equal(await rollback({ ...dm, scopeId, audienceScopeId: scopeId }), undefined);
  await assert.rejects(
    deploy.pushGit(id, async () => assert.fail("must not receive a push"), actor, { botActor: true }),
    /not authorized/,
  );
});

test("a bot rollback revokes lending before applying even a previously trusted version", async () => {
  const { deploy, deployStore } = testDeployService({
    appEnv: async (d) => {
      assert.equal(d.connectors, undefined);
      assert.equal(
        d.appliedVersion,
        undefined,
        "a rollback to the same version must first re-establish runtime authority",
      );
      assert.equal(currentVersionOf(d)?.botActor, true);
      assert.equal(d.versions.find((v) => v.version === 2)?.botActor, undefined);
      return {};
    },
  });
  const { id } = await deployStore.create({ ...app, botActor: true });
  await deployStore.addVersion(id, version);
  await deployStore.setAppliedVersion(id, 2);
  await deploy.setAppConnectors(id, ["slack.com"], publisher);
  await deploy.rollbackApp(id, 2, { actor, botActor: true });
  assert.equal((await deployStore.get(id))!.appliedVersion, 2);
  await assert.rejects(deploy.setAppConnectors(id, ["slack.com"], publisher), /publisher/);
});
