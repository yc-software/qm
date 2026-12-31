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
const refused = (change: Promise<unknown>) => assert.rejects(change, /Cannot replace sealed/);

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
  await refused(store.create({ ...input, id }));
  await refused(store.addVersion(id, version));
  await refused(store.addVersionFromCommit(id, "other"));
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
    await refused(reader.put("app", value));
    await refused(reader.deleteIf("app", () => true));
    await refused(reader.delete("app"));
    assert.deepEqual(await raw.get("app"), marked);
  }
  const token = "sample";
  const render = { deploymentId: "app", token, suspended: false };
  await verify("render_deploy_bodies", renderDeploySecrets, render, { token: seal(token) });
  const e2b = { deploymentId: "app", sandboxId: "box", host: "app.invalid", trafficAccessToken: token, createdAtMs: 0 };
  await verify("e2b_deploy_bodies", e2bDeploySecrets, e2b, { trafficAccessToken: seal(token) });
  const guest = { cpu_kind: "shared", cpus: 1, memory_mb: 256 };
  const fly = { image: "image", env: { SAMPLE: token }, guest, files: [], services: [], init: { exec: [] } };
  await verify("fly_deploy_configs", flyConfigSecrets, fly, { env: { SAMPLE: seal(token) } });
});
