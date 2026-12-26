export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: OutgoingEmail): Promise<string>;
}

class ResendError extends Error {}

const RESEND_ERRORS = [
  "validation_error",
  "missing_api_key",
  "restricted_api_key",
  "suspended_api_key",
  "invalid_permission",
  "invalid_idempotency_key",
  "email_above_quota",
  "not_found",
  "method_not_allowed",
  "concurrent_idempotent_requests",
  "forge_not_enabled",
  "invalid_idempotent_request",
  "resource_in_use",
  "resource_locked",
  "forge_unavailable",
  "invalid_attachment",
  "invalid_parameter",
  "missing_required_field",
  "missing_required_parameter",
  "return_path_unavailable",
  "dns_lookup_failed",
  "run_quota_exceeded",
  "daily_search_quota_exceeded",
  "daily_quota_exceeded",
  "monthly_quota_exceeded",
  "rate_limit_exceeded",
  "service_unavailable",
  "application_error",
];
const NETWORK_ERRORS = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "EPIPE",
  "ECONNABORTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_NOT_YET_VALID",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
];

function resendCategory(name: unknown, message: unknown) {
  if (name === "validation_error" && typeof message === "string") {
    if (message === "API key is invalid") return "invalid_api_key";
    if (message.includes(" domain is not verified")) return "domain_not_verified";
    if (message.includes(" domain has been registered already")) return "domain_already_registered";
    if (message.startsWith("You can only send testing emails to your own email address")) return "testing_only";
    if (message.startsWith("You have reached the inboxes included in your plan")) return "inbox_limit";
    if (message.includes(" contacts, above your plan's limit")) return "contact_limit";
  }
  return RESEND_ERRORS.find((value) => value === name);
}

export function mailDeliveryFailure(error: unknown): string {
  if (error instanceof ResendError) return error.message;
  if (!(error instanceof Error)) return "send failed";
  const cause = error.cause;
  if (cause && typeof cause === "object" && "code" in cause) {
    const code = NETWORK_ERRORS.find((value) => value === cause.code);
    if (code) return code;
  }
  return (
    ["TimeoutError", "AbortError", "TypeError", "SyntaxError"].find((name) => name === error.name) ?? "send failed"
  );
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 15_000;

export function resendMailer(apiKey: string, from: string, fetchImpl: typeof fetch = fetch): Mailer {
  return {
    async send(message) {
      let r: Response;
      try {
        r = await fetchImpl(RESEND_ENDPOINT, {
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
      } catch (error) {
        throw new ResendError(mailDeliveryFailure(error));
      }
      const body = (await r.json().catch(() => ({}))) as { id?: string; name?: unknown; message?: unknown } | null;
      if (!r.ok) {
        const category = resendCategory(body?.name, body?.message);
        throw new ResendError(category ? `HTTP ${r.status} (${category})` : `HTTP ${r.status}`);
      }
      if (body === null) throw new ResendError("Invalid Resend response");
      return body.id ?? "accepted";
    },
  };
}
