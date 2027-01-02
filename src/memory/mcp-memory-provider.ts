import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  McpCallError,
  mcpEnvelope,
  mcpResultText,
  metaWarnings,
  providerCode,
  toolListings,
  type McpClient,
  type McpRemoteTool,
} from "../mcp/mcp-client.ts";
import { TimeoutError, withTimeout } from "../util/async.ts";
import { hashId } from "../util/crypto.ts";
import { reportFailure, reportFailureAs } from "../util/errors.ts";
import { attestedPerson, attestedActorHeaders, OutsideAudience, ownPrivateConversation } from "../directory/person.ts";
import { isPage } from "./brain-card.ts";
import { MemoryRecallWithheld } from "./disclosure.ts";
import { queryMatcher, type MemoryRecallContext, type MemoryService } from "./memory-service.ts";
import type { MemoryCandidate } from "./facts.ts";
import {
  DENIED_CODES,
  failedOutcome,
  MAX_FACTS_PER_WRITE,
  MemoryWriteUnconfirmed,
  reportEnvelope,
  requestKey,
  withEnvelope,
} from "./provider-outcome.ts";
import type { McpMemoryOperationConfig } from "./provider-config.ts";
import { RECALL_MESSAGE_CHARS } from "./semantic-recall.ts";
import { flatText } from "../util/text.ts";
import { isObj } from "../util/objects.ts";

const MAX_PROVENANCE_CHARS = 200;

export type McpMemoryOperation = Omit<McpMemoryOperationConfig, "auth"> & { client: McpClient; timeoutMs: number };

const ACTING_USER = "acting_user";
const WRITE_RECEIPT_TOOL = "get_write_request";
const PENDING_STATES = new Set(["queued", "running", "recovering"]);

export const SCOPE_READ_LOOKUPS: ReadonlyMap<string, "source_id" | "source_ids"> = new Map([
  ["context_pack", "source_id"],
  ["entity", "source_id"],
  ["find_experts", "source_ids"],
  ["get_backlinks", "source_id"],
  ["get_page", "source_id"],
  ["get_timeline", "source_id"],
  ["query", "source_id"],
  ["volunteer_context", "source_ids"],
  ["whois", "source_id"],
]);
const SOURCE_CHOICES = ["source_id", "source_ids", "all_sources", "prefer_source_id", "session_id", "entity_refs"];

function scopeLookup(tool: McpRemoteTool): McpRemoteTool[] {
  if (!SCOPE_READ_LOOKUPS.has(tool.name)) return [];
  const properties = isObj(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  return [
    {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !SOURCE_CHOICES.includes(name))),
      },
    },
  ];
}

function scopeLookupArgs(tool: string, args: Record<string, unknown>, sourceId: string | undefined) {
  const sourceArg = SCOPE_READ_LOOKUPS.get(tool);
  if (!sourceArg || !sourceId) throw new OutsideAudience("memory provider");
  const sent = Object.fromEntries(Object.entries(args).filter(([name]) => !SOURCE_CHOICES.includes(name)));
  return { ...sent, [sourceArg]: sourceArg === "source_id" ? sourceId : [sourceId] };
}

const namesAnotherSource = (value: unknown, sourceId: string): boolean =>
  Array.isArray(value)
    ? value.some((entry) => namesAnotherSource(entry, sourceId))
    : isObj(value) &&
      Object.entries(value).some(([key, entry]) =>
        key === "source_id" || key.endsWith("_source_id")
          ? typeof entry === "string" && entry !== sourceId
          : namesAnotherSource(entry, sourceId),
      );

function confirmScopeRead(result: CallToolResult, sourceId?: string): CallToolResult {
  const access = result._meta?.access;
  if (!isObj(access))
    throw new McpCallError("Scope read is missing its applied access record", { code: "invalid_scope_read" });
  if (
    access.member !== null ||
    access.audience !== null ||
    access.actor !== undefined ||
    !Array.isArray(access.groups) ||
    access.groups.length !== 0 ||
    access.relaxation !== "none"
  )
    throw new McpCallError(
      "Scope read reported a member, group, audience, attested identity or relaxed access; check the client's --attest-read scope setting",
      { code: "invalid_scope_read" },
    );
  if (!sourceId) return result;
  if (!isObj(result.structuredContent))
    throw new McpCallError("Scope read answered without a structured result to check against its source", {
      code: "invalid_scope_read",
    });
  if (namesAnotherSource(result.structuredContent, sourceId))
    throw new McpCallError("Scope read answered with a row from a source other than the one it was asked for", {
      code: "invalid_scope_read",
    });
  return { ...result, content: [] };
}
const UNPUBLISHED_STATES = new Set(["conflict", "failed", "cancelled"]);

export function lookupText(result: CallToolResult): string {
  return [mcpResultText(result), ...metaWarnings(result)].filter(Boolean).join("\n");
}

function refuseDenied(result: CallToolResult, tool: string, { quote }: { quote: boolean }): void {
  const { code } = mcpEnvelope(result);
  if (!code || !DENIED_CODES.has(code)) return;
  if (!quote) throw new McpCallError(`memory provider refused ${tool} (${code})`, { code });
  throw new McpCallError(`memory provider refused ${tool} (${code}): ${mcpResultText(result)}`, {
    code,
    warnings: metaWarnings(result),
  });
}

interface ProviderFact {
  id: string;
  text: string;
  date?: unknown;
  kind?: unknown;
  arm?: unknown;
}

const hasBlank = (value: string) => /[\s\u0085]/.test(value);

function providerFacts(result: CallToolResult): ProviderFact[] | undefined {
  const facts = (result.structuredContent as { facts?: unknown } | undefined)?.facts;
  if (facts === undefined) return undefined;
  if (!Array.isArray(facts))
    throw new McpCallError(`memory provider returned facts as ${facts === null ? "null" : typeof facts}, not a list`, {
      code: "malformed_fact",
    });
  facts.forEach((fact: Partial<ProviderFact> | null, index) => {
    if (typeof fact?.id !== "string" || typeof fact.text !== "string")
      throw new McpCallError(
        `memory provider returned fact ${index} with id ${typeof fact?.id} and text ${typeof fact?.text}; both must be strings`,
        { code: "malformed_fact" },
      );
    if (!fact.id || hasBlank(fact.id))
      throw new McpCallError(`memory provider returned fact ${index} with an id that is empty or holds whitespace`, {
        code: "malformed_fact",
      });
  });
  return (facts as ProviderFact[]).map((fact) => ({ ...fact, text: flatText(fact.text) })).filter((fact) => fact.text);
}

const pageText = (page: unknown): string | undefined =>
  isPage(page) && typeof page.chunk_text === "string" && flatText(page.chunk_text)
    ? flatText(`${page.source_id}:${page.slug} — ${page.chunk_text}`)
    : undefined;

const providerQueryRows = (result: CallToolResult): MemoryCandidate[] => {
  const results = (result.structuredContent as { results?: unknown } | undefined)?.results;
  return (Array.isArray(results) ? results : []).flatMap((row: unknown): MemoryCandidate[] => {
    if (isObj(row) && row.result_type === "fact") {
      if (typeof row.fact_id !== "string" || !row.fact_id || hasBlank(row.fact_id)) return [];
      const text = typeof row.chunk_text === "string" ? flatText(row.chunk_text) : "";
      return text ? [{ ref: row.fact_id, claim: text, text }] : [];
    }
    const page = pageText(row);
    return page ? [{ claim: page, text: page }] : [];
  });
};

const plainLines = (result: CallToolResult, maxChars: number | undefined): MemoryCandidate[] => {
  const text = mcpResultText(result);
  return (maxChars && text.length > maxChars ? text.slice(0, maxChars) : text)
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => ({ text: line }));
};

interface ProviderRead {
  result: CallToolResult;
  ranked: MemoryCandidate[];
  rankedError?: unknown;
}

const stamped = (fact: ProviderFact) => {
  const stamp = [fact.date, fact.kind]
    .filter((part) => typeof part === "string")
    .map(flatText)
    .filter(Boolean)
    .join("; ");
  return stamp ? `(${stamp}) ${fact.text}` : fact.text;
};

export function createMcpMemoryProvider(
  opts: {
    read: McpMemoryOperation;
    write?: McpMemoryOperation;
    forget?: McpMemoryOperation;
    label?: string;
    scopeRead?: true;
  } & ({ attestActor?: false } | { attestActor: true; url: string }),
): MemoryService {
  const attest = (
    actorId: string | undefined,
    scopeId: string,
    audienceScopeId: string | undefined,
    scoped = false,
  ) => {
    const person = opts.attestActor ? attestedPerson(actorId, "memory provider") : actorId;
    if (opts.attestActor && !(opts.scopeRead ? scoped : ownPrivateConversation(actorId, scopeId, audienceScopeId)))
      throw new OutsideAudience("memory provider");
    return { person, headers: opts.attestActor && person ? attestedActorHeaders(person) : undefined };
  };

  const listings = toolListings();
  const memoryTools = new Set([opts.read.tool, opts.write?.tool, opts.forget?.tool, WRITE_RECEIPT_TOOL]);
  const label = `memory provider ${opts.label}: tools/list`;
  const lookupTools = async (
    scopeId: string,
    actorId: string | undefined,
    audienceScopeId: string | undefined,
    allowStale: boolean,
  ) => {
    const { person, headers } = attest(actorId, scopeId, audienceScopeId, opts.scopeRead);
    const listed = await listings
      .fetch(person!, {
        allowStale,
        context: {
          label,
          list: () =>
            opts.read.client
              .listTools({
                headers: headers!,
                signal: AbortSignal.timeout(opts.read.timeoutMs),
              })
              .then(
                ({ tools }) => tools,
                (error: unknown) => {
                  if (failedOutcome(error).outcome !== "denied") throw error;
                  return reportFailureAs(label, [])(error);
                },
              ),
        },
      })
      .catch((error: unknown) => {
        if (!allowStale) throw error;
        listings.set(person!, []);
        return [];
      });
    const offered = (listed ?? []).filter(
      (tool) => tool.annotations?.readOnlyHint === true && !memoryTools.has(tool.name),
    );
    return opts.scopeRead ? offered.flatMap(scopeLookup) : offered;
  };

  const call = async (
    op: Pick<McpMemoryOperation, "client" | "tool" | "timeoutMs">,
    args: Record<string, unknown>,
    actorArgs: readonly string[],
    actorId: string | undefined,
    scopeId: string,
    audienceScopeId: string | undefined,
    deadline: number | undefined,
    signal?: AbortSignal,
  ) => {
    const named = args[SCOPE_READ_LOOKUPS.get(op.tool) ?? "source_id"];
    const scoped =
      (op.tool === "memory_recall" || SCOPE_READ_LOOKUPS.has(op.tool)) &&
      named !== undefined &&
      [named].flat().every((source) => typeof source === "string" && !!source) &&
      [named].flat().length > 0;
    const { person, headers } = attest(actorId, scopeId, audienceScopeId, scoped);
    if (person) for (const arg of actorArgs) args[arg] = person;
    const stop = new AbortController();
    const send = () =>
      op.client.callTool(op.tool, args, headers, signal ? AbortSignal.any([stop.signal, signal]) : stop.signal);
    const ms = deadline === undefined ? undefined : deadline - Date.now();
    if (ms !== undefined && ms <= 0) throw new TimeoutError(`memory provider timed out after ${op.timeoutMs}ms`);
    const result = await (ms === undefined ? send() : withTimeout(send, ms, "memory provider")).finally(() =>
      stop.abort(),
    );
    if (result.toolsChanged && person) listings.delete(person);
    reportEnvelope(mcpEnvelope(result));
    return result;
  };

  const read = async (
    scopeId: string,
    query: string,
    context?: MemoryRecallContext,
    pagesLimit?: number,
  ): Promise<ProviderRead> => {
    const op = opts.read;
    const question = context?.input?.trim().slice(0, RECALL_MESSAGE_CHARS) || query;
    const deadline = (context?.startedAt ?? Date.now()) + op.timeoutMs;
    const ask = (tool: string, args: Record<string, unknown>, actorArgs: readonly string[]) =>
      call(
        { ...op, tool },
        {
          [op.queryArg ?? "query"]: question,
          ...(op.scopeArg ? { [op.scopeArg]: scopeId } : {}),
          ...(opts.scopeRead ? { source_id: context?.sourceId } : {}),
          ...args,
        },
        actorArgs,
        context?.actorId,
        scopeId,
        context?.audienceScopeId,
        deadline,
      );
    const maxChars = context?.maxChars;
    const pagesTool = question ? op.pagesTool : undefined;
    const [facts, ranked] = await Promise.allSettled([
      ask(op.tool, maxChars && op.maxCharsArg ? { [op.maxCharsArg]: maxChars } : {}, [op.actorArg ?? ACTING_USER]),
      pagesTool
        ? withEnvelope(() =>
            ask(
              pagesTool,
              { return_unit: "chunk", ...(pagesLimit && pagesLimit > 0 ? { limit: pagesLimit } : {}) },
              [],
            ),
          ).then(({ value }) => {
            refuseDenied(value, pagesTool, { quote: false });
            return providerQueryRows(value);
          })
        : [],
    ]);
    if (facts.status === "rejected")
      throw facts.reason instanceof OutsideAudience ? new MemoryRecallWithheld(scopeId) : facts.reason;
    if (mcpEnvelope(facts.value).code === "actor_unlinked") return { result: { content: [] }, ranked: [] };
    refuseDenied(facts.value, op.tool, { quote: false });
    if (opts.scopeRead) {
      confirmScopeRead(facts.value);
      const rows = facts.value.structuredContent?.facts;
      if (!Array.isArray(rows))
        throw new McpCallError(`Scope recall returned facts of type ${typeof rows}, not a list`, {
          code: "malformed_fact",
        });
      const invalid = rows.findIndex((row) => row?.arm !== "ranked" || row.own_page !== false);
      if (invalid >= 0)
        throw new McpCallError(
          `Scope recall fact ${invalid} was not a ranked, non-member fact (ranked=${rows[invalid]?.arm === "ranked"}, own_page=false: ${rows[invalid]?.own_page === false})`,
          { code: "malformed_fact" },
        );
    }
    return {
      result: facts.value,
      ranked: ranked.status === "fulfilled" ? ranked.value : [],
      ...(ranked.status === "rejected" ? { rankedError: ranked.reason } : {}),
    };
  };

  const rows = (
    { result, ranked }: ProviderRead,
    maxChars: number | undefined,
    bullet: string,
    searchQuery?: string,
  ): MemoryCandidate[] => {
    const facts = providerFacts(result);
    const factRow = (fact: ProviderFact): MemoryCandidate => ({
      ref: fact.id,
      claim: fact.text,
      text: `${bullet}${stamped(fact)}`,
    });
    const found: MemoryCandidate[] = [];
    if (searchQuery !== undefined) {
      const matches = queryMatcher(searchQuery);
      const factById = new Map(facts?.map((fact) => [fact.id, fact]));
      const seen = new Set<string>();
      for (const row of ranked) {
        if (row.ref !== undefined) {
          if (seen.has(row.ref)) continue;
          seen.add(row.ref);
          const fact = factById.get(row.ref);
          found.push(fact ? factRow(fact) : { ...row, text: `${bullet}${row.text}` });
        } else {
          found.push({ ...row, text: `${bullet}${row.text}` });
        }
      }
      if (facts) {
        for (const fact of facts) {
          if (seen.has(fact.id)) continue;
          if (matches && fact.arm === "own" && !matches(fact.text)) continue;
          seen.add(fact.id);
          found.push(factRow(fact));
        }
      } else {
        found.push(...plainLines(result, maxChars));
      }
    } else {
      found.push(...(facts ? facts.map(factRow) : plainLines(result, maxChars)));
      for (const row of ranked) {
        if (row.ref === undefined) found.push({ claim: row.claim, text: `${bullet}${row.text}` });
      }
    }
    const fitting: MemoryCandidate[] = [];
    let room = (maxChars || Infinity) + 1;
    for (const row of found) {
      if (row.text.length + 1 > room) continue;
      room -= row.text.length + 1;
      fitting.push(row);
    }
    return fitting;
  };

  return {
    attestActor: opts.attestActor ?? false,
    async recall(scopeId, context) {
      if ((opts.scopeRead || context?.input !== undefined) && !context?.input?.trim())
        throw new MemoryRecallWithheld(scopeId);
      const result = await read(scopeId, context?.query ?? "", context);
      if (result.rankedError !== undefined)
        reportFailure(`memory provider ${opts.label}: ${opts.read.pagesTool}`, result.rankedError);
      return rows(result, context?.maxChars, "- ");
    },

    async capture(scopeId, facts, at, by, context) {
      const op = opts.write;
      if (!op) throw new Error("memory provider write is not configured");
      const actor = by?.actorId;
      const provenance = (context?.conversationScopeId ?? scopeId).slice(0, MAX_PROVENANCE_CHARS);
      const size = op.factsArg ? MAX_FACTS_PER_WRITE : facts.length;
      const deadline = Date.now() + op.timeoutMs;
      for (let start = 0; start < facts.length; start += size) {
        const batch = facts.slice(start, start + size);
        const args: Record<string, unknown> = op.factsArg
          ? { [op.factsArg]: batch.map((fact) => ({ fact, provenance })) }
          : { [op.contentArg ?? "content"]: batch.join("\n") };
        if (!start && context?.input && op.inputArg) args[op.inputArg] = context.input;
        if (!start && context?.reply && op.replyArg) args[op.replyArg] = context.reply;
        if (op.capturedAtArg) args[op.capturedAtArg] = at;
        if (op.sourceArg) args[op.sourceArg] = context?.mode ?? "explicit";
        if (context?.idempotencyKey && op.idempotencyArg)
          args[op.idempotencyArg] = start ? `${context.idempotencyKey}:${start / size}` : context.idempotencyKey;
        if (op.scopeArg) args[op.scopeArg] = scopeId;
        refuseDenied(
          await call(op, args, [op.actorArg ?? ACTING_USER], actor, scopeId, context?.audienceScopeId, deadline),
          op.tool,
          { quote: false },
        );
      }
      return facts.length;
    },

    async query(scopeId, q, limit = 20, context) {
      const result = await read(scopeId, q, context, limit);
      const hits = rows(result, context?.maxChars, "", opts.read.pagesTool ? q : undefined).slice(0, limit);
      if (result.rankedError !== undefined) {
        if (!hits.length) throw result.rankedError;
        reportFailure(`memory provider ${opts.label}: ${opts.read.pagesTool}`, result.rankedError);
      }
      return hits;
    },

    read: async (scopeId) => mcpResultText((await read(scopeId, "")).result),

    ...(opts.attestActor
      ? {
          brain: { endpoint: hashId([opts.url]), timeoutMs: opts.read.timeoutMs },
          lookupTools: (scopeId, { actorId, audienceScopeId }, { allowStale }) =>
            lookupTools(scopeId, actorId, audienceScopeId, allowStale),
          lookup: async (scopeId, tool, args, by, context) => {
            const result = await call(
              { ...opts.read, tool },
              opts.scopeRead ? scopeLookupArgs(tool, args, context?.sourceId) : { ...args },
              [opts.read.actorArg ?? ACTING_USER, ACTING_USER].filter((arg) => Object.hasOwn(args, arg)),
              by?.actorId,
              scopeId,
              context?.audienceScopeId,
              context?.startedAt === undefined ? undefined : context.startedAt + opts.read.timeoutMs,
              context?.signal,
            );
            refuseDenied(result, tool, { quote: !opts.scopeRead });
            return opts.scopeRead ? confirmScopeRead(result, context?.sourceId) : result;
          },
        }
      : {}),

    ...(opts.forget
      ? {
          async delete(scopeId, ids, by, context) {
            const op = opts.forget!;
            const deadline = (context?.startedAt ?? Date.now()) + op.timeoutMs;
            for (const id of ids) {
              const factId = Number(id);
              if (!Number.isSafeInteger(factId) || factId < 0 || String(factId) !== id)
                throw new McpCallError(`memory provider fact ids are whole numbers, not ${JSON.stringify(id)}`, {
                  code: "fact_not_found",
                });
              const args: Record<string, unknown> = { id: factId };
              if (context?.idempotencyKey && op.idempotencyArg)
                args[op.idempotencyArg] = requestKey(context.idempotencyKey, id);
              const result = await call(op, args, [], by?.actorId, scopeId, context?.audienceScopeId, deadline).catch(
                (error: unknown) => {
                  if (error instanceof McpCallError && error.code === "fact_already_expired") return undefined;
                  throw error;
                },
              );
              if (!result) continue;
              const state = (result.structuredContent as { state?: unknown } | undefined)?.state;
              if (state === "committed") continue;
              if (typeof state === "string" && UNPUBLISHED_STATES.has(state))
                throw new McpCallError(`memory provider ${op.tool} ended ${state}: ${mcpResultText(result)}`, {
                  code: state,
                });
              if (typeof state !== "string" || !PENDING_STATES.has(state))
                throw new MemoryWriteUnconfirmed(providerCode(state) ?? "no_state", mcpResultText(result));
              reportEnvelope({ status: "pending", code: state });
            }
          },
        }
      : {}),
  };
}
