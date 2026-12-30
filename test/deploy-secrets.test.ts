import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { deriveConnectorKey, encryptSecret } from "../src/connectors/connector-client-store.ts";
import { deployRecords, type SecretFields } from "../src/deploy/deploy-secrets.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { e2bDeploySecrets } from "../src/deploy/e2b-deploy-provider.ts";
import { flyConfigSecrets } from "../src/deploy/fly-deploy-provider.ts";
import { renderDeploySecrets } from "../src/deploy/render-deploy-provider.ts";
import { createPostgresMap } from "../src/persistence/durable-map.ts";
import { scopeId } from "../src/types.ts";
import { testDeployBackings } from "./support/test-database.ts";

const deploySecretKey = deriveConnectorKey(randomBytes(32), "deploy-secrets");
const seal = (value: string) => encryptSecret(value, deploySecretKey);

test("only marked deployments open, and header rotation preserves the stored format", async () => {
  const backing = testDeployBackings();
  const store = createDeployStore({ ...backing, deploySecretKey });
  const env = { SAMPLE: "v2:not:a:ciphertext", EMPTY: "" };
  const version = { entrypoint: "node app.js", snapshotDir: "/snap", env };
  const input = { ownerScopeId: scopeId("personal", "U1"), createdBy: "U1", name: "notes", ...version };
  const { id } = await store.create(input);
  const endpoint = { host: "app.invalid", port: 443, proxyHeaders: { sample: "header" } };
  await store.setEndpoint(id, endpoint);
  const legacy = (await backing.deployments.get(id))!;
  assert.deepEqual(legacy.versions[0]!.env, env);
  assert.deepEqual(legacy.endpoint, endpoint);
  assert.deepEqual(await store.get(id), legacy);
  const marked = {
    ...legacy,
    deploySecretsSealed: true,
    versions: [{ ...legacy.versions[0]!, env: { SAMPLE: seal(env.SAMPLE), EMPTY: seal("") } }],
    endpoint: { ...endpoint, proxyHeaders: { sample: seal("header") } },
  };
  await backing.deployments.put(id, marked);
  assert.deepEqual(await store.getByName("notes"), legacy);
  assert.deepEqual(await store.list(), [legacy]);
  assert.deepEqual(await store.versionOf(id, 1), legacy.versions[0]);
  await assert.rejects(store.create({ ...input, id }), /Cannot replace sealed/);
  await assert.rejects(store.addVersion(id, version), /Cannot replace sealed/);
  await assert.rejects(store.addVersionFromCommit(id, "other"), /Cannot replace sealed/);
  assert.deepEqual(await backing.deployments.get(id), marked);
  await store.setDisplayName(id, "Notes");
  const rotated = { ...endpoint, proxyHeaders: { sample: "changed" } };
  await store.setEndpoint(id, rotated);
  const raw = (await backing.deployments.get(id))!;
  assert.deepEqual(raw.versions, marked.versions);
  assert.notDeepEqual(raw.endpoint, rotated);
  assert.deepEqual(await store.get(id), { ...legacy, displayName: "Notes", endpoint: rotated });
  await backing.deployments.put(id, { ...marked, endpoint });
  await assert.rejects(store.get(id), /Unsupported deployment secret format/);
  await assert.rejects(store.setEndpoint(id, rotated), /Unsupported deployment secret format/);
  const invalid = { ...marked, deploySecretsSealed: false };
  await backing.deployments.put(id, invalid);
  await assert.rejects(store.get(id), /Cannot open sealed/);
});

test("provider reads open sealed fields but replacements cannot downgrade them", async () => {
  const { pg } = testDeployBackings();
  async function verify<T extends object>(table: string, fields: SecretFields<T>, value: T, encrypted: Partial<T>) {
    const raw = createPostgresMap<T>(pg, table);
    const reader = deployRecords(raw, deploySecretKey, fields);
    await reader.put("app", value);
    assert.deepEqual(await raw.get("app"), value);
    const marked = { ...value, ...encrypted, deploySecretsSealed: true };
    await raw.put("app", marked);
    assert.deepEqual(await reader.get("app"), value);
    assert.deepEqual(await reader.putIfAbsent("app", value), value);
    await assert.rejects(reader.put("app", value), /Cannot replace sealed/);
    await assert.rejects(
      reader.deleteIf("app", () => true),
      /Cannot replace sealed/,
    );
    await assert.rejects(reader.delete("app"), /Cannot replace sealed/);
    assert.deepEqual(await raw.get("app"), marked);
  }
  const deploymentId = "app";
  await verify(
    "render_deploy_bodies",
    renderDeploySecrets,
    { deploymentId, token: "sample", suspended: false },
    { token: seal("sample") },
  );
  await verify(
    "e2b_deploy_bodies",
    e2bDeploySecrets,
    { deploymentId, sandboxId: "box", host: "app.invalid", trafficAccessToken: "sample", createdAtMs: 0 },
    { trafficAccessToken: seal("sample") },
  );
  await verify(
    "fly_deploy_configs",
    flyConfigSecrets,
    {
      image: "image",
      env: { SAMPLE: "sample" },
      guest: { cpu_kind: "shared", cpus: 1, memory_mb: 256 },
      files: [],
      services: [],
      init: { exec: [] },
    },
    { env: { SAMPLE: seal("sample") } },
  );
});
