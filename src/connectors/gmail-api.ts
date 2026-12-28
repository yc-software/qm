import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";

export class GmailApiError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number;
  readonly detail: string;

  constructor(path: string, status: number, retryAfterSeconds: number, detail: string) {
    super(
      `Gmail ${path.split("?")[0]} returned ${status}`,
      detail ? { cause: new Error(redactSecrets(detail)) } : undefined,
    );
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.detail = detail;
  }
}

export interface GmailPart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string };
  headers?: { name: string; value: string }[];
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  snippet?: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: GmailPart;
}

export function gmailHeader(part: GmailPart | undefined, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return part?.headers?.find((header) => header.name.toLowerCase() === wanted)?.value;
}

export function walkParts(part: GmailPart | undefined): GmailPart[] {
  return part ? [part, ...(part.parts ?? []).flatMap(walkParts)] : [];
}

export const gmailInboxProbe = "messages?q=in%3Ainbox&maxResults=1&fields=resultSizeEstimate";

export async function gmailProfile(
  read: (path: string) => Promise<{ emailAddress?: string; historyId: string }>,
  expected?: string,
) {
  const profile = await read("profile");
  const email = profile.emailAddress?.toLowerCase();
  if (!email || (expected !== undefined && email !== expected.toLowerCase()))
    throw new Error("The connected Gmail mailbox changed.");
  return { email, historyId: profile.historyId };
}

export async function gmailMessage(request: ReturnType<typeof gmailApi>, id: string, format: "minimal" | "metadata") {
  try {
    return await request<GmailMessage>(`messages/${encodeURIComponent(id)}?format=${format}`);
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) return null;
    throw error;
  }
}

type GmailAccess = string | ((url: string, body: unknown) => Promise<Response>);

export function gmailApi(token: GmailAccess, fetchImpl: typeof fetch = fetch) {
  return async <T>(path: string, { body, timeoutMs = 20_000 }: { body?: unknown; timeoutMs?: number } = {}) => {
    const url = `https://gmail.googleapis.com/gmail/v1/users/me/${path}`;
    const response =
      typeof token === "function"
        ? await token(url, body)
        : await fetchImpl(url, {
            method: body === undefined ? "GET" : "POST",
            headers: {
              authorization: `Bearer ${token}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(timeoutMs),
          });
    if (!response.ok)
      throw new GmailApiError(
        path,
        response.status,
        Number(response.headers.get("retry-after")),
        (await response.text().catch(() => "")).slice(0, 300),
      );
    return (await response.json()) as T;
  };
}
