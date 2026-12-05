import assert from "node:assert/strict";
import test from "node:test";
import type { SkillItem } from "../src/composer.ts";
import { searchSkills, shelfTints, shelveSkills, skillEmptyState, skillVariants } from "../src/skill-registry.ts";

function skill(overrides: Partial<SkillItem> = {}): SkillItem {
  return {
    id: "skill-1",
    name: "deploy",
    description: "Ship an application",
    scope: "org",
    scopeId: "org:acme",
    source: "native",
    status: "published",
    ...overrides,
  };
}

const label = (row: SkillItem): string => (row.scope === "personal" ? "Yours" : (row.scopeId ?? row.scope));

test("shelves skills by where they live, yours first and the organization last", () => {
  const shelves = shelveSkills(
    [
      skill({ id: "org-b", name: "wrap" }),
      skill({ id: "org-a", name: "browse" }),
      skill({ id: "group", scope: "group", scopeId: "group:ops" }),
      skill({ id: "mine", scope: "personal", scopeId: "personal:jordan" }),
    ],
    label,
  );
  assert.deepEqual(
    shelves.map((shelf) => [shelf.key, shelf.skills.map((row) => row.id)]),
    [
      ["personal:jordan", ["mine"]],
      ["group:ops", ["group"]],
      ["org:acme", ["org-a", "org-b"]],
    ],
  );
});

test("links same-name live skills as variants, leaving archived and case-distinct names alone", () => {
  const variants = skillVariants([
    skill({ id: "mine", scope: "personal", scopeId: "personal:jordan" }),
    skill({ id: "org" }),
    skill({ id: "archived", scope: "group", scopeId: "group:ops", status: "archived" }),
    skill({ id: "upper", name: "Deploy" }),
  ]);
  assert.deepEqual(
    variants.get("mine")!.map((row) => row.id),
    ["org"],
  );
  assert.deepEqual(
    variants.get("org")!.map((row) => row.id),
    ["mine"],
  );
  assert.equal(variants.has("archived"), false);
  assert.equal(variants.has("upper"), false);
});

test("search matches every word across name, description, pack and variants", () => {
  const skills = [
    skill({ id: "mine", scope: "personal", scopeId: "personal:jordan" }),
    skill({ id: "org" }),
    skill({ id: "packed", name: "browse", pack: { packId: "p", commit: "c", upstreamName: "tools" } }),
  ];
  const ids = (query: string): Array<string | undefined> =>
    searchSkills(skills, query, skillVariants(skills)).map((row) => row.id);
  assert.deepEqual(ids("/deploy application"), ["mine", "org"]);
  assert.deepEqual(ids("pack tools"), ["packed"]);
  assert.deepEqual(ids("variant"), ["mine", "org"]);
  assert.deepEqual(ids("acme"), []);
  assert.equal(ids("  ").length, 3);
});

test("places get distinct tints, with fixed ones for yours and the organization", () => {
  const tints = shelfTints([
    { key: "personal:jordan", kind: "personal" },
    { key: "group:ops", kind: "group" },
    { key: "group:desk", kind: "group" },
    { key: "channel:ic", kind: "channel" },
    { key: "org:acme", kind: "org" },
  ]);
  assert.equal(new Set(tints.values()).size, 5);
  assert.equal(tints.get("group:ops"), shelfTints([{ key: "group:ops", kind: "group" }]).get("group:ops"));
});

test("empty-state decisions distinguish loading, a filtered miss, and a truly empty catalog", () => {
  assert.equal(skillEmptyState(0, 0, true), "loading");
  assert.equal(skillEmptyState(4, 0, false), "filtered");
  assert.equal(skillEmptyState(0, 0, false), "empty");
  assert.equal(skillEmptyState(4, 2, false), "none");
});
