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
  constructor(status: number) {
    super(
      status >= 200 && status < 300
        ? `Invalid Resend response (HTTP ${status})`
        : `HTTP ${status} — see https://resend.com/logs`,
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
      const body: unknown = await r.json().catch(() => ({}));
      if (!r.ok || body === null) throw new ResendError(r.status);
      return typeof body === "object" && "id" in body && typeof body.id === "string" ? body.id.trim() : "";
    },
  };
}
