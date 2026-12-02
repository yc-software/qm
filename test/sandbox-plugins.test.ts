import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
