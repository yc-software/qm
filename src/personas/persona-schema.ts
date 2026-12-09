import { isSharedScope, isSystemActor, parseScopeId, type ScopeId } from "../types.ts";

export const PERSONA_ROLES = ["ask", "read", "write", "owner"] as const;
export type PersonaRole = (typeof PERSONA_ROLES)[number];
export const PERSONA_USE_ROLES = PERSONA_ROLES.filter((role): role is Exclude<PersonaRole, "ask"> => role !== "ask");

const roleRank = (role: PersonaRole | null | undefined): number => (role ? PERSONA_ROLES.indexOf(role) + 1 : 0);
export const atLeast = (role: PersonaRole | null | undefined, floor: PersonaRole): boolean =>
  roleRank(role) >= roleRank(floor);
const isUseRole = (role: PersonaRole | null | undefined): boolean => atLeast(role, "read");
export const useGrants = <T extends { role: PersonaRole }>(access: readonly T[]): T[] =>
  access.filter((entry) => isUseRole(entry.role));
export const activeHolder = (holder: ScopeId, isActive: (principalId: string) => boolean): boolean => {
  const { kind, ref } = parseScopeId(holder);
  return !isSharedScope(holder) && (kind !== "personal" || (!isSystemActor(ref) && isActive(ref!)));
};
