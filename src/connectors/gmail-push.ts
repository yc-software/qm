import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Config } from "../config.ts";
import { batchSize as pageSize } from "../triggers/watch-batches.ts";
import { swallow } from "../util/errors.ts";
import { GmailApiError, type gmailApi, type GmailMessage as Message } from "./gmail-api.ts";

export type GmailPushConfig = NonNullable<Config["gmailPubSub"]>;
export type GmailRequest = ReturnType<typeof gmailApi>;
const keys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

export async function verifyGmailPush(authorization: string | undefined, config: GmailPushConfig): Promise<boolean> {
  if (!authorization?.startsWith("Bearer ")) return false;
  try {
    const { payload } = await jwtVerify(authorization.slice(7), keys, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: config.audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    return payload.email === config.serviceAccount && payload.email_verified === true;
  } catch (error) {
    swallow("Gmail push verification", error);
    return false;
  }
}

export function historyCursor(value: unknown): string {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof id !== "string" || !id || id.startsWith("-") || BigInt(id).toString().padStart(id.length, "0") !== id)
    throw new Error("Gmail returned an invalid history cursor");
  return id;
}

export function gmailNotification(body: string) {
  const data = JSON.parse(body).message?.data;
  if (typeof data !== "string") throw new Error("Missing data");
  const { emailAddress, historyId } = JSON.parse(
    Buffer.from(data, "base64").toString(),
    (key: string, value: unknown, context?: { source?: string }) =>
      key === "historyId" && typeof value === "number" && !Number.isSafeInteger(value) ? context?.source : value,
  );
  if (typeof emailAddress !== "string" || !emailAddress) throw new Error("Invalid address");
  return { email: emailAddress.toLowerCase(), historyId: historyCursor(historyId) };
}

export async function registerGmailWatch(request: GmailRequest, topicName: string) {
  const watch = await request<{ historyId: string; expiration: string }>("watch", {
    body: { topicName, labelIds: ["INBOX", "SENT"], labelFilterBehavior: "include" },
  });
  const expiresAt = Number(watch.expiration);
  if (!Number.isFinite(expiresAt)) throw new Error("Gmail returned an invalid watch response");
  return { historyId: historyCursor(watch.historyId), expiresAt };
}

export async function gmailInbox(
  request: GmailRequest,
  consume: (messages: Message[]) => Promise<void>,
  since?: number,
) {
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ labelIds: "INBOX", maxResults: String(pageSize) });
    if (since !== undefined) query.set("q", `after:${Math.floor(since / 1000)}`);
    if (pageToken) query.set("pageToken", pageToken);
    const page = await request<{ nextPageToken?: string; messages?: Message[] }>(`messages?${query}`);
    await consume(page.messages ?? []);
    pageToken = page.nextPageToken;
  } while (pageToken);
}

export async function gmailHistory(
  request: GmailRequest,
  startHistoryId: string,
  consume: (messages: Message[]) => Promise<void>,
  options?: { historyType: "messageAdded"; checkpoint: (historyId: string) => Promise<unknown> },
) {
  let pageToken: string | undefined;
  let latest: string;
  do {
    const query = new URLSearchParams({ startHistoryId, maxResults: String(pageSize) });
    if (options) query.set("historyTypes", options.historyType);
    if (pageToken) query.set("pageToken", pageToken);
    const page = await request<{
      historyId: string;
      nextPageToken?: string;
      history?: Array<{
        id: string;
        messagesAdded?: Array<{ message: Message }>;
        labelsAdded?: Array<{ message: Message; labelIds: string[] }>;
      }>;
    }>(`history?${query}`).catch((error) => {
      if (error instanceof GmailApiError && error.status === 404) {
        swallow("Gmail history unavailable, scanning inbox", error);
        return null;
      }
      throw error;
    });
    if (!page) return null;
    latest = historyCursor(page.historyId);
    const messages = new Map<string, Message>();
    for (const entry of page.history ?? []) {
      for (const { message } of entry.messagesAdded ?? []) messages.set(message.id, message);
      if (options?.historyType === "messageAdded") continue;
      for (const { message, labelIds } of entry.labelsAdded ?? [])
        if (labelIds.includes("INBOX")) messages.set(message.id, message);
    }
    await consume([...messages.values()]);
    pageToken = page.nextPageToken;
    const last = page.history?.at(-1);
    if (pageToken && last && options) await options.checkpoint(historyCursor(last.id));
  } while (pageToken);
  return latest;
}
