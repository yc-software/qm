import type { SurfaceFile } from "../attachments.ts";
import { trimTrailingSlashes } from "../../util/text.ts";
import {
  ACCOUNT_HEADER,
  GENERIC_CHAT,
  type GenericChatFile,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  parseGenericChatAccount,
  signGenericChatRequest,
  type GenericChatAction,
} from "./protocol.ts";

export const GENERIC_CHAT_REQUEST_TIMEOUT_MS = 15_000;
export const GENERIC_CHAT_CLAIM_MS = 4 * GENERIC_CHAT_REQUEST_TIMEOUT_MS;

export class GenericChatHttpError extends Error {
  readonly status: number;
  constructor(status: number, reason: string) {
    super(`generic-chat ${status}: ${reason}`);
    this.status = status;
  }
}

export type GenericChatNativeFile = SurfaceFile;

interface GenericChatPost {
  client_message_id: string | undefined;
  chat_id: string;
  thread_id?: string;
  body: string;
  file_ids?: readonly string[];
  files?: readonly GenericChatNativeFile[];
  actions?: readonly GenericChatAction[];
  recipient_user_id?: string;
}

interface GenericChatUpdate {
  chat_id: string;
  message_id: string;
  body: string;
  actions?: readonly GenericChatAction[];
  thread_id?: string;
}

interface GenericChatReaction {
  chat_id: string;
  message_id: string;
  name: string;
  skin_tone?: number;
  thread_id?: string;
}

interface GenericChatUploadRequest {
  chat_id: string;
  name: string;
  content_type: string;
  size_bytes: number;
}

type Reply = Promise<Record<string, unknown>>;

export interface GenericChatClient {
  readonly surface: string;
  readonly groupsAreExternal?: true;
  readonly cardsInDmsOnly?: true;
  readonly nativeFiles?: true;
  readonly reactions?: readonly string[];
  post(account: string, message: GenericChatPost): Reply;
  update(account: string, message: GenericChatUpdate): Reply;
  delete(account: string, message: { chat_id: string; message_id: string; thread_id?: string }): Reply;
  pin?(account: string, message: { chat_id: string; message_id: string; thread_id?: string }): Reply;
  typing(account: string, state: { chat_id: string; thread_id?: string; typing: boolean }): Reply;
  react(account: string, reaction: GenericChatReaction, change: { on: boolean; emoji: string }): Reply;
  downloadFile?(account: string, file: GenericChatFile): Promise<Uint8Array>;
  fileUrl?(account: string, file: { file_id: string }): Reply;
  upload?(account: string, file: GenericChatUploadRequest): Reply;
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function createGenericChatClient(deps: {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  now?: () => number;
}): GenericChatClient {
  const base = trimTrailingSlashes(deps.url);
  const send = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;

  async function call(account: string, path: string, payload: object): Reply {
    const source = parseGenericChatAccount(account);
    if (!source) throw new GenericChatHttpError(400, "invalid account");
    const body = JSON.stringify({ ...payload, ...(source.origin ? { origin: source.origin } : {}) });
    const timestamp = String(Math.floor(now() / 1000));
    const res = await send(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [ACCOUNT_HEADER]: source.id,
        [TIMESTAMP_HEADER]: timestamp,
        [SIGNATURE_HEADER]: signGenericChatRequest(deps.secret, timestamp, source.id, path, body),
      },
      body,
      signal: AbortSignal.timeout(GENERIC_CHAT_REQUEST_TIMEOUT_MS),
      redirect: "error",
    });
    const reply = await res.text();
    const parsed = parseJson(reply);
    if (!res.ok)
      throw new GenericChatHttpError(
        res.status,
        typeof parsed.error === "string" ? parsed.error : reply.slice(0, 200) || res.statusText,
      );
    return parsed;
  }

  return {
    surface: GENERIC_CHAT,
    post: (account, message) => call(account, "/agent_app/messages", message),
    update: (account, { thread_id: _thread, ...message }) => call(account, "/agent_app/messages/update", message),
    delete: (account, { thread_id: _thread, ...message }) => call(account, "/agent_app/messages/delete", message),
    typing: (account, state) => call(account, "/agent_app/typing", state),
    react: (account, { thread_id: _thread, ...reaction }, { on }) =>
      call(account, on ? "/agent_app/reactions/add" : "/agent_app/reactions/remove", reaction),
    fileUrl: (account, file) => call(account, "/agent_app/files/url", file),
    upload: (account, file) => call(account, "/agent_app/files/upload", file),
  };
}
