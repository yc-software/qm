import { randomUUID } from "node:crypto";
import { z } from "zod";
import { tenantSettings } from "../../tenants/settings.ts";
import { errMessage, httpFailure } from "../../util/errors.ts";
import { publicFetch, type AddressFetch } from "../../util/network.ts";
import {
  GENERIC_CHAT_CLAIM_MS,
  GenericChatHttpError,
  type GenericChatClient,
  type GenericChatNativeFile,
} from "../generic-chat/client.ts";
import { ANDO, type GenericChatAction } from "../generic-chat/protocol.ts";
import { decodeAndoId, encodeAndoId, type AndoAgent } from "./ids.ts";

const API_URL = "https://api.ando.so/v1";
const MCP_URL = "https://mcp.ando.so/mcp";
const REQUEST_TIMEOUT_MS = GENERIC_CHAT_CLAIM_MS / 4;
const TRANSFER_TIMEOUT_MS = 300_000;
const ROSTER_PAGE = 100;
const ROSTER_PAGES = 10;
const TYPING_SECONDS = 60;
const TYPING_RENEW_MS = 45_000;
const CARD_TITLE = "Your answer";
const CARD_ACTION_FIELD = "action";
const MENTION_SYNTAX = /[<>|]/;
const WORD = /[\p{L}\p{N}_]/u;

const id = z.string().min(1);
const nullableText = z.string().nullable();

const messageSchema = z.object({
  id,
  conversation_id: id,
  author_workspace_membership_id: id,
  content: nullableText,
  attachments: z.array(
    z.object({ file_id: id, filename: id, content_type: id, size_bytes: z.number().int().nonnegative() }),
  ),
  thread_root_id: nullableText.optional(),
  created_at: z.iso.datetime({ offset: true }),
});

const directorySchema = z.object({
  items: z.array(
    z.object({
      conversation_id: id,
      name: nullableText,
      kind: z.string(),
      visibility: z.string(),
      is_bridge: z.boolean(),
    }),
  ),
});

const rosterSchema = z.object({
  items: z.array(
    z.object({
      id,
      display_name: nullableText,
      email: nullableText,
      principal_type: z.enum(["user", "agent"]),
      workspace_role: z.string(),
    }),
  ),
  page: z.object({ next_cursor: nullableText }),
  coverage: z.object({ omitted_count: z.literal(0), content_truncated: z.literal(false) }),
});

const cardSchema = z.object({
  data: messageSchema,
  miniapp: z.object({ release: z.object({ definitionJson: z.string() }) }).nullish(),
});
const cardDefinitionSchema = z.object({
  actions: z.record(
    z.string(),
    z.object({ steps: z.array(z.object({ field: z.string().optional(), value: z.unknown().optional() })) }),
  ),
});

const created = z.object({ data: z.object({ id }) });
const sent = z.object({ message_id: id });
const direct = z.object({ data: z.object({ conversation_id: id }) });
const download = z.object({ data: z.object({ download: z.object({ url: z.string() }) }) });
const upload = z.object({
  data: z.object({
    id,
    upload: z.object({
      method: z.string(),
      url: z.string().startsWith("https://"),
      headers: z.record(z.string(), z.string()),
    }),
  }),
});
const refused = z.object({ type: z.string() });
const toolReply = z.object({
  result: z
    .object({
      content: z.array(z.object({ text: z.string().optional() })).default([]),
      structuredContent: z.unknown().optional(),
      isError: z.boolean().optional(),
    })
    .optional(),
  error: z.object({ message: z.string() }).optional(),
});

export type AndoMessage = z.infer<typeof messageSchema>;
export type AndoMember = z.infer<typeof rosterSchema>["items"][number];
type AndoConversation = z.infer<typeof directorySchema>["items"][number];

export const ANDO_HOST = {
  surface: ANDO,
  label: "Ando",
  nativeFiles: true,
  cardsInDmsOnly: true,
} as const;

function andoAgent(): AndoAgent {
  const agent = tenantSettings().ando;
  if (!agent) throw new GenericChatHttpError(404, "ando: this workspace has no Ando agent configured");
  return agent;
}

function cardDefinition(actions: readonly GenericChatAction[]): string {
  const state = { collection: "card", key: "state" };
  return JSON.stringify({
    version: 1,
    title: CARD_TITLE,
    collections: {
      card: {
        scope: "shared",
        fields: { pressed: { type: "boolean" }, [CARD_ACTION_FIELD]: { type: "string", optional: true } },
        maxRecords: 1,
      },
    },
    initial: { card: { state: { pressed: false } } },
    actions: Object.fromEntries(
      actions.map((action, i) => [
        `a${i}`,
        {
          input: {},
          access: "member",
          steps: [
            { operation: "set", ...state, field: "pressed", value: true },
            { operation: "set", ...state, field: CARD_ACTION_FIELD, value: action.id },
          ],
          wakeAgent: true,
        },
      ]),
    ),
    document: {
      version: 1,
      title: CARD_TITLE,
      blocks: [
        {
          $op: "if",
          args: [
            { $get: ["records", "card", "state", "pressed"] },
            { type: "text", id: "sent", text: "Answer sent." },
            {
              type: "actions",
              id: "buttons",
              items: actions.map((action, i) => ({ id: `a${i}`, label: action.label })),
            },
          ],
        },
      ],
    },
  });
}

const segment = encodeURIComponent;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function mentioning(text: string, name: string, memberId: string): string {
  const typed = `@${name}`;
  let out = "";
  let from = 0;
  for (let at = text.indexOf(typed); at !== -1; at = text.indexOf(typed, from)) {
    const partial = WORD.test(text[at - 1] ?? "") || WORD.test(text[at + typed.length] ?? "");
    out += text.slice(from, at) + (partial ? typed : `<!workspace_membership:${memberId}|${name}>`);
    from = at + typed.length;
  }
  return out + text.slice(from);
}

export function createAndoClient(
  deps: {
    apiUrl?: string;
    mcpUrl?: string;
    fetch?: typeof fetch;
    storageFetch?: AddressFetch;
    now?: () => number;
  } = {},
) {
  const base = deps.apiUrl ?? API_URL;
  const tools = deps.mcpUrl ?? MCP_URL;
  const send = deps.fetch ?? fetch;
  const store = deps.storageFetch ?? publicFetch;
  const now = deps.now ?? Date.now;
  const typingShown = new Map<string, number>();

  async function api<T>(
    schema: z.ZodType<T>,
    method: string,
    path: string,
    opts: { body?: object; idempotencyKey?: string } = {},
  ): Promise<T> {
    const unreachable = (e: unknown): never => {
      throw new GenericChatHttpError(502, `ando ${method} ${path}: ${errMessage(e)}`);
    };
    const res = await send(`${base}${path}`, {
      method,
      headers: {
        "x-api-key": andoAgent().apiKey,
        accept: "application/json",
        ...(opts.body ? { "content-type": "application/json" } : {}),
        ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
      },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    }).catch(unreachable);
    if (!res.ok) throw new GenericChatHttpError(res.status, `ando ${method} ${path}: ${await httpFailure(res)}`);
    const parsed = schema.safeParse(await res.json().catch((e: unknown) => `not JSON: ${errMessage(e)}`));
    if (!parsed.success)
      throw new GenericChatHttpError(
        502,
        `ando ${method} ${path} answered in an unexpected shape: ${parsed.error.message}`,
      );
    return parsed.data;
  }

  async function tool<T>(schema: z.ZodType<T>, name: string, args: Record<string, unknown>): Promise<T> {
    const failed = (status: number, reason: string): never => {
      throw new GenericChatHttpError(status, `ando ${name}: ${reason}`);
    };
    const res = await send(tools, {
      method: "POST",
      headers: {
        authorization: `Bearer ${andoAgent().apiKey}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    }).catch((e: unknown) => failed(502, errMessage(e)));
    if (!res.ok) failed(res.status, await httpFailure(res));
    const raw = await res.text().catch((e: unknown) => failed(502, errMessage(e)));
    const framed = raw.split("\n").findLast((line) => line.startsWith("data:"));
    const reply = toolReply.safeParse(parseJson(framed ? framed.slice("data:".length) : raw)).data;
    if (!reply?.result) return failed(502, reply?.error?.message ?? "answered in an unexpected shape");
    const text = reply.result.content.map((part) => part.text ?? "").join("");
    const answer = reply.result.structuredContent ?? parseJson(text);
    if (reply.result.isError)
      failed(refused.safeParse(answer).data?.type === "invalid_request_error" ? 400 : 502, text.slice(0, 300));
    const parsed = schema.safeParse(answer);
    return parsed.success ? parsed.data : failed(502, `answered in an unexpected shape: ${parsed.error.message}`);
  }

  async function conversation(conversationId: string): Promise<AndoConversation> {
    const { items } = await tool(directorySchema, "list_conversations", { conversation_ids: [conversationId] });
    const found = items.find((c) => c.conversation_id === conversationId);
    if (!found) throw new GenericChatHttpError(404, `ando: chat ${conversationId} is not in the agent's directory`);
    return found;
  }

  async function members(conversationId?: string): Promise<AndoMember[] | null> {
    const listed: AndoMember[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < ROSTER_PAGES; page++) {
      const read: z.infer<typeof rosterSchema> = await tool(rosterSchema, "list_workspace_members", {
        limit: ROSTER_PAGE,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(cursor ? { cursor } : {}),
      });
      listed.push(...read.items);
      cursor = read.page.next_cursor;
      if (!cursor) return listed;
    }
    return null;
  }

  async function directChat(memberId: string): Promise<string> {
    return (await api(direct, "POST", "/direct-conversations", { body: { member_ids: [memberId] } })).data
      .conversation_id;
  }

  async function addressed(conversationId: string, body: string): Promise<string> {
    if (!body.includes("@")) return body;
    const named = ((await members(conversationId)) ?? [])
      .flatMap((m) =>
        m.display_name && !MENTION_SYNTAX.test(m.display_name) ? [{ id: m.id, name: m.display_name }] : [],
      )
      .sort((a, b) => b.name.length - a.name.length);
    return named.reduce((text, m) => mentioning(text, m.name, m.id), body);
  }

  async function card(messageId: string): Promise<{ message: AndoMessage; actions: Map<string, string> }> {
    const read = await tool(cardSchema, "get_message", { message_id: messageId, include_miniapp: true });
    const actions = new Map<string, string>();
    const definition = cardDefinitionSchema.safeParse(parseJson(read.miniapp?.release.definitionJson ?? ""));
    for (const [name, { steps }] of Object.entries(definition.data?.actions ?? {})) {
      const action = steps.find((step) => step.field === CARD_ACTION_FIELD)?.value;
      if (typeof action === "string") actions.set(name, action);
    }
    return { message: read.data, actions };
  }

  async function attach(file: GenericChatNativeFile, key: string): Promise<string> {
    const { data } = await api(upload, "POST", "/files", {
      idempotencyKey: key,
      body: { filename: file.name, content_type: file.mimetype, size_bytes: file.file.length },
    });
    const stored = await store(data.upload.url, {
      method: data.upload.method,
      headers: data.upload.headers,
      body: new Uint8Array(file.file),
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
    }).catch((e: unknown): never => {
      throw new GenericChatHttpError(502, `ando file storage for ${file.name}: ${errMessage(e)}`);
    });
    if (!stored.ok)
      throw new GenericChatHttpError(502, `ando file storage refused ${file.name}: ${await httpFailure(stored)}`);
    await api(z.unknown(), "POST", `/files/${segment(data.id)}/complete`);
    return data.id;
  }

  const client: GenericChatClient & {
    message(messageId: string): Promise<AndoMessage>;
    conversation: typeof conversation;
    members: typeof members;
    directChat: typeof directChat;
    card: typeof card;
  } = {
    surface: ANDO_HOST.surface,
    nativeFiles: ANDO_HOST.nativeFiles,
    cardsInDmsOnly: ANDO_HOST.cardsInDmsOnly,
    message: async (messageId) =>
      (await api(z.object({ data: messageSchema }), "GET", `/conversation-messages/${segment(messageId)}`)).data,
    conversation,
    members,
    directChat,
    card,
    async post(_account, m) {
      const key = m.client_message_id ?? randomUUID();
      const conversationId = m.recipient_user_id ? await directChat(m.recipient_user_id) : m.chat_id;
      const thread = m.thread_id ? decodeAndoId(m.thread_id) : null;
      const fileIds: string[] = [];
      for (const [i, file] of (m.files ?? []).entries()) fileIds.push(await attach(file, `${key}:file:${i}`));
      const files = fileIds.length ? { file_ids: fileIds } : {};
      const body = await addressed(conversationId, m.body);
      if (!m.actions?.length) {
        const { data } = await api(created, "POST", `/conversations/${segment(conversationId)}/messages`, {
          idempotencyKey: key,
          body: { markdown_content: body, thread_root_id: thread, ...files },
        });
        return { message_id: encodeAndoId(data.id) };
      }
      const { message_id } = await tool(sent, thread ? "reply_to_message" : "send_message", {
        ...(thread ? { message_id: thread } : { conversation_id: conversationId }),
        markdown_content: body,
        idempotency_key: key,
        miniapp: {
          release: { runtime: "convex-records", title: CARD_TITLE, definitionJson: cardDefinition(m.actions) },
        },
        ...files,
      });
      return { message_id: encodeAndoId(message_id) };
    },
    async update(_account, m) {
      await api(z.unknown(), "PATCH", `/conversation-messages/${segment(decodeAndoId(m.message_id))}`, {
        body: { markdown_content: await addressed(m.chat_id, m.body) },
      });
      return {};
    },
    async delete(_account, m) {
      await api(z.unknown(), "DELETE", `/conversation-messages/${segment(decodeAndoId(m.message_id))}`);
      return {};
    },
    async typing(account, state) {
      const where = `${account}:${state.chat_id}:${state.thread_id ?? ""}`;
      if (state.typing && now() - (typingShown.get(where) ?? 0) < TYPING_RENEW_MS) return {};
      if (state.typing) typingShown.set(where, now());
      else typingShown.delete(where);
      await tool(z.unknown(), "set_typing", {
        conversation_id: state.chat_id,
        ...(state.thread_id ? { thread_root_id: decodeAndoId(state.thread_id) } : {}),
        typing: state.typing,
        ...(state.typing ? { duration_seconds: TYPING_SECONDS } : {}),
      });
      return {};
    },
    async react(_account, reaction, { on, emoji }) {
      await tool(z.unknown(), "react_to_message", {
        message_id: decodeAndoId(reaction.message_id),
        emoji,
        ...(on ? {} : { remove: true }),
      });
      return {};
    },
    async fileUrl(_account, file) {
      const { data } = await api(download, "GET", `/files/${segment(decodeAndoId(file.file_id))}`);
      return { url: data.download.url };
    },
  };
  return client;
}

export type AndoClient = ReturnType<typeof createAndoClient>;
