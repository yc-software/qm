import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createMcpClient, McpCallError, mcpResultText } from "../../mcp/mcp-client.ts";
import { tenantSettings } from "../../tenants/settings.ts";
import { errMessage, httpFailure } from "../../util/errors.ts";
import { publicFetch, type AddressFetch } from "../../util/network.ts";
import {
  GENERIC_CHAT_CLAIM_MS,
  GenericChatHttpError,
  type GenericChatClient,
  type GenericChatNativeFile,
} from "../generic-chat/client.ts";
import { GENERIC_CHAT_TRANSFER_TIMEOUT_MS } from "../generic-chat/files.ts";
import { ANDO, type GenericChatAction } from "../generic-chat/protocol.ts";
import { decodeAndoId, encodeAndoId, type AndoAgent } from "./ids.ts";

const API_URL = "https://api.ando.so/v1";
const MCP_URL = "https://mcp.ando.so/mcp";
const REQUEST_TIMEOUT_MS = GENERIC_CHAT_CLAIM_MS / 4;
const ANDO_ROSTER_PAGE_MAX = 100;
const TYPING_SECONDS = 60;
const TYPING_RENEW_MS = 45_000;
const CARD_TITLE = "Your answer";
const CARD_ACTION_FIELD = "action";
const MENTION_SYNTAX = ["<", ">", "|"];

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
const newestReply = z.object({ data: z.object({ items: z.array(z.object({ id })) }) });
const REFUSAL_STATUS: Record<string, number> = {
  invalid_request_error: 400,
  permission_error: 403,
  not_found_error: 404,
};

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

function toolFailure(name: string, e: unknown): GenericChatHttpError {
  const type =
    e instanceof McpCallError && e.result
      ? refused.safeParse(parseJson(mcpResultText(e.result))).data?.type
      : undefined;
  const status = e instanceof McpCallError && e.status ? e.status : undefined;
  const refusal = type ? REFUSAL_STATUS[type] : undefined;
  return new GenericChatHttpError(status ?? refusal ?? 502, `ando ${name}: ${errMessage(e)}`);
}

function unexpected(what: string, error: z.ZodError, raw: string): GenericChatHttpError {
  return new GenericChatHttpError(
    502,
    `${what} answered in an unexpected shape: ${z.prettifyError(error)}; it sent: ${raw}`,
  );
}

const wordChar = (c: string | undefined) =>
  c !== undefined && (c.toLowerCase() !== c.toUpperCase() || (c >= "0" && c <= "9") || c === "_");

function mentioning(text: string, name: string, memberId: string): string {
  const typed = `@${name}`;
  let out = "";
  let from = 0;
  for (let at = text.indexOf(typed); at !== -1; at = text.indexOf(typed, from)) {
    const partial = wordChar(text[at - 1]) || wordChar(text[at + typed.length]);
    out += text.slice(from, at) + (partial ? typed : `<!workspace_membership:${memberId}|${name}>`);
    from = at + typed.length;
  }
  return out + text.slice(from);
}

export function createAndoClient(
  deps: {
    apiUrl?: string;
    mcpUrl?: string;
    fetch?: AddressFetch;
    storageFetch?: AddressFetch;
    now?: () => number;
  } = {},
) {
  const base = deps.apiUrl ?? API_URL;
  const mcpUrl = deps.mcpUrl ?? MCP_URL;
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
    const raw = await res.text().catch(unreachable);
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch (e) {
      throw new GenericChatHttpError(
        502,
        `ando ${method} ${path} answered with something other than JSON (${errMessage(e)}): ${raw}`,
      );
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw unexpected(`ando ${method} ${path}`, parsed.error, raw);
    return parsed.data;
  }

  type Tool = <T>(schema: z.ZodType<T>, name: string, args: Record<string, unknown>) => Promise<T>;

  async function tools<T>(work: (tool: Tool) => Promise<T>): Promise<T> {
    const mcp = createMcpClient({
      url: mcpUrl,
      auth: { mode: "bearer", token: andoAgent().apiKey },
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    let calling = "";
    return mcp
      .callTools((call) =>
        work(async (schema, name, args) => {
          calling = name;
          const result = await call(name, args, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
          const text = mcpResultText(result);
          const parsed = schema.safeParse(result.structuredContent ?? parseJson(text));
          if (!parsed.success) throw unexpected(`ando ${name}`, parsed.error, text);
          return parsed.data;
        }),
      )
      .catch((e: unknown): never => {
        throw e instanceof GenericChatHttpError ? e : toolFailure(calling || "tools", e);
      });
  }

  const tool: Tool = (schema, name, args) => tools((call) => call(schema, name, args));

  async function findConversation(call: Tool, conversationId: string): Promise<AndoConversation> {
    const { items } = await call(directorySchema, "list_conversations", { conversation_ids: [conversationId] });
    const found = items.find((c) => c.conversation_id === conversationId);
    if (!found) throw new GenericChatHttpError(404, `ando: chat ${conversationId} is not in the agent's directory`);
    return found;
  }

  async function listMembers(call: Tool, conversationId?: string, query?: string): Promise<AndoMember[]> {
    const listed: AndoMember[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const read: z.infer<typeof rosterSchema> = await call(rosterSchema, "list_workspace_members", {
        limit: ANDO_ROSTER_PAGE_MAX,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(query ? { query } : {}),
        ...(cursor ? { cursor } : {}),
      });
      listed.push(...read.items);
      cursor = read.page.next_cursor;
      if (cursor && cursors.has(cursor))
        throw new GenericChatHttpError(
          502,
          `ando list_workspace_members sent the same cursor twice after ${listed.length} members`,
        );
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return listed;
  }

  const conversation = (conversationId: string) => tools((call) => findConversation(call, conversationId));
  const members = (conversationId?: string) => tools((call) => listMembers(call, conversationId));

  async function readers(
    conversationId: string,
  ): Promise<{ conversation: AndoConversation; members: AndoMember[] | null }> {
    return tools(async (call) => {
      const found = await findConversation(call, conversationId);
      if (found.is_bridge) return { conversation: found, members: null };
      const closed = found.kind === "direct_message" || found.visibility === "private";
      return { conversation: found, members: await listMembers(call, closed ? conversationId : undefined) };
    });
  }

  async function directChat(memberId: string): Promise<string> {
    return (await api(direct, "POST", "/direct-conversations", { body: { member_ids: [memberId] } })).data
      .conversation_id;
  }

  async function addressed(conversationId: string, body: string): Promise<string> {
    const typed = new Set(
      body
        .split("@")
        .slice(1)
        .map((after) => {
          const chars = [...after];
          const end = chars.findIndex((c) => !wordChar(c));
          return chars.slice(0, end === -1 ? undefined : end).join("");
        })
        .filter(Boolean),
    );
    if (!typed.size) return body;
    const found = await tools(async (call) => {
      const listed: AndoMember[] = [];
      for (const query of typed) listed.push(...(await listMembers(call, conversationId, query)));
      return listed;
    });
    const named = found
      .flatMap((m) =>
        m.display_name && !MENTION_SYNTAX.some((c) => m.display_name!.includes(c))
          ? [{ id: m.id, name: m.display_name }]
          : [],
      )
      .sort((a, b) => b.name.length - a.name.length);
    return named.reduce((text, m) => mentioning(text, m.name, m.id), body);
  }

  async function card(messageId: string): Promise<{ message: AndoMessage; actions: Map<string, string> }> {
    const read = await tool(cardSchema, "get_message", { message_id: messageId, include_miniapp: true });
    const actions = new Map<string, string>();
    const definitionJson = read.miniapp?.release.definitionJson;
    if (definitionJson === undefined) return { message: read.data, actions };
    const definition = cardDefinitionSchema.safeParse(parseJson(definitionJson));
    if (!definition.success) throw unexpected(`ando card on message ${messageId}`, definition.error, definitionJson);
    for (const [name, { steps }] of Object.entries(definition.data.actions)) {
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
      signal: AbortSignal.timeout(GENERIC_CHAT_TRANSFER_TIMEOUT_MS),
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
    readers: typeof readers;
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
    readers,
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
      const seen = thread
        ? (
            await api(newestReply, "GET", `/conversation-messages/${segment(thread)}/replies?latest=true&limit=1`)
          ).data.items.at(-1)?.id
        : undefined;
      const { message_id } = await tool(sent, thread ? "reply_to_message" : "send_message", {
        ...(thread ? { message_id: thread } : { conversation_id: conversationId }),
        ...(seen ? { seen_through_message_id: seen } : {}),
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
