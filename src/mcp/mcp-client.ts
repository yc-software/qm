import { Client, type ClientOptions } from "@modelcontextprotocol/sdk/client/index.js";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { boundedResponse } from "../util/bytes.ts";
import { reportFailureAs, swallowAs } from "../util/errors.ts";
import { publicFetch, type AddressFetch } from "../util/network.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import { PACK_LIMITS } from "../skills/pack-fetcher.ts";

const LISTING_TTL_MS = 60_000;
const LISTING_CACHE_MAX = 1_000;
const CALL_TIMEOUT_MS = 300_000;
const NO_OUTPUT_VALIDATION: ClientOptions = {
  jsonSchemaValidator: {
    getValidator: () => (input) => ({ valid: true, data: input as never, errorMessage: undefined }),
  },
};
const OAUTH_DENIALS: ReadonlySet<string> = new Set([
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "invalid_token",
  "insufficient_scope",
  "access_denied",
]);

export class McpCallError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly unsent: boolean;
  readonly answered: boolean;
  constructor(
    message: string,
    detail: { status?: number; code?: string; unsent?: boolean; answered?: boolean; cause?: unknown },
  ) {
    super(message, { cause: detail.cause });
    this.status = detail.status;
    this.code = detail.code;
    this.unsent = detail.unsent ?? false;
    this.answered = detail.answered ?? false;
  }
}

export function mcpResultText(result: CallToolResult): string {
  return result.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("\n")
    .trim();
}

export interface McpEnvelope {
  code?: string;
  status?: string;
}

export const providerCode = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\w.:-]{1,64}$/.test(value) ? value : undefined;

function envelopeOf(value: unknown): McpEnvelope {
  if (!value || typeof value !== "object") return {};
  const { code, status, error } = value as { code?: unknown; status?: unknown; error?: { code?: unknown } };
  const nested = error && typeof error === "object" ? error.code : undefined;
  const found = providerCode(typeof code === "string" ? code : nested);
  return {
    ...(found ? { code: found } : {}),
    ...(typeof status === "string" ? { status } : {}),
  };
}

export const mcpEnvelope = (result: CallToolResult): McpEnvelope => envelopeOf(result.structuredContent);

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorCode(result: CallToolResult): string | undefined {
  return [result.structuredContent, ...result.content.map((c) => (c.type === "text" ? jsonOf(c.text) : undefined))]
    .map((value) => envelopeOf(value).code)
    .find((code) => code !== undefined);
}

function httpStatus(error: unknown): number | undefined {
  if (error instanceof StreamableHTTPError && (error.code ?? 0) > 0) return error.code;
  if (error instanceof UnauthorizedError) return 401;
  if (error instanceof OAuthError && OAUTH_DENIALS.has(error.errorCode)) return 401;
  return undefined;
}

export interface McpRemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface McpListing {
  tools: McpRemoteTool[];
  about?: string;
}

interface ToolListing {
  label: string;
  list(): Promise<McpRemoteTool[]>;
}

export type ToolListings = LRUCache<string, McpRemoteTool[], ToolListing>;

export function toolListings(): ToolListings {
  return new LRUCache<string, McpRemoteTool[], ToolListing>({
    max: LISTING_CACHE_MAX,
    ttl: LISTING_TTL_MS,
    allowStale: true,
    ignoreFetchAbort: true,
    fetchMethod: (_key, stale, { context, options }) =>
      context.list().catch((error: unknown) => {
        if (!stale || !options.allowStale) throw error;
        return reportFailureAs(context.label, stale)(error);
      }),
  });
}

const skillsPageSchema = z.object({
  skills: z.array(
    z.object({
      uri: z.string(),
      frontmatter: z.object({ name: z.string() }),
      resources: z.union([
        z.literal("dynamic"),
        z.array(z.object({ uri: z.string(), digest: z.string(), size: z.number() })),
      ]),
    }),
  ),
  nextCursor: z.string().optional(),
});

export interface McpSkillEntry {
  uri: string;
  name: string;
  digest: string;
  size: number;
}

export interface McpSkill extends McpSkillEntry {
  text: string;
}

interface McpSkillLimits {
  maxFiles: number;
  maxTotalBytes: number;
}

async function listSkillEntries(client: Client, limits: McpSkillLimits): Promise<McpSkillEntry[]> {
  const entries: McpSkillEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.request(
      { method: "skills/list", params: cursor === undefined ? {} : { cursor } },
      skillsPageSchema,
    );
    for (const skill of page.skills) {
      const file = Array.isArray(skill.resources) ? skill.resources.find((r) => r.uri === skill.uri) : undefined;
      if (!file)
        throw new Error(`mcp skills/list gave ${skill.uri} no digest for its SKILL.md, so it cannot be verified`);
      entries.push({ uri: skill.uri, name: skill.frontmatter.name, digest: file.digest, size: file.size });
    }
    if (entries.length > limits.maxFiles) throw new Error(`mcp skills/list lists more than ${limits.maxFiles} skills`);
    cursor = page.nextCursor;
  } while (cursor);
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (totalBytes > limits.maxTotalBytes)
    throw new Error(`mcp skills/list lists ${totalBytes} bytes of skills, over ${limits.maxTotalBytes}`);
  return entries;
}

async function readSkillEntries(client: Client, entries: McpSkillEntry[]): Promise<McpSkill[]> {
  const skills: McpSkill[] = [];
  for (const entry of entries) {
    const { contents } = await client.readResource({ uri: entry.uri });
    const file = contents.find((content) => content.uri === entry.uri && "text" in content);
    if (!file || !("text" in file)) throw new Error(`mcp resources/read returned no text for ${entry.uri}`);
    if (Buffer.byteLength(file.text, "utf8") !== entry.size)
      throw new Error(`mcp resources/read returned ${entry.uri} at a size other than its listed ${entry.size} bytes`);
    skills.push({ ...entry, text: file.text });
  }
  return skills;
}

export type McpAuth =
  | { mode: "none" }
  | { mode: "bearer"; token: string }
  | { mode: "client-credentials"; clientId: string; clientSecret: string };

export type McpCallResult = CallToolResult & { toolsChanged?: true };

export interface McpClient {
  listTools(opts?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<McpListing>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<McpCallResult>;
}

export interface McpSkillClient {
  listSkills(limits: McpSkillLimits): Promise<McpSkillEntry[]>;
  readSkills(limits: McpSkillLimits): Promise<McpSkill[]>;
}

export function createMcpClient(opts: {
  url: string;
  auth: McpAuth;
  fetch?: AddressFetch;
  maxResponseBytes?: number;
}): McpClient & McpSkillClient {
  const trimmed = trimTrailingSlashes(opts.url);
  const endpoint = new URL(new URL(trimmed).pathname === "/" ? `${trimmed}/mcp` : trimmed);
  const { auth, maxResponseBytes } = opts;
  const listingBytes = maxResponseBytes ?? PACK_LIMITS.maxTotalBytes;
  const fetchFn = opts.fetch ?? publicFetch;
  const authProvider =
    auth.mode === "client-credentials"
      ? new ClientCredentialsProvider({
          clientId: auth.clientId,
          clientSecret: auth.clientSecret,
          expectedIssuer: new URL("/", endpoint).href,
        })
      : undefined;

  async function session<T>(
    op: string,
    work: (client: Client, signal: AbortSignal) => Promise<T>,
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
    clientOptions?: ClientOptions,
    maxBytes = maxResponseBytes,
  ): Promise<T> {
    const budget = maxBytes === undefined ? undefined : { bytes: maxBytes };
    const headers = { ...extraHeaders, ...(auth.mode === "bearer" ? { authorization: `Bearer ${auth.token}` } : {}) };
    const overflow = new AbortController();
    const stop = signal ? AbortSignal.any([signal, overflow.signal]) : overflow.signal;
    let detached = false;
    const transport = new StreamableHTTPClientTransport(endpoint, {
      ...(authProvider ? { authProvider } : {}),
      ...(Object.keys(headers).length ? { requestInit: { headers } } : {}),
      fetch: async (url, init) => {
        const target = new URL(url);
        if (endpoint.protocol === "https:" && target.protocol !== "https:")
          throw new Error(
            `${endpoint.origin} sent QM to ${target.origin}, and an https server's requests stay on https`,
          );
        const response = await fetchFn(url, {
          ...init,
          redirect: "error",
          signal: AbortSignal.any(
            [init?.signal, detached ? AbortSignal.timeout(CALL_TIMEOUT_MS) : stop].filter((s): s is AbortSignal => !!s),
          ),
        });
        if (!budget) return response;
        return boundedResponse(response, budget, () => {
          const error = new Error(`${new URL(url).origin} sent responses larger than ${maxBytes} bytes in all`);
          overflow.abort(error);
          return error;
        });
      },
    });
    const client = new Client({ name: "qm", version: "1.0.0" }, clientOptions);
    let opened = false;
    try {
      await client.connect(transport, { signal: stop });
      opened = true;
      return await work(client, stop);
    } catch (e) {
      const status = httpStatus(e);
      throw new McpCallError(`mcp ${op} failed${status ? ` (HTTP ${status})` : ""}`, {
        ...(status ? { status } : {}),
        ...(e instanceof OAuthError ? { code: e.errorCode } : {}),
        ...(opened
          ? {
              answered:
                e instanceof McpError
                  ? e.code !== ErrorCode.RequestTimeout && e.code !== ErrorCode.ConnectionClosed
                  : (status ?? 500) < 500,
            }
          : { unsent: true }),
        cause: e,
      });
    } finally {
      detached = stop.aborted;
      const end = async () => {
        await transport.terminateSession().catch(swallowAs("mcp: end session", undefined));
        await client.close();
      };
      if (detached) void end().catch(swallowAs("mcp: close", undefined));
      else await end();
    }
  }

  return {
    listTools: (opts) => {
      const deadline = new AbortController();
      const timer = setTimeout(
        () => deadline.abort(new Error(`${endpoint.origin} was still listing tools after ${CALL_TIMEOUT_MS} ms`)),
        CALL_TIMEOUT_MS,
      );
      return session(
        "tools/list",
        async (client, signal) => {
          const tools: McpRemoteTool[] = [];
          let cursor: string | undefined;
          do {
            const page = await client.listTools(cursor === undefined ? undefined : { cursor }, {
              signal,
              timeout: CALL_TIMEOUT_MS,
            });
            for (const t of page.tools)
              tools.push({
                name: t.name,
                description: t.description ?? "",
                inputSchema: t.inputSchema,
                ...(t.annotations ? { annotations: t.annotations } : {}),
              });
            cursor = page.nextCursor;
          } while (cursor);
          const about = (client.getServerVersion()?.description || client.getInstructions() || "").trim();
          return { tools, ...(about ? { about } : {}) };
        },
        opts?.headers,
        opts?.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal,
        NO_OUTPUT_VALIDATION,
        listingBytes,
      ).finally(() => clearTimeout(timer));
    },
    listSkills: (limits) => session("skills/list", (client) => listSkillEntries(client, limits)),
    readSkills: (limits) =>
      session("skills/list", async (client) => readSkillEntries(client, await listSkillEntries(client, limits))),
    async callTool(name, args, headers, signal) {
      let toolsChanged = false;
      const result = (await session(
        "tools/call",
        (client, stop) =>
          client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal: stop }),
        headers,
        signal,
        {
          listChanged: {
            tools: {
              autoRefresh: false,
              debounceMs: 0,
              onChanged: () => {
                toolsChanged = true;
              },
            },
          },
        },
      )) as CallToolResult;
      if (result.isError) {
        const code = errorCode(result);
        const detail =
          mcpResultText(result) ||
          (result.structuredContent ? JSON.stringify(result.structuredContent) : "(no detail)");
        throw new McpCallError(`mcp tool ${name} error: ${detail}`, { ...(code ? { code } : {}), answered: true });
      }
      return toolsChanged ? { ...result, toolsChanged: true } : result;
    },
  };
}
