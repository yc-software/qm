import { isSafeSkillName, SKILL_NAME_RULE } from "../../cli/src/sandbox-layer.ts";

export { isSafeSkillName, SKILL_NAME_RULE };

export function assertSafeSkillName(name: string): string {
  if (!isSafeSkillName(name)) throw new Error(SKILL_NAME_RULE);
  return name;
}
