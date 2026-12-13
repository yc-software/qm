import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isDeploymentJunkFile } from "../../cli/src/deployment-files.ts";
import type { ScopeId } from "../types.ts";
import { parseSeedSkillFrontmatter } from "./frontmatter.ts";
import {
  foreignSkillCollision,
  safeSkillFilePath,
  type CatalogSkill,
  type Skill,
  type SkillFile,
  type SkillManifest,
  type SkillStore,
} from "./skill-store.ts";

export function isProbablyBinary(bytes: Buffer): boolean {
  if (bytes.includes(0)) return true;
  return !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes);
}

function canonicalFilesKey(files: SkillFile[] | undefined): string {
  return [...(files ?? [])]
    .map((f) => `${f.path}\0${f.content}\0${f.executable === true ? "1" : "0"}`)
    .sort()
    .join("");
}

function sameManifest(a: SkillManifest, b: SkillManifest): boolean {
  return (
    a.description === b.description &&
    a.body === b.body &&
    [...a.requiredCapabilities].sort().join("\0") === [...b.requiredCapabilities].sort().join("\0") &&
    canonicalFilesKey(a.files) === canonicalFilesKey(b.files)
  );
}

function readSkillFiles(skillDir: string): SkillFile[] {
  const out: SkillFile[] = [];
  const walk = (abs: string): void => {
    for (const name of readdirSync(abs).sort()) {
      if (isDeploymentJunkFile(name)) continue;
      const child = join(abs, name);
      const st = lstatSync(child);
      if (st.isSymbolicLink()) {
        console.warn(`skills-seed: skipping symlink asset ${relative(skillDir, child)} (not materialized)`);
        continue;
      }
      if (st.isDirectory()) {
        walk(child);
        continue;
      }
      if (!st.isFile()) continue;
      const rel = relative(skillDir, child).split(sep).join("/");
      if (rel === "SKILL.md") continue;
      const safe = safeSkillFilePath(rel);
      const bytes = readFileSync(child);
      if (isProbablyBinary(bytes)) {
        console.warn(`skills-seed: skipping binary asset ${safe} (v1 stores text only)`);
        continue;
      }
      out.push({ path: safe, content: bytes.toString("utf8"), executable: (st.mode & 0o111) !== 0 });
    }
  };
  walk(skillDir);
  return out.sort((a, b) => {
    if (a.path < b.path) return -1;
    if (a.path > b.path) return 1;
    return 0;
  });
}

export function parseSeedSkill(raw: string, sourcePath: string): SkillManifest {
  return parseSeedSkillFrontmatter(raw, sourcePath);
}

export type UpsertOutcome = "installed" | "updated" | "skipped" | "foreign";

export function upsertSeedSkill(
  skills: SkillStore,
  input: {
    scopeId: ScopeId;
    manifest: SkillManifest;
    createdBy: string;
    reviewer: string;
    pack?: Skill["pack"];
  },
): Promise<UpsertOutcome> {
  return skills.withNameLock(input.scopeId, input.manifest.name, () => upsertSeedSkillUnsafe(skills, input));
}

async function upsertSeedSkillUnsafe(
  skills: SkillStore,
  input: {
    scopeId: ScopeId;
    manifest: SkillManifest;
    createdBy: string;
    reviewer: string;
    pack?: Skill["pack"];
  },
): Promise<UpsertOutcome> {
  const { scopeId, manifest, createdBy, reviewer, pack } = input;
  const all = await skills.list();
  const isOwn = (s: Skill) => (pack ? s.pack?.packId === pack.packId : s.createdBy === createdBy);
  const existing = all.find((s) => s.scopeId === scopeId && s.manifest.name === manifest.name && isOwn(s));
  if (!existing && foreignSkillCollision(all, scopeId, manifest.name, isOwn)) return "foreign";
  if (existing) {
    const changed = !sameManifest(existing.manifest, manifest);
    if (!changed && existing.status === "published") return "skipped";
    if (changed) await skills.update(existing.id, manifest);
    await skills.review(existing.id, reviewer, manifest.requiredCapabilities);
    await skills.publish(existing.id);
    return "updated";
  }
  const skill = await skills.create({ scopeId, manifest, createdBy, ...(pack ? { pack } : {}) });
  await skills.review(skill.id, reviewer, manifest.requiredCapabilities);
  await skills.publish(skill.id);
  return "installed";
}

export function readSeedSkills(dir: string, createdBy: string, reviewer: string): CatalogSkill[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((entry) => {
      if (isDeploymentJunkFile(entry)) return [];
      const skillPath = join(dir, entry, "SKILL.md");
      if (!existsSync(skillPath) || !statSync(skillPath).isFile()) return [];
      const manifest = parseSeedSkill(readFileSync(skillPath, "utf8"), skillPath);
      manifest.files = readSkillFiles(join(dir, entry));
      return [{ manifest, createdBy, reviewer }];
    });
}
