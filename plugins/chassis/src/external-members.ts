import { signedCoreFetch } from "./core-client.ts";
import { errMessage } from "./errors.ts";

const EMAIL_ALLOWED_PATH = "/v1/auth/broker/email-allowed";

export interface EmailAdmission {
  allowed: boolean;
  appOnly?: true;
}

export async function coreEmailAdmission(
  coreApiUrl: string,
  signingSecret: string | undefined,
  email: string,
  label = "chassis",
  headers: Record<string, string> = {},
): Promise<EmailAdmission> {
  const path = `${EMAIL_ALLOWED_PATH}?email=${encodeURIComponent(email)}`;
  try {
    const r = await signedCoreFetch(coreApiUrl, signingSecret, "GET", path, undefined, headers);
    if (!r.ok) {
      console.error(`[${label}] core refused an external-member lookup: HTTP ${r.status}`);
      return { allowed: false };
    }
    const parsed = (await r.json()) as { allowed?: unknown; appOnly?: unknown };
    if (parsed.allowed !== true || (parsed.appOnly !== undefined && typeof parsed.appOnly !== "boolean"))
      return { allowed: false };
    return { allowed: true, ...(parsed.appOnly === true ? { appOnly: true } : {}) };
  } catch (e) {
    console.error(`[${label}] core external-member lookup failed: ${errMessage(e)}`);
    return { allowed: false };
  }
}
