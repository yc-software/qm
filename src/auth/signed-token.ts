import { createHmac } from "node:crypto";
import { calculateJwkThumbprint, CompactSign, compactVerify, decodeProtectedHeader, EmbeddedJWK } from "jose";
import { constantTimeEqual } from "../util/crypto.ts";
import { errMessage } from "../util/errors.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function verificationKeys(current: string | undefined, previous: string | undefined): string[] | undefined {
  if (!current) return undefined;
  return previous && previous !== current ? [current, previous] : [current];
}

export function signingKeyId(secret: string): string {
  return createHmac("sha256", secret).update("qm-signing-key-id").digest("base64url").slice(0, 8);
}

export function mintSignedPayload(value: unknown, secret: string): Promise<string> {
  return new CompactSign(encoder.encode(JSON.stringify(value)))
    .setProtectedHeader({ alg: "HS256", kid: signingKeyId(secret) })
    .sign(encoder.encode(secret));
}

function verifyLegacyPayload(token: string, secrets: string[]): unknown | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  for (const secret of secrets) {
    const hmac = createHmac("sha256", secret).update(payload).digest();
    if (!constantTimeEqual(hmac.toString("base64url"), sig) && !constantTimeEqual(hmac.toString("hex"), sig)) continue;
    try {
      return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    } catch {
      return null;
    }
  }
  return null;
}

export async function verifySignedPayload(token: string, secret: string | string[]): Promise<unknown | null> {
  const secrets = Array.isArray(secret) ? secret : [secret];
  if (token.split(".").length !== 3) return verifyLegacyPayload(token, secrets);
  let kid: string | undefined;
  try {
    kid = decodeProtectedHeader(token).kid;
  } catch {
    return null;
  }
  const ordered =
    kid === undefined
      ? secrets
      : [...secrets].sort((a, b) => Number(signingKeyId(b) === kid) - Number(signingKeyId(a) === kid));
  for (const candidate of ordered) {
    try {
      const { payload } = await compactVerify(token, encoder.encode(candidate), { algorithms: ["HS256"] });
      return JSON.parse(decoder.decode(payload)) as unknown;
    } catch {
      continue;
    }
  }
  return null;
}

export async function verifyKeyHolderPayload(
  token: string,
  typ: string,
): Promise<{ value: unknown; key: string } | { rejected: string }> {
  try {
    const { payload, protectedHeader } = await compactVerify(token, EmbeddedJWK, { algorithms: ["EdDSA"] });
    if (protectedHeader.typ !== typ) return { rejected: `it is typed ${String(protectedHeader.typ)}` };
    const key = await calculateJwkThumbprint(protectedHeader.jwk!);
    return { value: JSON.parse(decoder.decode(payload)) as unknown, key };
  } catch (error) {
    return { rejected: errMessage(error) };
  }
}
