import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeployStore, deploymentSecrets, type PublishedApp } from "../src/deploy/deploy-store.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { sealedMap } from "../src/persistence/sealed-map.ts";
import { testDeployBackings } from "./support/test-database.ts";
import { scopeId } from "../src/types.ts";

test("published app env and gateway headers are stored encrypted, read back plain, and legacy rows are resealed", async () => {
  const backings = testDeployBackings({ git: { repoRoot: mkdtempSync(join(tmpdir(), "deploy-secrets-")) } });
  const sealed = sealedMap(backings.deployments, deriveConnectorKey("k", "deploy-secrets"), deploymentSecrets);
  const store = createDeployStore({ ...backings, deployments: sealed });
  const stored = async (id: string) =>
    JSON.stringify((await backings.pg.q("SELECT json FROM deployments WHERE id = $1", [id]))[0]!.json);
  const d = await store.create({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    name: "notes",
    entrypoint: "node s.js",
    snapshotDir: "/snap",
    env: { API_KEY: "sk-plain-env" },
  });
  await store.setEndpoint(d.id, { host: "h", port: 1, proxyHeaders: { "x-app-token": "gw-plain-token" } });
  assert.doesNotMatch(await stored(d.id), /sk-plain-env|gw-plain-token/);
  const read = (await store.getByName("notes"))!;
  assert.deepEqual(read.versions[0]!.env, { API_KEY: "sk-plain-env" });
  assert.deepEqual(read.endpoint?.proxyHeaders, { "x-app-token": "gw-plain-token" });

  const legacy: PublishedApp = { ...(await backings.deployments.get(d.id))!, endpoint: null };
  legacy.versions[0]!.env = { API_KEY: "sk-legacy" };
  await backings.deployments.put(d.id, legacy);
  assert.deepEqual((await store.get(d.id))!.versions[0]!.env, { API_KEY: "sk-legacy" });
  await sealed.reseal();
  assert.doesNotMatch(await stored(d.id), /sk-legacy/);
  assert.deepEqual((await store.get(d.id))!.versions[0]!.env, { API_KEY: "sk-legacy" });
});
