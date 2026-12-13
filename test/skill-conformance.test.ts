import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseSeedSkill } from "../src/skills/seed.ts";

const SEED_DIR = join(process.cwd(), "skills-seed");

function seedSkillFiles(): string[] {
  return readdirSync(SEED_DIR)
    .map((entry) => join(SEED_DIR, entry, "SKILL.md"))
    .filter((p) => existsSync(p) && statSync(p).isFile());
}

test("every seed SKILL.md parses with a name, description, and body", () => {
  const files = seedSkillFiles();
  assert.ok(files.length > 0, `expected at least one seed SKILL.md under ${SEED_DIR}`);
  for (const path of files) {
    const m = parseSeedSkill(readFileSync(path, "utf8"), path);
    assert.ok(m.name && m.description && m.body.trim(), `${path} is missing a required field`);
  }
});

test("admin and cloud skills distinguish system administration from resource ownership", () => {
  for (const name of ["admin", "cloud-cli"]) {
    const { body } = parseSeedSkill(readFileSync(join(SEED_DIR, name, "SKILL.md"), "utf8"), `${name}/SKILL.md`);
    assert.match(body, /including resources owned by other users/);
    assert.match(body, /not impersonation or circumvention/);
    if (name === "admin") assert.match(body, /grant it to this conversation/);
    else assert.match(body, /credential grants, provider permissions, explicit restrictions, and mutation approvals/);
  }
});
