import { createHash } from "node:crypto";
import { isUuid } from "../../plugins/chassis/src/uuid.ts";

export interface PrincipalLinkResolver {
  canonical(key: string): string | undefined;
  aliases(key: string): readonly string[];
  userId(key: string): string | undefined;
  claim(key: string, userId: string): void;
}

const USER_ID_NAMESPACE = "8f0b6a52-3c1e-5d7a-9b4e-2f6c1d8a7e30";

let links: PrincipalLinkResolver | null = null;

export function installPrincipalLinks(resolver: PrincipalLinkResolver | null): void {
  links = resolver;
}

export function principalLinks(): PrincipalLinkResolver | null {
  return links;
}

export function foldPrincipalId(id: string | null | undefined): string {
  const s = (id ?? "").trim();
  return s.includes("@") ? s.toLowerCase() : s;
}

const founded = new Map<string, string>();

function hashUserId(key: string): string {
  const bytes = createHash("sha256")
    .update(Buffer.from(USER_ID_NAMESPACE.replaceAll("-", ""), "hex"))
    .update(key)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function foundingUserId(alias: string): string {
  const key = foldPrincipalId(alias);
  const id = hashUserId(key);
  founded.set(id, key);
  return id;
}

export function knownUserId(id: string): string | undefined {
  const key = foldPrincipalId(id);
  const linked = key ? links?.userId(key) : undefined;
  if (linked || !key) return linked;
  if (isUuid(key)) return key.toLowerCase();
  return links ? undefined : foundingUserId(key);
}

export function lookupUserId(id: string): string {
  const key = foldPrincipalId(id);
  const known = knownUserId(key);
  if (known || !key) return known ?? key;
  return hashUserId(foldPrincipalId(links?.canonical(key) ?? key));
}

export function personUserId(id: string): string {
  const key = foldPrincipalId(id);
  const known = knownUserId(key);
  if (known || !key) return known ?? key;
  const alias = links?.canonical(key) ?? key;
  const founded = foundingUserId(alias);
  links?.claim(alias, founded);
  return founded;
}

export function userPerson(userId: string): string {
  return links?.canonical(userId) ?? founded.get(userId) ?? userId;
}
