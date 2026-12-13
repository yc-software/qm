import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeploymentJunkFile } from "./deployment-files.ts";
import { deploymentLayerBundle } from "./deployment-layer.ts";
import { FrontmatterFenceError, parseFrontmatter } from "./frontmatter.ts";
import { errMessage } from "./log.ts";
import { parseToolDescriptor, type ToolDescriptor } from "./tool-descriptor.ts";

const nested = (a: string, b: string): boolean => a.startsWith(`${b}/`);

export interface SkillFrontmatter {
  name: string;
  description: string;
  requiredCapabilities?: string[];
}

export const SKILL_NAME_RULE =
  "skill name must be 1-128 ASCII letters, digits, dots, underscores, or hyphens; it must start with a letter or digit and cannot end with a dot";

export function isSafeSkillName(name: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,126}[A-Za-z0-9_-])?$/.test(name);
}

export function parseSkillFrontmatter(md: string, sourcePath: string): SkillFrontmatter & { body: string } {
  let attrs: Record<string, unknown>;
  let body: string;
  try {
    ({ attrs, body } = parseFrontmatter(md));
  } catch (error) {
    if (error instanceof FrontmatterFenceError) {
      throw new Error(`${sourcePath}: missing YAML frontmatter (a leading --- … --- block)`, { cause: error });
    }
    throw new Error(`${sourcePath}: ${errMessage(error)}`, { cause: error });
  }
  if (!body.trim()) throw new Error(`${sourcePath}: skill requires a body below the frontmatter`);

  const name = typeof attrs["name"] === "string" ? attrs["name"].trim() : attrs["name"];
  const description = typeof attrs["description"] === "string" ? attrs["description"].trim() : attrs["description"];
  const requiredCapabilities = attrs["requiredCapabilities"] ?? [];
  if (typeof name !== "string" || !name) throw new Error(`${sourcePath}: frontmatter is missing "name"`);
  if (!isSafeSkillName(name)) throw new Error(`${sourcePath}: ${SKILL_NAME_RULE}`);
  if (typeof description !== "string" || !description)
    throw new Error(`${sourcePath}: frontmatter is missing "description"`);
  if (
    !Array.isArray(requiredCapabilities) ||
    requiredCapabilities.some((capability) => typeof capability !== "string")
  ) {
    throw new Error(`${sourcePath}: frontmatter "requiredCapabilities" must be a YAML list`);
  }
  return {
    name,
    description,
    ...(requiredCapabilities.length ? { requiredCapabilities: requiredCapabilities as string[] } : {}),
    body,
  };
}

interface ToolEntry {
  dir: string;
  descriptorPath: string;
  descriptor: ToolDescriptor;
  binary: string;
  executablePath?: string;
}

interface SkillEntry {
  dir: string;
  skillPath: string;
  frontmatter: SkillFrontmatter;
}

export interface SandboxValidation {
  exists: boolean;
  hasDockerfile: boolean;
  tools: ToolEntry[];
  skills: SkillEntry[];
  errors: string[];
  warnings: string[];
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

const subdirs = (dir: string): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !isDeploymentJunkFile(e.name))
    .map((e) => e.name)
    .sort();
};

const isCidr = (host: string): boolean =>
  /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(host) || /^[0-9A-Fa-f:]+\/\d{1,3}$/.test(host);

export function validateSandboxLayer(sandboxDir: string): SandboxValidation {
  const out: SandboxValidation = {
    exists: existsSync(sandboxDir),
    hasDockerfile: existsSync(join(sandboxDir, "Dockerfile")),
    tools: [],
    skills: [],
    errors: [],
    warnings: [],
  };

  const toolsDir = join(sandboxDir, "tools");
  const idCounts = new Map<string, number>();
  for (const name of subdirs(toolsDir)) {
    const descriptorPath = join(toolsDir, name, "tool.json");
    if (!existsSync(descriptorPath)) {
      out.errors.push(`tools/${name}/ has no tool.json`);
      continue;
    }
    let descriptor: ToolDescriptor;
    try {
      descriptor = parseToolDescriptor(readFileSync(descriptorPath, "utf8"), `tools/${name}/tool.json`);
    } catch (e) {
      out.errors.push(errMessage(e));
      continue;
    }
    idCounts.set(descriptor.id, (idCounts.get(descriptor.id) ?? 0) + 1);
    for (const { path } of descriptor.auth?.credentialPaths ?? []) {
      if (path === ".ssh" || path.startsWith(".ssh/")) {
        out.warnings.push(
          `tool "${descriptor.id}" captures sensitive credential path ${JSON.stringify(path)}; keep it only if the whole SSH identity is required`,
        );
      }
    }
    for (const host of descriptor.egress ?? []) {
      if (host.includes("*") || host === "0.0.0.0/0" || host === "::/0") {
        out.warnings.push(
          `tool "${descriptor.id}" declares broad egress ${JSON.stringify(host)}; egress is validated-only in contract v1`,
        );
      }
      if (/^[a-z]+:\/\//i.test(host) || (host.includes("/") && !isCidr(host))) {
        out.errors.push(
          `tool "${descriptor.id}" egress ${JSON.stringify(host)} must name a host or a CIDR range, not a URL or path`,
        );
      }
    }
    const binaryName = descriptor.install?.binary ?? descriptor.id;
    const exePath = join(toolsDir, name, binaryName);
    const hasExe = isFile(exePath);
    const installed = descriptor.install?.files ?? [];
    for (const file of installed) {
      if (!isFile(join(toolsDir, name, file.from))) {
        out.errors.push(
          `tool "${descriptor.id}" declares install file "${file.from}" but tools/${name}/${file.from} is not a regular file`,
        );
      }
    }
    const deliversBinary = installed.some((file) => file.to === `/usr/local/bin/${binaryName}`);
    if (!hasExe && !deliversBinary && !out.hasDockerfile) {
      out.errors.push(
        `tool "${descriptor.id}" (tools/${name}/) can't get its binary on PATH: ship an executable ` +
          `"${binaryName}" in the folder, declare it under install.files, or add a sandbox/Dockerfile that installs it`,
      );
    }
    const entry: ToolEntry = { dir: name, descriptorPath, descriptor, binary: binaryName };
    if (hasExe) entry.executablePath = exePath;
    out.tools.push(entry);
  }
  for (const [id, count] of idCounts) {
    if (count > 1) out.errors.push(`duplicate tool id "${id}" (declared by ${count} tool.json files)`);
  }
  const layerLinks = out.tools.flatMap((t) =>
    (t.descriptor.auth?.credentialPaths ?? []).map((entry) => ({ id: t.descriptor.id, ...entry })),
  );
  for (const a of layerLinks) {
    const b = layerLinks.find(
      (other) =>
        other !== a &&
        (a.path === other.path ? a.kind !== other.kind : nested(a.path, other.path) || nested(other.path, a.path)),
    );
    if (b) {
      out.errors.push(
        `tools "${a.id}" and "${b.id}" declare incompatible credential paths ${JSON.stringify(a.path)} and ${JSON.stringify(b.path)} — declare matching kinds for shared paths or disjoint paths`,
      );
    }
  }

  const skillsDir = join(sandboxDir, "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !isDeploymentJunkFile(entry.name)) {
        out.errors.push(
          `skills/${entry.name} is not a skill directory; the core only accepts skills/<id>/<file> paths`,
        );
      }
    }
  }
  const skillPaths = new Map<string, string[]>();
  for (const name of subdirs(skillsDir)) {
    const skillPath = join(skillsDir, name, "SKILL.md");
    if (!existsSync(skillPath)) {
      out.errors.push(`skills/${name}/ has no SKILL.md`);
      continue;
    }
    try {
      const relPath = `skills/${name}/SKILL.md`;
      const frontmatter = parseSkillFrontmatter(readFileSync(skillPath, "utf8"), relPath);
      out.skills.push({ dir: name, skillPath, frontmatter });
      const paths = skillPaths.get(frontmatter.name) ?? [];
      paths.push(relPath);
      skillPaths.set(frontmatter.name, paths);
    } catch (e) {
      out.errors.push(errMessage(e));
    }
  }
  for (const [skillName, paths] of skillPaths) {
    if (paths.length > 1) {
      out.errors.push(
        `duplicate skill name "${skillName}" in ${paths.join(", ")} — give each skill a distinct "name" in SKILL.md, then run \`qm check\``,
      );
    }
  }

  if (out.exists && out.errors.length === 0) {
    try {
      const body = JSON.stringify(deploymentLayerBundle(sandboxDir));
      if (Buffer.byteLength(body) > 1_000_000) {
        out.errors.push("deployment layer (skills/ + tool descriptors) exceeds the core API's 1 MB request limit");
      }
    } catch (e) {
      out.errors.push(errMessage(e));
    }
  }

  return out;
}
