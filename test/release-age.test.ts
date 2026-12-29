import assert from "node:assert/strict";
import { test } from "node:test";
import { ageWarnings, annotation, newReleases } from "../scripts/release-age.ts";

const resolved = "https://registry.npmjs.org/x.tgz";
const lock = (packages: object) => JSON.stringify({ packages });

test("only package versions a change adds from the registry are checked, once per package", () => {
  const before = lock({ "node_modules/a": { version: "1.0.0", resolved } });
  const after = lock({
    "": { name: "qm", version: "1.0.0" },
    "node_modules/a": { version: "1.0.1", resolved },
    "node_modules/b/node_modules/a": { version: "1.0.0", resolved },
    "node_modules/b/node_modules/@s/c": { version: "2.0.0", resolved },
    "node_modules/alias": { name: "real", version: "3.0.0", resolved },
    "node_modules/local": { resolved: "plugins/local", link: true },
  });
  const added = newReleases([{ before, after }, { after: lock({ "node_modules/a": { version: "1.0.2", resolved } }) }]);
  assert.deepEqual([...added.keys()], ["a", "@s/c", "real"]);
  assert.deepEqual([...added.get("a")!].sort(), ["1.0.1", "1.0.2"]);
});

test("a release younger than the limit, or one it cannot date, warns", async () => {
  const now = Date.parse("2026-01-10T00:00:00Z");
  const check = (status: number) =>
    ageWarnings("@s/c", ["old", "fresh", "unknown"], 7, now, async (url, init) => {
      assert.ok(init?.signal);
      assert.equal(url, "https://registry.npmjs.org/%40s%2Fc");
      return Response.json({ time: { old: "2026-01-03T00:00:00Z", fresh: "2026-01-09T12:00:00Z" } }, { status });
    });
  const [fresh, unknown, ...rest] = await check(200);
  assert.match(fresh!, /@s\/c@fresh was released 0\.5 days ago/);
  assert.match(unknown!, /Could not check when @s\/c@unknown .* no release date/);
  assert.deepEqual(rest, []);
  assert.equal((await check(503)).filter((warning) => warning.endsWith("HTTP 503")).length, 3);
  assert.ok(!annotation("a\n::error::b").includes("\n"));
});
