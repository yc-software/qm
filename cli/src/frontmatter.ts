import { parse } from "yaml";
import { errMessage } from "./log.ts";

export interface Frontmatter {
  attrs: Record<string, unknown>;
  body: string;
}

export class FrontmatterFenceError extends Error {}

function lineText(source: string, start: number, end: number): string {
  const raw = source.slice(start, end);
  return (raw.endsWith("\r") ? raw.slice(0, -1) : raw).trimEnd();
}

export function parseFrontmatter(raw: string): Frontmatter {
  const source = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const firstNl = source.indexOf("\n");
  if (firstNl < 0 || lineText(source, 0, firstNl) !== "---") {
    throw new FrontmatterFenceError("frontmatter: file must start with a --- fence");
  }
  let lineStart = firstNl + 1;
  while (lineStart <= source.length) {
    const nextNl = source.indexOf("\n", lineStart);
    const lineEnd = nextNl < 0 ? source.length : nextNl;
    if (lineText(source, lineStart, lineEnd) === "---") {
      const yamlText = source.slice(firstNl + 1, lineStart);
      const afterFence = nextNl < 0 ? source.length : nextNl + 1;
      const parsed: unknown = yamlText.trim() ? parse(yamlText) : {};
      if (parsed !== null && parsed !== undefined && (typeof parsed !== "object" || Array.isArray(parsed))) {
        throw new Error("frontmatter: expected a YAML mapping");
      }
      return {
        attrs: (parsed ?? {}) as Record<string, unknown>,
        body: source.slice(afterFence).trimStart(),
      };
    }
    if (nextNl < 0) break;
    lineStart = nextNl + 1;
  }
  throw new FrontmatterFenceError("frontmatter: --- fence is not closed");
}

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
