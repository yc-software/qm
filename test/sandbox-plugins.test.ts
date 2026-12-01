import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CapabilityUnsupportedError } from "../src/sandbox/sandbox.ts";
import { loadSandboxPlugins } from "../src/sandbox/sandbox-plugins.ts";

const pluginFile = (source: string): string => {
  const file = join(mkdtempSync(join(tmpdir(), "qm-plugin-")), "plugin.ts");
  writeFileSync(file, source);
  return file;
};

test("sandbox plugins load by path and must name an unused backend", () => {
  assert.deepEqual(loadSandboxPlugins(undefined, []), []);
  const ok = pluginFile(`export default { backend: "devbox", build: () => undefined };`);
  const [plugin] = loadSandboxPlugins(` ${ok} `, ["e2b"]);
  assert.equal(plugin?.backend, "devbox");
  assert.throws(() => loadSandboxPlugins(ok, ["devbox"]), /invalid or taken/);
  assert.throws(() => loadSandboxPlugins(`${ok},${ok}`, []), /invalid or taken/);
  const bad = pluginFile(`export default { name: "x" };`);
  assert.throws(() => loadSandboxPlugins(bad, []), /must default-export/);
});

test("a plugin in the core image layout imports the running core's modules", () => {
  const deployment = mkdtempSync(join(tmpdir(), "qm-deployment-"));
  symlinkSync(join(dirname(fileURLToPath(import.meta.url)), ".."), join(deployment, "qm"));
  const dir = join(deployment, "layer", "sandbox-plugins", "probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.ts"),
    `import { CapabilityUnsupportedError } from "../../../qm/src/sandbox/sandbox.ts";
export default { backend: "probe", build: () => undefined, errorClass: CapabilityUnsupportedError };`,
  );
  const [plugin] = loadSandboxPlugins(join(dir, "index.ts"), []);
  assert.equal((plugin as unknown as { errorClass: unknown }).errorClass, CapabilityUnsupportedError);
});
