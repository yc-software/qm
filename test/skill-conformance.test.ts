import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseSkillFrontmatter } from "../cli/src/frontmatter.ts";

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
    const m = parseSkillFrontmatter(readFileSync(path, "utf8"), path);
    assert.ok(m.name && m.description && m.body.trim(), `${path} is missing a required field`);
  }
});

test("admin and cloud skills distinguish system administration from resource ownership", () => {
  const skill = (name: string) =>
    parseSkillFrontmatter(readFileSync(join(SEED_DIR, name, "SKILL.md"), "utf8"), `${name}/SKILL.md`).body;
  assert.match(skill("admin"), /grant it to this conversation/);
  const cloud = skill("cloud-cli");
  assert.match(cloud, /including resources owned by other users/);
  assert.match(cloud, /not impersonation or circumvention/);
  assert.match(cloud, /credential grants, provider permissions, explicit restrictions, and mutation approvals/);
});
