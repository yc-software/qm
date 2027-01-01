import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityUnsupportedError } from "../src/sandbox/sandbox.ts";
import {
  buildSandboxProviders,
  loadSandboxProviders,
  type SandboxProviderContext,
} from "../src/sandbox/sandbox-providers.ts";
import { withModelRequestContext } from "../src/model/request-context.ts";

const ctx = {
  env: {},
  defaultTimeoutSec: 60,
  credentialPaths: [],
  advertisedTools: [],
  installFiles: () => [],
  blobStaging: {},
  creatorOf: () => Promise.resolve(undefined),
  createdBy: () => Promise.resolve(undefined),
  onError: () => undefined,
};

test("a provider beside core loads through qm/sandbox-provider and runs on core's own modules", async () => {
  const providers = loadSandboxProviders(join(import.meta.dirname, "fixtures", "sandbox-providers"));
  assert.deepEqual(
    providers.map((provider) => provider.id),
    ["shell"],
  );
  assert.deepEqual(buildSandboxProviders(ctx, providers), {}, "a provider without its own settings stays out");

  const home = mkdtempSync(join(tmpdir(), "qm-shell-provider-"));
  const env = { PATH: process.env.PATH, SHELL_PROVIDER_HOME: home };
  const { shell } = buildSandboxProviders({ ...ctx, env }, providers);
  assert.ok(shell);
  const handle = await shell.provision("sandbox-1");
  assert.equal((await shell.run(handle, "echo hi > note.txt && cat note.txt")).stdout, "hi\n");
  await shell.writeFile(handle, "deep/file.txt", "written");
  assert.equal(await shell.readFile(handle, "deep/file.txt"), "written");
  assert.equal(readFileSync(join(home, "workspace", "deep", "file.txt"), "utf8"), "written");
  await assert.rejects(shell.provision("sandbox-1", { scratch: { key: "turn" } }), CapabilityUnsupportedError);
  await shell.destroyScope?.("sandbox-1");
  assert.equal(existsSync(join(home, "workspace")), false);
});

test("a provider that cannot load stops core with its file named", () => {
  const dirOf = (id: string, source: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "qm-sandbox-providers-"));
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, "index.ts"), source);
    return dir;
  };
  assert.deepEqual(loadSandboxProviders(join(tmpdir(), "qm-no-sandbox-providers")), []);
  const misnamed = dirOf("pool", `export default { id: "lake", build: () => undefined };`);
  assert.throws(
    () => loadSandboxProviders(misnamed),
    new RegExp(`${misnamed}/pool/index.ts must default-export \\{ id: "pool", build\\(ctx\\) \\}`),
  );
  const broken = dirOf("pool", `throw new Error("no such region");`);
  assert.throws(
    () => loadSandboxProviders(broken),
    new RegExp(`${broken}/pool/index.ts failed to load: no such region`),
  );
  assert.throws(
    () => loadSandboxProviders(dirOf("modal", `export default { id: "modal", build: () => undefined };`)),
    /sandbox-providers\/modal\/: modal is already a built-in sandbox backend/,
  );
  const mislabeled = dirOf("pool", `export default { id: "pool", build: () => ({ profile: { backend: "other" } }) };`);
  assert.throws(
    () => buildSandboxProviders(ctx, loadSandboxProviders(mislabeled)),
    /sandbox provider pool built a computer whose profile names backend "other"; it must be "pool"/,
  );
});

test("a provider names who created any computer, and acts as them only for one that acts as its creator", async () => {
  let given!: SandboxProviderContext;
  const creatorOf = (scope: string) => Promise.resolve(scope === "sandbox-1" ? "alice@example.com" : undefined);
  const createdBy = (scope: string) => Promise.resolve(scope === "sandbox-3" ? undefined : "alice@example.com");
  buildSandboxProviders({ ...ctx, creatorOf, createdBy }, [
    { id: "pool", build: (provided) => void (given = provided) },
  ]);
  const alice = { "x-qm-actor": "alice@example.com", "x-qm-actor-aliases": "[]" };
  assert.deepEqual(await given.creatorHeaders("sandbox-1"), alice);
  await assert.rejects(
    given.creatorHeaders("sandbox-2"),
    /sandbox provider pool: sandbox-2 is not a computer that acts as its creator/,
  );
  assert.equal(await given.createdBy("sandbox-2"), "alice@example.com");
  assert.deepEqual(await given.createdByHeaders("sandbox-2"), alice);
  await assert.rejects(given.createdByHeaders("sandbox-3"), /sandbox provider pool: sandbox-3 is not a known computer/);
});

test("a provider names the person whose turn is asking, apart from who created the computer", () => {
  let given!: SandboxProviderContext;
  buildSandboxProviders(ctx, [{ id: "pool", build: (provided) => void (given = provided) }]);
  assert.deepEqual(given.requesterHeaders(), {});
  assert.deepEqual(
    withModelRequestContext({ actorId: "eve@example.com" }, () => given.requesterHeaders()),
    { "x-qm-requester": "eve@example.com", "x-qm-requester-aliases": "[]" },
  );
  assert.deepEqual(
    withModelRequestContext({ actorId: "system:channel:C1" }, () => given.requesterHeaders()),
    {},
  );
});
