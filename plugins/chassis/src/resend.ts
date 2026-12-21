export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: OutgoingEmail): Promise<string>;
}

class ResendError extends Error {
  readonly summary: string;

  constructor(status: number, body: { message?: string; name?: string }) {
    super(`Resend rejected the message: HTTP ${status} ${body.message ?? body.name ?? ""}`.trim());
    const category = ["validation_error", "invalid_api_key", "rate_limit_exceeded", "missing_required_field"].find(
      (name) => name === body.name,
    );
    this.summary = category ? `HTTP ${status} (${category})` : `HTTP ${status}`;
  }
}

export function mailDeliveryFailure(error: unknown): string {
  if (error instanceof ResendError) return error.summary;
  if (error instanceof Error && ["TimeoutError", "AbortError", "TypeError", "SyntaxError"].includes(error.name))
    return error.name;
  return "send failed";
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
      const body = (await r.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
      if (!r.ok) throw new ResendError(r.status, body);
      return body.id ?? "accepted";
    },
  };
}
