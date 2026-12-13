import { parseFrontmatter } from "../../cli/src/frontmatter.ts";
import { parseSkillFrontmatter } from "../../cli/src/sandbox-layer.ts";

export { parseFrontmatter };

export function parseSeedSkillFrontmatter(
  raw: string,
  sourcePath: string,
): {
  name: string;
  description: string;
  requiredCapabilities: string[];
  body: string;
} {
  const { name, description, requiredCapabilities = [], body } = parseSkillFrontmatter(raw, sourcePath);
  return { name, description, requiredCapabilities, body };
}
