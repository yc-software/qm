import assert from "node:assert/strict";
import { test } from "node:test";
import { ageWarning, annotation, newReleases } from "../scripts/release-age.ts";

const resolved = "https://registry.npmjs.org/x.tgz";
const lock = (packages: object) => JSON.stringify({ packages });

test("only package versions the change adds from the registry are checked", () => {
  const before = lock({ "node_modules/a": { version: "1.0.0", resolved } });
  const after = lock({
    "": { name: "qm", version: "1.0.0" },
    "node_modules/a": { version: "1.0.1", resolved },
    "node_modules/b/node_modules/a": { version: "1.0.0", resolved },
    "node_modules/b/node_modules/@s/c": { version: "2.0.0", resolved },
    "node_modules/alias": { name: "real", version: "3.0.0", resolved },
    "node_modules/local": { resolved: "plugins/local", link: true },
  });
  const ids = (from?: string) => newReleases(from, after).map(({ name, version }) => `${name}@${version}`);
  assert.deepEqual(ids(before), ["a@1.0.1", "@s/c@2.0.0", "real@3.0.0"]);
  assert.equal(ids().length, 4);
});

test("a release younger than the limit, or one it cannot date, warns", async () => {
  const now = Date.parse("2026-01-10T00:00:00Z");
  const check = (version: string, status = 200) =>
    ageWarning({ name: "@s/c", version }, 7, now, async (url) => {
      assert.equal(url, "https://registry.npmjs.org/%40s%2Fc");
      return Response.json({ time: { old: "2026-01-03T00:00:00Z", fresh: "2026-01-09T12:00:00Z" } }, { status });
    });
  assert.equal(await check("old"), undefined);
  assert.match((await check("fresh"))!, /@s\/c@fresh was released 0\.5 days ago/);
  assert.match((await check("unknown"))!, /Could not check .* no release date/);
  assert.match((await check("old", 503))!, /Could not check .* HTTP 503/);
  assert.ok(!annotation("a\n::error::b").includes("\n"));
});
