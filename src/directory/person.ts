import { swallowAs } from "../util/errors.ts";
import { isUuid } from "../../plugins/chassis/src/uuid.ts";
import { isSystemActor, parseScopeId, type ScopeId } from "../types.ts";
import type { ConnectorSource } from "../surfaces/contract.ts";

import { foldPrincipalId, principalLinks } from "./person-refs.ts";

export { foldPrincipalId, installPrincipalLinks, type PrincipalLinkResolver } from "./person-refs.ts";

export const TRUSTED_SUBJECT_PREFIX = "oidc:";

export function isTrustedSubject(id: string): boolean {
  return id.startsWith(TRUSTED_SUBJECT_PREFIX);
}

export function canonicalPerson(id: string): string {
  const key = foldPrincipalId(id);
  if (!key) return id;
  return principalLinks()?.canonical(key) ?? id;
}

export class UnattestableActor extends Error {
  readonly code = "invalid_actor";
}

export class OutsideAudience extends Error {
  readonly code = "private_only";
  constructor(callee: string) {
    super(`${callee} acts as the person, so it answers only to them in their own private conversation with QM`);
  }
}

export const UNATTESTABLE_ACTOR_FIX =
  "Link this member to a principal id of 1 to 256 visible ASCII characters with POST /v1/admin/principal-links.";

export function attestableActor(id: unknown): string | undefined {
  return typeof id === "string" && /^[\x21-\x7e]{1,256}$/.test(id) ? id : undefined;
}

export function attestableAudience(actorId: string | undefined, scope: string | undefined): boolean {
  const { kind, ref } = parseScopeId(scope ?? "");
  return kind === "personal" && !isSystemActor(actorId) && samePerson(actorId, ref);
}

export function ownPrivateConversation(
  actorId: string | undefined,
  scope: string | undefined,
  audienceScope: string | undefined,
): boolean {
  return attestableAudience(actorId, scope) && attestableAudience(actorId, audienceScope);
}

export async function deliveryWithinScope(
  actorId: string | undefined,
  scope: ScopeId,
  deliveryScope: string | undefined,
  isCurrentSharedScopeMember?: (principalId: string, scope: ScopeId) => Promise<boolean>,
): Promise<boolean> {
  if (deliveryScope === scope || ownPrivateConversation(actorId, scope, deliveryScope)) return true;
  const { kind, ref } = parseScopeId(deliveryScope ?? "");
  return kind === "personal" && (await isCurrentSharedScopeMember?.(ref, scope)) === true;
}

export type AttestAudience = "personal" | "any" | "guests";

export interface AttestingTurn {
  actAsActor?: boolean;
  botActor?: boolean;
  messageId?: string;
  source?: ConnectorSource;
}

export function attestsInAudience(
  audience: AttestAudience | undefined,
  actorId: string | undefined,
  scope: string | undefined,
  turn: AttestingTurn,
): boolean {
  if (turn.botActor === true) return false;
  if (attestableAudience(actorId, scope)) return true;
  return (
    (audience === "any" || audience === "guests") && turn.actAsActor === true && !!actorId && !isSystemActor(actorId)
  );
}

export function attestedPerson(id: string | undefined, callee: string): string {
  const actor = attestableActor(id && canonicalPerson(id));
  if (!actor)
    throw new UnattestableActor(`${callee} needs a signed-in person QM can attest. ${UNATTESTABLE_ACTOR_FIX}`);
  return actor;
}

export function personIds(id: string): string[] {
  const key = foldPrincipalId(id);
  if (!key) return [];
  const canonical = principalLinks()?.canonical(key) ?? id.trim();
  return [canonical, ...(principalLinks()?.aliases(foldPrincipalId(canonical)) ?? [])];
}

export const ACTOR_HEADERS: readonly string[] = ["x-qm-actor", "x-qm-actor-aliases"];

export function attestedActorHeaders(actor: string): Record<string, string> {
  const aliases = [...new Set(personIds(actor))].filter((id) => id !== actor && attestableActor(id));
  return { "x-qm-actor": actor, "x-qm-actor-aliases": JSON.stringify(aliases) };
}

export function ownsWebThread(threadRef: string, id: string): boolean {
  return personIds(id).some((owner) => threadRef.startsWith(`web:${owner}:`));
}

export function freshWebThread(threadRef: string, id: string): boolean {
  return personIds(id).some(
    (owner) => threadRef.startsWith(`web:${owner}:`) && isUuid(threadRef.slice(`web:${owner}:`.length)),
  );
}

export function rosterIds(id: string): string[] {
  const ids = [id.trim(), ...personIds(id)].filter(Boolean);
  return [...new Set(ids.flatMap((x) => [x, foldPrincipalId(x)]))];
}

export function personKey(id: string | null | undefined): string {
  const key = foldPrincipalId(id);
  if (!key) return "";
  return foldPrincipalId(principalLinks()?.canonical(key) ?? key);
}

export function samePerson(a: string | null | undefined, b: string | null | undefined): boolean {
  const key = personKey(a);
  return key !== "" && key === personKey(b);
}

export function hasAllPeople(presentIds: readonly string[], requiredIds: readonly string[]): boolean {
  if (!requiredIds.length) return false;
  const present = new Set(presentIds.map(personKey).filter(Boolean));
  return requiredIds.every((id) => {
    const key = personKey(id);
    return key !== "" && present.has(key);
  });
}

export interface RosterPerson {
  principalId?: string;
  slackId?: string;
}

export function directorySlackId(member: RosterPerson | undefined): string | undefined {
  if (member?.slackId) return member.slackId;
  if (member?.principalId && !member.principalId.includes("@") && !member.principalId.includes(":"))
    return member.principalId;
  return undefined;
}

export function personKeys(member: RosterPerson | null | undefined, rawId: string): Set<string> {
  const keys = new Set<string>();
  for (const id of [rawId, member?.principalId, member?.slackId]) {
    const key = personKey(id);
    if (key) keys.add(key);
  }
  return keys;
}

type RosterLookup = { get(principalId: string): Promise<RosterPerson | null> };

async function rosterRow(directory: RosterLookup, id: string, label: string): Promise<RosterPerson | null> {
  const canonical = canonicalPerson(id);
  const row = await directory.get(canonical).catch(swallowAs(label, null));
  return row ?? (canonical === id ? null : await directory.get(id).catch(swallowAs(label, null)));
}

export async function samePersonInDirectory(directory: RosterLookup, a: string, b: string): Promise<boolean> {
  if (samePerson(a, b)) return true;
  if (!personKey(a) || !personKey(b)) return false;
  const [ma, mb] = await Promise.all([
    rosterRow(directory, a, "samePerson: directory lookup"),
    rosterRow(directory, b, "samePerson: directory lookup"),
  ]);
  const bKeys = personKeys(mb, b);
  for (const key of personKeys(ma, a)) if (bKeys.has(key)) return true;
  return false;
}

export async function samePersonMatcher(
  directory: RosterLookup,
  actorId: string,
): Promise<(id: string) => Promise<boolean>> {
  const row = await rosterRow(directory, actorId, "directory lookup");
  const keys = personKeys(row, actorId);
  return async (id) => {
    if (keys.has(personKey(id))) return true;
    if (row) return false;
    return samePersonInDirectory(directory, id, actorId);
  };
}
