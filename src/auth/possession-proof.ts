import { z } from "zod";
import type { ReplayDedupe } from "./replay-dedupe.ts";
import { verifyKeyHolderPayload } from "./signed-token.ts";
import { SOURCE_AUTH_REPLAY_WINDOW_MS } from "./source-auth.ts";

const claimsSchema = z.object({ htm: z.string(), htu: z.string(), iat: z.number(), jti: z.uuid() });

export async function verifyPossessionProof(
  token: string,
  request: { method: string; url: string },
  dedupe: ReplayDedupe,
  now = Date.now(),
): Promise<{ key: string } | { rejected: string }> {
  const verified = await verifyKeyHolderPayload(token, "dpop+jwt");
  if ("rejected" in verified) return verified;
  const claims = claimsSchema.safeParse(verified.value);
  if (!claims.success) return { rejected: "it lacks htm, htu, iat or jti" };
  const { htm, htu, iat, jti } = claims.data;
  if (htm !== request.method || htu !== request.url) return { rejected: `it proves ${htm} ${htu}` };
  const age = Math.round(now / 1000 - iat);
  if (Math.abs(age) * 1000 > SOURCE_AUTH_REPLAY_WINDOW_MS)
    return { rejected: `it was issued ${age}s ago, outside the ${SOURCE_AUTH_REPLAY_WINDOW_MS / 1000}s replay window` };
  const { key } = verified;
  const fresh = await dedupe.claim(`possession:${key}:${jti}`, iat * 1000 + SOURCE_AUTH_REPLAY_WINDOW_MS);
  return fresh ? { key } : { rejected: "proof already used (replay protection)" };
}
