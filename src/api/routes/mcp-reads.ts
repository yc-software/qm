import { isUtf8 } from "node:buffer";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { McpRead } from "../../../plugins/chassis/src/mcp-reads.ts";
import { MAX_FILE_PAGE_SIZE } from "../../files/file-artifact-store.ts";
import { MAX_SEARCH_HITS } from "../../sessions/entry-search.ts";
import { MAX_NOTEBOOK_SEARCH_HITS, searchAcrossScopes } from "../../memory/cross-scope.ts";
import { recallMemoryScopes } from "../../memory/policy.ts";
import { isUserItem } from "../../sessions/items.ts";
import { currentTranscriptMessages } from "../../sessions/message-revisions.ts";
import { DEFAULT_INLINE_TOKENS, inlineChars } from "../../sessions/tool-output.ts";
import { parseScopeId } from "../../types.ts";
import { collectBytes } from "../../util/bytes.ts";
import { reportFailure } from "../../util/errors.ts";
import { TAIL_WINDOW_ENTRY_CAP } from "../app-types.ts";
import { administersCron } from "../cron-administration.ts";
import { memoryForRequest } from "./memory-access.ts";
import { tenantOf, type ApiCtx } from "./route.ts";
import { audit, orgScope } from "./shared.ts";

export function result(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

export function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

const maxChunkBytes = Math.floor(inlineChars(DEFAULT_INLINE_TOKENS) / 4) * 3;
const offset = z.number().int().nonnegative().default(0);
const positive = z.number().int().positive();
const limit = positive.optional();
const id = z.string().min(1);

function chunk(bytes: Uint8Array, sizeBytes: number, start: number) {
  const data = Buffer.from(bytes);
  const encoding = isUtf8(data) && !data.includes(0) ? "utf8" : "base64";
  const end = start + data.length;
  return { sizeBytes, encoding, data: data.toString(encoding), nextOffset: end < sizeBytes ? end : null };
}

export function registerWorkspaceReads(server: McpServer, ctx: ApiCtx, reads: McpRead[]) {
  const { app, deps } = ctx;
  const capability = ctx.capability!;
  const { actorId, scopeId } = capability;
  const viewer = { actorId };
  const tenant = tenantOf(ctx);
  function read<T extends z.ZodRawShape>(
    name: string,
    description: string,
    inputSchema: T,
    fetch: (args: z.output<z.ZodObject<T>>) => Promise<object | null>,
  ) {
    const schema = z.object(inputSchema);
    server.registerTool<never, typeof schema>(
      name,
      { description, inputSchema: schema, annotations: { readOnlyHint: true } },
      async (args) => {
        try {
          const data = await fetch(args);
          return data ? result({ ...data }) : failure("Not found or unavailable to this account");
        } catch (error) {
          reportFailure("mcp: " + name, error);
          return failure("Could not read this resource from QM");
        }
      },
    );
  }

  if (reads.includes("files")) {
    read(
      "list_files",
      "List owned and shared files, optionally filtering by name.",
      {
        query: z.string().optional(),
        cursor: z.string().optional(),
        limit: positive.max(MAX_FILE_PAGE_SIZE).optional(),
      },
      ({ query, cursor, limit }) => app.listFilesForViewer(tenant, actorId, { nameQuery: query, cursor, limit }),
    );
    read(
      "read_file",
      "Read a file by ID. Decode each chunk using encoding and continue at nextOffset until null.",
      { id, offset },
      async ({ id, offset }) => {
        const file = await app.openFileForViewer(tenant, id, actorId, false, (size) =>
          size ? { start: Math.min(offset, size - 1), end: Math.min(size, offset + maxChunkBytes) - 1 } : undefined,
        );
        if (!file) return null;
        if (offset && offset >= file.sizeBytes) {
          file.stream.destroy();
          return null;
        }
        const { data } = await collectBytes(file.stream, { maxBytes: maxChunkBytes });
        return { name: file.name, mimetype: file.mimetype, etag: file.etag, ...chunk(data, file.sizeBytes, offset) };
      },
    );
  }

  if (reads.includes("skills")) {
    const skills = async () => (await app.listVisibleSkills(actorId, false)).flatMap(({ skill }) => skill ?? []);
    read("list_skills", "List available skills and their IDs.", {}, async () => ({
      skills: (await skills()).map(({ id, manifest, version }) => ({
        id,
        name: manifest.name,
        description: manifest.description,
        version,
      })),
    }));
    read("get_skill", "Read a visible skill's instructions and required capabilities.", { id }, async ({ id }) => {
      const skill = (await skills()).find((s) => s.id === id);
      if (!skill) return null;
      const { name, description, body, requiredCapabilities } = skill.manifest;
      return { id, name, description, body, requiredCapabilities, version: skill.version };
    });
  }

  if (reads.includes("memory")) {
    read(
      "search_memory",
      "Search personal and organization notebook facts by keyword.",
      { query: z.string().trim().min(1), limit: positive.max(MAX_NOTEBOOK_SEARCH_HITS).optional() },
      async ({ query, limit }) => {
        const scopes = recallMemoryScopes(deps.memoryPolicy, scopeId, [orgScope()]);
        const memory = await memoryForRequest(
          { ...ctx, capability: { ...capability, memory: { read: scopes, notebookOnly: true } } },
          "read",
        );
        if (!memory) return null;
        const facts = await searchAcrossScopes(memory, scopes, query, limit, { actorId });
        audit(ctx, {
          principalId: actorId,
          action: "memory.agent.search",
          resource: "memory",
          scopeLabel: scopes.join(","),
        });
        return { facts };
      },
    );
  }

  if (reads.includes("conversations")) {
    read(
      "search_conversations",
      "Find conversations by title or message text.",
      { query: z.string().trim().min(1), limit: positive.max(MAX_SEARCH_HITS).optional() },
      async ({ query, limit }) => ({
        hits: (await app.searchSessions(viewer, query, { limit })).map(({ sessionId, title, seq, createdAt }) => ({
          sessionId,
          title,
          seq,
          createdAt,
        })),
      }),
    );
    read(
      "get_conversation",
      `Read recent user messages and replies by session ID. Pages target ${TAIL_WINDOW_ENTRY_CAP} entries and keep turns together. Use nextBeforeSeq for older turns.`,
      { sessionId: id, tailTurns: positive.default(25), beforeSeq: limit },
      async ({ sessionId, ...window }) => {
        const found = await app.getSessionForViewer(sessionId, viewer, {
          ...window,
          messagePage: true,
        });
        if (!found) return null;
        const start = found.earlierItems ? found.items.findIndex(isUserItem) : 0;
        const items = start > 0 ? found.items.slice(start) : found.items;
        return {
          sessionId,
          title: found.session.title,
          messages: await currentTranscriptMessages(deps.sessions, sessionId, actorId, items, window.beforeSeq),
          nextBeforeSeq: found.earlierItems ? items[0]?.seq : null,
        };
      },
    );
  }

  if (reads.includes("cronRuns")) {
    read(
      "list_cron_runs",
      "Read run status, output and notes for a cron you can manage.",
      { id, limit },
      async ({ id, limit }) => {
        const cron = await app.getCron(id);
        if (!cron) return null;
        const owner = parseScopeId(cron.ownerScopeId);
        if (owner.kind === "personal" && !(await app.samePerson(owner.ref, actorId))) return null;
        if (!(await administersCron(app, cron, viewer))) return null;
        return app.listCronFires(id, { limit });
      },
    );
  }

  if (reads.includes("appSource")) {
    read(
      "get_web_app_source",
      "List saved source for an app you can edit. Supply path to read a file. Continue with the returned commit and nextOffset as offset until null.",
      { id, path: id.optional(), offset, commit: id.optional() },
      async ({ id, path, offset, commit }) => {
        const reader = await deps.deploy.sourceReader(id, viewer, scopeId);
        if (!reader || (commit && commit !== reader.commit) || (offset && !commit)) return null;
        if (!path) return { commit: reader.commit, tree: (await reader.source()).tree };
        const file = await reader.readChunk(path, offset, maxChunkBytes);
        return file ? { commit: reader.commit, path, ...chunk(file.data, file.sizeBytes, offset) } : null;
      },
    );
  }
}
