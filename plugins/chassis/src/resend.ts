import { constants } from "node:os";

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: OutgoingEmail): Promise<string>;
}

export class ResendError extends Error {
  constructor(status: number, name: unknown) {
    const reason = [
      "validation_error",
      "invalid_api_key",
      "missing_api_key",
      "application_error",
      "security_error",
      "restricted_api_key",
      "daily_quota_exceeded",
      "monthly_quota_exceeded",
      "rate_limit_exceeded",
    ].find((category) => category === name);
    super(
      status >= 200 && status < 300
        ? `Invalid Resend response (HTTP ${status})`
        : `HTTP ${status}${reason ? ` (${reason})` : ""} — see https://resend.com/logs`,
    );
  }
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 15_000;

export function resendMailer(apiKey: string, from: string, fetchImpl: typeof fetch = fetch): Mailer {
  return {
    async send(message) {
      const r = await fetchImpl(RESEND_ENDPOINT, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        }),
        signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      });
      const body = (await r.json().catch((error) => {
        const code = error?.cause?.code ?? error?.code;
        const reason =
          typeof code === "string" && Object.hasOwn(constants.errno, code)
            ? code
            : (["TimeoutError", "AbortError", "SyntaxError"].find((name) => name === error?.name) ??
              "response read failed");
        console.warn(`[resend] HTTP ${r.status}: ${reason}`);
        return {};
      })) as { id?: unknown; name?: unknown } | null;
      if (!r.ok || body === null) throw new ResendError(r.status, body?.name);
      return typeof body.id === "string" ? body.id.trim() : "";
    },
  };
}
