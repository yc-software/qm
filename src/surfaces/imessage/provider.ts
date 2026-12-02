import type { z } from "zod";

export const IMESSAGE = "imessage";

const REQUEST_TIMEOUT_MS = 15_000;
export const IMESSAGE_CLAIM_MS = 4 * REQUEST_TIMEOUT_MS;

interface InboundText {
  id: string;
  line: string;
  chat: string;
  sender: string;
  text: string;
}

export interface WebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  url: URL;
}

export interface ReplyAddress {
  line: string;
  chat: string;
}

export interface MessagingProvider {
  presentedSecret(req: WebhookRequest): string | undefined;
  inbound(body: unknown): InboundText | string;
  send(to: ReplyAddress, text: string, idempotencyKey: string): Promise<void>;
}

export class ProviderHttpError extends Error {
  readonly status: number;
  constructor(status: number, reason: string) {
    super(`${IMESSAGE} provider ${status}: ${reason}`);
    this.status = status;
  }
}

export function schemaMismatch(provider: string, error: z.ZodError): string {
  return `not a ${provider} message (${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")})`;
}

export function header(headers: WebhookRequest["headers"], name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export async function postJson(url: string, headers: Record<string, string>, payload: unknown): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  if (!res.ok) throw new ProviderHttpError(res.status, (await res.text()) || res.statusText);
}

export function imessageRef(to: ReplyAddress): string {
  return [IMESSAGE, to.line, to.chat].join(":");
}

export function parseImessageRef(target: string): ReplyAddress | null {
  const [surface, line, ...chat] = target.split(":");
  return surface === IMESSAGE && line && chat.join(":") ? { line, chat: chat.join(":") } : null;
}

export function senderPrincipal(sender: string): string {
  return `${IMESSAGE}:${sender.trim().toLowerCase()}`;
}
