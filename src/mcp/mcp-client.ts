import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { McpError, type CallToolResult, type Implementation } from "@modelcontextprotocol/sdk/types.js";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import { withAbort } from "../util/async.ts";
import { boundedResponse } from "../util/bytes.ts";
import { hashId } from "../util/crypto.ts";
import { reportFailure, swallowAs } from "../util/errors.ts";
import { publicFetch, type AddressFetch } from "../util/network.ts";
import { trimTrailingSlashes } from "../util/text.ts";

const MAX_TOOLS = 5_000;
const LISTING_TTL_MS = 60_000;
const LISTING_CACHE_MAX = 1_000;
const CALL_TIMEOUT_MS = 300_000;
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
  readonly warnings: string[];
  readonly result: CallToolResult | undefined;
  constructor(
    message: string,
    detail: {
      status?: number;
      code?: string;
      unsent?: boolean;
      warnings?: string[];
      result?: CallToolResult;
      cause?: unknown;
    },
  ) {
    super(message, { cause: detail.cause });
    this.status = detail.status;
    this.code = detail.code;
    this.unsent = detail.unsent ?? false;
    this.warnings = detail.warnings ?? [];
    this.result = detail.result;
  }
}

export function mcpResultText(result: CallToolResult): string {
  const text = result.content
    .flatMap((c) => (c.type === "text" ? [c.text] : []))
    .join("\n")
    .trim();
  return text || (result.structuredContent == null ? "" : JSON.stringify(result.structuredContent));
}

export function metaWarnings(result: CallToolResult): string[] {
  const warnings: unknown[] = Array.isArray(result._meta?.warnings) ? result._meta.warnings : [];
  return warnings.map((warning) => `warning: ${JSON.stringify(warning)}`);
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

export interface McpServerText {
  about?: string;
  instructions?: string;
}

export interface McpListing extends McpServerText {
  tools: McpRemoteTool[];
}

function serverText(client: Client): McpServerText {
  const about = client.getServerVersion()?.description?.trim();
  const instructions = client.getInstructions()?.trim();
  return { ...(about ? { about } : {}), ...(instructions ? { instructions } : {}) };
}

interface ToolListing<T> {
  label: string;
  list(): Promise<T>;
}

export type ToolListings<T extends object = McpRemoteTool[]> = LRUCache<string, T, ToolListing<T>>;

export function failedListings(): LRUCache<string, true> {
  return new LRUCache<string, true>({ max: LISTING_CACHE_MAX, ttl: LISTING_TTL_MS });
}

export function toolListings<T extends object = McpRemoteTool[]>(): ToolListings<T> {
  return new LRUCache<string, T, ToolListing<T>>({
    max: LISTING_CACHE_MAX,
    ttl: LISTING_TTL_MS,
    allowStale: true,
    ignoreFetchAbort: true,
    noDeleteOnFetchRejection: true,
    fetchMethod: (_key, _stale, { context, options }) =>
      context.list().catch((error: unknown) => {
        if (options.allowStale) reportFailure(context.label, error);
        throw error;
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

export class McpSkillLimitError extends Error {}

interface McpSkillLimits {
  maxFiles: number;
  maxTotalBytes: number;
}

async function listSkillEntries(
  client: Client,
  limits: McpSkillLimits,
  signal: AbortSignal,
  maxResponseBytes: number,
): Promise<McpSkillEntry[]> {
  const entries: McpSkillEntry[] = [];
  let cursor: string | undefined;
  let listingBytes = 0;
  const cursorDigests = new Set<string>();
  let totalBytes = 0;
  do {
    const page = await client.request(
      { method: "skills/list", params: cursor === undefined ? {} : { cursor } },
      skillsPageSchema,
      { signal },
    );
    if (entries.length + page.skills.length > limits.maxFiles)
      throw new McpSkillLimitError(`mcp skills/list lists more than ${limits.maxFiles} skills`);
    listingBytes += Buffer.byteLength(JSON.stringify(page));
    if (listingBytes > maxResponseBytes)
      throw new McpSkillLimitError(`mcp skills/list listing exceeded ${maxResponseBytes} bytes across pages`);
    for (const skill of page.skills) {
      const file = Array.isArray(skill.resources) ? skill.resources.find((r) => r.uri === skill.uri) : undefined;
      if (!file)
        throw new Error(`mcp skills/list gave ${skill.uri} no digest for its SKILL.md, so it cannot be verified`);
      if (!Number.isSafeInteger(file.size) || file.size < 0)
        throw new Error("mcp skills/list requires a non-negative integer byte size for each SKILL.md");
      totalBytes += file.size;
      if (totalBytes > limits.maxTotalBytes)
        throw new McpSkillLimitError(
          `mcp skills/list lists ${totalBytes} bytes of skills, over ${limits.maxTotalBytes}`,
        );
      entries.push({ uri: skill.uri, name: skill.frontmatter.name, digest: file.digest, size: file.size });
    }
    cursor = page.nextCursor;
    if (cursor) {
      const digest = hashId([cursor], 64);
      if (cursorDigests.has(digest)) throw new McpSkillLimitError("mcp skills/list returned a repeated cursor");
      cursorDigests.add(digest);
    }
  } while (cursor);
  return entries;
}

async function readSkillEntries(
  client: Client,
  limits: McpSkillLimits,
  signal: AbortSignal,
  maxResponseBytes: number,
): Promise<McpSkill[]> {
  const entries = await listSkillEntries(client, limits, signal, maxResponseBytes);
  const skills: McpSkill[] = [];
  let remaining = limits.maxTotalBytes;
  for (const entry of entries) {
    const { contents } = await client.readResource({ uri: entry.uri }, { signal });
    const file = contents.find((content) => content.uri === entry.uri && "text" in content);
    if (!file || !("text" in file)) throw new Error(`mcp resources/read returned no text for ${entry.uri}`);
    const bytes = Buffer.byteLength(file.text, "utf8");
    remaining -= bytes;
    if (remaining < 0)
      throw new McpSkillLimitError(`mcp resources/read exceeded ${limits.maxTotalBytes} bytes of skills`);
    if (bytes !== entry.size)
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

type McpToolCall = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<CallToolResult>;

export interface McpToolSession {
  callTools<T>(work: (call: McpToolCall) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

function toolError(name: string, result: CallToolResult): McpCallError {
  const code = errorCode(result);
  return new McpCallError(`mcp tool ${name} error: ${mcpResultText(result) || "(no detail)"}`, {
    ...(code ? { code } : {}),
    warnings: metaWarnings(result),
    result,
  });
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
  checkServer?: (info?: Implementation) => void;
}): McpClient & McpSkillClient & McpToolSession {
  const trimmed = trimTrailingSlashes(opts.url);
  const endpoint = new URL(new URL(trimmed).pathname === "/" ? `${trimmed}/mcp` : trimmed);
  const { auth, maxResponseBytes } = opts;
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
    onToolsChanged?: () => void,
    deadline?: AbortSignal,
  ): Promise<T> {
    const headers = { ...extraHeaders, ...(auth.mode === "bearer" ? { authorization: `Bearer ${auth.token}` } : {}) };
    const overflow = new AbortController();
    const stop = AbortSignal.any([signal, deadline, overflow.signal].filter((s): s is AbortSignal => !!s));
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
            [init?.signal, detached ? (deadline ?? AbortSignal.timeout(CALL_TIMEOUT_MS)) : stop].filter(
              (s): s is AbortSignal => !!s,
            ),
          ),
        });
        if (maxResponseBytes === undefined) return response;
        return boundedResponse(response, maxResponseBytes, () => {
          const error = new Error(`${new URL(url).origin} sent a response larger than ${maxResponseBytes} bytes`);
          overflow.abort(error);
          return error;
        });
      },
    });
    const client = new Client(
      { name: "qm", version: "1.0.0" },
      onToolsChanged
        ? { listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: onToolsChanged } } }
        : undefined,
    );
    let opened = false;
    try {
      await client.connect(transport, { signal: stop });
      opts.checkServer?.(client.getServerVersion());
      opened = true;
      return await work(client, stop);
    } catch (e) {
      detached = deadline !== undefined;
      if (e instanceof McpSkillLimitError || e instanceof McpCallError) throw e;
      if (deadline && overflow.signal.reason instanceof Error)
        throw new McpSkillLimitError(overflow.signal.reason.message, { cause: e });
      const status = httpStatus(e);
      const rpcCode = e instanceof McpError ? envelopeOf(e.data).code : undefined;
      throw new McpCallError(`mcp ${op} failed${status ? ` (HTTP ${status})` : ""}`, {
        ...(status ? { status } : {}),
        ...(e instanceof OAuthError ? { code: e.errorCode } : {}),
        ...(rpcCode ? { code: rpcCode } : {}),
        ...(opened ? {} : { unsent: true }),
        cause: e,
      });
    } finally {
      detached ||= stop.aborted;
      const end = async () => {
        if (!deadline?.aborted) await transport.terminateSession().catch(swallowAs("mcp: end session", undefined));
        await client.close();
      };
      if (detached) void end().catch(swallowAs("mcp: close", undefined));
      else await end();
    }
  }

  async function skillSession<T>(
    limits: McpSkillLimits,
    work: (client: Client, limits: McpSkillLimits, signal: AbortSignal, maxResponseBytes: number) => Promise<T>,
  ): Promise<T> {
    if (maxResponseBytes === undefined) throw new Error("mcp skills/list requires a response byte limit");
    const serialSyncDeadline = AbortSignal.timeout(CALL_TIMEOUT_MS);
    return withAbort(
      () =>
        session(
          "skills/list",
          (client, signal) => work(client, limits, signal, maxResponseBytes),
          {},
          undefined,
          undefined,
          serialSyncDeadline,
        ),
      serialSyncDeadline,
    ).catch((e: unknown) => {
      if (serialSyncDeadline.aborted && e === serialSyncDeadline.reason)
        throw new McpSkillLimitError(
          `mcp skill session exceeded one call budget (${CALL_TIMEOUT_MS} ms shared across setup, pages, reads and cleanup)`,
          { cause: e },
        );
      throw e;
    });
  }

  return {
    listTools: (opts) =>
      session(
        "tools/list",
        async (client, signal) => {
          const tools: McpRemoteTool[] = [];
          const cursors = new Set<string>();
          let cursor: string | undefined;
          let bytes = 0;
          do {
            const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal });
            for (const t of page.tools) {
              const tool = {
                name: t.name,
                description: t.description ?? "",
                inputSchema: t.inputSchema,
                ...(t.annotations ? { annotations: t.annotations } : {}),
              };
              bytes += Buffer.byteLength(JSON.stringify(tool));
              tools.push(tool);
            }
            if (maxResponseBytes !== undefined && bytes > maxResponseBytes)
              throw new Error(`${endpoint.origin} listed tools larger than ${maxResponseBytes} bytes in all`);
            cursor = page.nextCursor;
            if (cursor && cursors.has(cursor))
              throw new Error(`${endpoint.origin} sent the same tool list cursor twice`);
            if (cursor) cursors.add(cursor);
          } while (cursor && tools.length < MAX_TOOLS);
          if (cursor || tools.length > MAX_TOOLS)
            console.warn(
              `[mcp] ${endpoint.origin} lists more than ${MAX_TOOLS} tools; QM keeps the first ${MAX_TOOLS}`,
            );
          return { tools: tools.slice(0, MAX_TOOLS), ...serverText(client) };
        },
        opts?.headers,
        opts?.signal,
      ),
    listSkills: (limits) => skillSession(limits, listSkillEntries),
    readSkills: (limits) => skillSession(limits, readSkillEntries),
    async callTool(name, args, headers, signal) {
      let toolsChanged = false;
      const result = (await session(
        "tools/call",
        (client, stop) =>
          client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS, signal: stop }),
        headers,
        signal,
        () => {
          toolsChanged = true;
        },
      )) as CallToolResult;
      if (result.isError) throw toolError(name, result);
      return toolsChanged ? { ...result, toolsChanged: true } : result;
    },
    callTools: (work, signal) =>
      session(
        "tools/call",
        (client, stop) =>
          work(async (name, args, callSignal) => {
            const result = (await client.callTool({ name, arguments: args }, undefined, {
              timeout: CALL_TIMEOUT_MS,
              signal: callSignal ? AbortSignal.any([stop, callSignal]) : stop,
            })) as CallToolResult;
            if (result.isError) throw toolError(name, result);
            return result;
          }),
        undefined,
        signal,
      ),
  };
}
