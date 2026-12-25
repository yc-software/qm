import { boundSourceReadable, disclosedMemory, MemoryRecallWithheld, type MemoryDisclosure } from "./disclosure.ts";
import { isSharedScope, isSystemActor, parseScopeId, type ScopeId, type ScopeKind } from "../types.ts";
import { McpCallError, type McpEnvelope } from "../mcp/mcp-client.ts";
import {
  brainActsAsPerson,
  changesNotebookOnly,
  readMemoryNotebook,
  readMemoryNotebooks,
  type MemoryProviderOutcome,
  type MemoryRecallContext,
  type MemoryService,
  type RoomNotesInput,
  resolveIds,
} from "./memory-service.ts";
import { MemoryForgetRefused, type MemoryCandidate } from "./facts.ts";
import {
  changeFailure,
  failedOutcome,
  forgetKnown,
  MAX_FACTS_PER_WRITE,
  problemLine,
  problemOf,
  strictFailure,
  withEnvelope,
} from "./provider-outcome.ts";
import { errMessage, reportFailure } from "../util/errors.ts";
import { quotedData } from "../util/text.ts";
import { OutsideAudience, ownPrivateConversation } from "../directory/person.ts";

export type MemoryCapturePolicy = "off" | "explicit" | "automatic";

export interface MemoryProviderRoute {
  provider: string;
  scopes: readonly (ScopeKind | ScopeId)[];
  sourceId?: string;
  recall?: boolean;
  capture?: MemoryCapturePolicy;
  manage?: boolean;
  label?: string;
  failOpen?: boolean;
}

function matches(route: MemoryProviderRoute, scopeId: ScopeId): boolean {
  const kind = parseScopeId(scopeId).kind;
  return route.scopes.some((scope) => scope === scopeId || scope === kind);
}

export const providerRef = (provider: string, ref: string) => `${provider}:${ref}`;

export const brainRefused = (reason: string) => new Error(`[brain_refused] ${reason} Nothing was sent.`);

function parseProviderRef(value: string): { provider: string; ref: string } | undefined {
  const at = value.indexOf(":");
  return at < 0 ? undefined : { provider: value.slice(0, at), ref: value.slice(at + 1) };
}

function captureAllowed(policy: MemoryCapturePolicy | undefined, mode: "explicit" | "automatic"): boolean {
  if (policy === "automatic") return true;
  return policy === "explicit" && mode === "explicit";
}

function settleChange(added: unknown, envelope: McpEnvelope): Pick<MemoryProviderOutcome, "outcome" | "added"> {
  return {
    outcome: envelope.status === "pending" ? "pending" : "committed",
    ...(typeof added === "number" ? { added } : {}),
  };
}

export function createRoutedMemoryService(opts: {
  providers: Readonly<Record<string, MemoryService>>;
  routes: readonly MemoryProviderRoute[];
  disclosure?: MemoryDisclosure;
  onError?: (error: unknown, provider: string, operation: "recall" | "query" | "capture" | "forget" | "lookup") => void;
}): MemoryService {
  const routesFor = (scopeId: ScopeId): MemoryProviderRoute[] => opts.routes.filter((route) => matches(route, scopeId));
  const providerFor = (route: MemoryProviderRoute): MemoryService => {
    const provider = opts.providers[route.provider];
    if (!provider) throw new Error(`unknown memory provider: ${route.provider}`);
    return provider;
  };
  const tagged = (route: MemoryProviderRoute, rows: MemoryCandidate[]): MemoryCandidate[] =>
    route.provider === "default"
      ? rows
      : rows.map(({ ref, ...row }) => ({
          ...row,
          ...(ref === undefined || !opts.providers[route.provider]?.delete
            ? {}
            : { ref: providerRef(route.provider, ref) }),
          source: {
            provider: route.provider,
            label: route.label ?? route.provider,
            ...(route.sourceId ? { turnLocal: true as const } : {}),
          },
        }));
  const recallRoutes = (scopeId: ScopeId): MemoryProviderRoute[] =>
    routesFor(scopeId).filter((route) => route.recall !== false);
  const speaksInRoom = (reader?: { actorId?: string; audienceScopeId?: ScopeId }): boolean => {
    const access = opts.disclosure;
    return (
      !!access?.sharedRead &&
      reader?.actorId === access.actor.id &&
      !isSystemActor(reader.actorId) &&
      reader.audienceScopeId === access.targetScope &&
      isSharedScope(access.targetScope)
    );
  };
  const readContext = (route: MemoryProviderRoute, scopeId: ScopeId, context?: MemoryRecallContext) => {
    if (!route.sourceId) return context;
    if (!speaksInRoom(context)) throw new MemoryRecallWithheld(scopeId);
    return { ...context, sourceId: route.sourceId };
  };
  const roomReads = async (scopeId: ScopeId, reader?: { actorId?: string; audienceScopeId?: ScopeId }) =>
    speaksInRoom(reader) && boundSourceReadable(opts.disclosure!, scopeId);
  const brainRoutes = (scopeId: ScopeId): MemoryProviderRoute[] =>
    recallRoutes(scopeId)
      .filter((route) => opts.providers[route.provider]?.brain)
      .filter((route, index, all) => all.findIndex((other) => other.provider === route.provider) === index);
  const managerRoute = (scopeId: ScopeId): MemoryProviderRoute | undefined =>
    routesFor(scopeId).find((candidate) => candidate.manage !== false);
  const managerFor = (scopeId: ScopeId): MemoryService | undefined => {
    const route = managerRoute(scopeId);
    return route ? providerFor(route) : undefined;
  };
  async function attempt<T>(
    route: MemoryProviderRoute,
    scopeId: ScopeId,
    operation: "recall" | "query" | "capture" | "forget",
    context: Pick<MemoryRecallContext, "report"> | undefined,
    run: () => Promise<T>,
    settle: (value: T, envelope: McpEnvelope) => Pick<MemoryProviderOutcome, "outcome" | "added">,
    fallback: T,
  ): Promise<{ value: T; error?: unknown }> {
    const started = Date.now();
    const report = (fields: Omit<MemoryProviderOutcome, "provider" | "scope" | "ms">) =>
      context?.report?.({ provider: route.provider, scope: scopeId, ms: Date.now() - started, ...fields });
    try {
      const { value, envelope } = await withEnvelope(run);
      report({ ...settle(value, envelope), ...(envelope.code ? { code: envelope.code } : {}) });
      return { value };
    } catch (error) {
      if (error instanceof MemoryRecallWithheld) return { value: fallback };
      const failed = failedOutcome(error);
      if (error instanceof OutsideAudience) {
        report(failed);
        opts.onError?.(error, route.provider, operation);
        return { value: fallback };
      }
      report(operation === "capture" || operation === "forget" ? changeFailure(error) : failed);
      if (!route.failOpen) return { value: fallback, error };
      opts.onError?.(error, route.provider, operation);
      return { value: fallback };
    }
  }
  const strict = <T>(results: readonly { value: T; error?: unknown }[]): T[] => {
    const failure = results.find((result) => result.error !== undefined);
    if (failure) throw strictFailure(failure.error);
    return results.map((result) => result.value);
  };

  return {
    withDisclosure(access) {
      return createRoutedMemoryService({
        ...opts,
        disclosure: access,
        providers: Object.fromEntries(
          Object.entries(opts.providers).map(([name, provider]) => [name, disclosedMemory(provider, access)]),
        ),
        routes: access.notebookOnly
          ? opts.routes.filter((route) => opts.providers[route.provider]?.facts)
          : opts.routes,
      });
    },
    async recall(scopeId, context) {
      const routes = recallRoutes(scopeId);
      const batches = strict(
        await Promise.all(
          routes.map((route) =>
            attempt(
              route,
              scopeId,
              "recall",
              context,
              () => providerFor(route).recall(scopeId, readContext(route, scopeId, context)),
              (rows) => ({ outcome: rows.length ? "ok" : "empty" }),
              [],
            ),
          ),
        ),
      );
      return routes.flatMap((route, index) => tagged(route, batches[index]!));
    },

    async allowsAutomaticNotebookCapture(scopes) {
      return new Set(
        scopes.filter((scopeId) =>
          routesFor(scopeId).some(
            (route) => captureAllowed(route.capture, "automatic") && Boolean(providerFor(route).facts),
          ),
        ),
      );
    },

    async capture(scopeId, facts, at, by, context) {
      const mode = context?.mode ?? "explicit";
      const routes = routesFor(scopeId).filter((route) => captureAllowed(route.capture, mode));
      const notebookOnly =
        changesNotebookOnly(by) ||
        (context?.conversationScopeId !== undefined && context.conversationScopeId !== scopeId) ||
        (context?.sources?.some((source) => source !== scopeId) ?? false);
      const counts = strict(
        await Promise.all(
          routes.map((route) => {
            const provider = providerFor(route);
            if (notebookOnly && !provider.facts) return { value: 0 };
            if (provider.attestActor && isSystemActor(by?.actorId)) return { value: 0 };
            return attempt(
              route,
              scopeId,
              "capture",
              context,
              () => provider.capture(scopeId, facts, at, by, context),
              settleChange,
              0,
            );
          }),
        ),
      );
      return counts.length ? Math.max(...counts) : 0;
    },

    async query(scopeId, q, limit = 20, context) {
      const routes = recallRoutes(scopeId);
      const batches = strict(
        await Promise.all(
          routes.map((route) =>
            attempt(
              route,
              scopeId,
              "query",
              context,
              () => providerFor(route).query(scopeId, q, limit, readContext(route, scopeId, context)),
              (hits) => ({ outcome: hits.length ? "ok" : "empty" }),
              [],
            ),
          ),
        ),
      );
      return routes.flatMap((route, index) => tagged(route, batches[index]!));
    },

    async brains(scopeIds, reader) {
      const routes = await Promise.all(
        scopeIds.map(async (scopeId) => {
          const bound = brainRoutes(scopeId);
          const shared = bound.some((route) => route.sourceId) && (await roomReads(scopeId, reader));
          return bound
            .filter((route) =>
              route.sourceId ? shared : ownPrivateConversation(reader.actorId, scopeId, reader.audienceScopeId),
            )
            .map((route) => ({ ...route, scopeId }));
        }),
      );
      return Promise.all(
        routes.flat().map(async ({ provider, label, sourceId, scopeId }) => ({
          id: provider,
          scope: scopeId,
          ...(sourceId ? { sourceId } : {}),
          label: label ?? provider,
          ...opts.providers[provider]!.brain!,
          tools: await opts.providers[provider]!.lookupTools!(scopeId, reader, { allowStale: true }).catch(
            (error: unknown) => {
              opts.onError?.(error, provider, "lookup");
              return [];
            },
          ),
        })),
      );
    },

    async lookup(scopeId, tool, args, by, context) {
      const ref = parseProviderRef(tool);
      const route =
        ref &&
        brainRoutes(scopeId).find(
          (candidate) =>
            candidate.provider === ref.provider &&
            candidate.sourceId === context?.sourceId &&
            (!context?.endpoint || opts.providers[candidate.provider]?.brain?.endpoint === context.endpoint),
        );
      const reader = {
        actorId: by?.actorId ?? "",
        ...(context?.audienceScopeId ? { audienceScopeId: context.audienceScopeId } : {}),
      };
      if (context?.sourceId) {
        if (changesNotebookOnly(by) || by?.personAuthority !== true || !(await roomReads(scopeId, reader)))
          throw brainRefused(
            "A room's brain answers only a member speaking for themself in a room whose current members may all read it.",
          );
      } else if (!brainActsAsPerson(by, scopeId, context?.audienceScopeId))
        throw brainRefused("Only the person, in their own DM with QM, can look things up in their brain.");
      if (!ref || !route) throw brainRefused(`${tool} isn't a tool of a brain connected to this conversation.`);
      const provider = opts.providers[route.provider]!;
      const started = Date.now();
      const failed = (error: unknown) => {
        opts.onError?.(error, route.provider, "lookup");
        const problem = problemOf(
          {
            provider: route.provider,
            scope: scopeId,
            ms: Date.now() - started,
            ...failedOutcome(error),
            refs: [ref.ref],
          },
          "lookup",
          !route.sourceId,
        )!;
        if (route.sourceId) return new Error(problemLine(problem));
        const warnings = error instanceof McpCallError ? error.warnings : [];
        return new Error([problemLine(problem), quotedData([errMessage(error), ...warnings].join("\n"))].join("\n"));
      };
      const listed = await provider.lookupTools!(scopeId, reader, { allowStale: context?.allowStale === true }).catch(
        (error: unknown) => {
          throw failed(error);
        },
      );
      if (!listed.some((tool) => tool.name === ref.ref))
        throw brainRefused(
          `${ref.ref} isn't a read-only tool ${route.provider} lists for this ${route.sourceId ? "room" : "person"}.`,
        );
      return provider.lookup!(scopeId, ref.ref, args, by, context).catch((error: unknown) => {
        throw failed(error);
      });
    },

    async read(scopeId) {
      const manager = managerFor(scopeId);
      return manager ? manager.read(scopeId) : "";
    },

    async readNotebook(scopeId, hint) {
      const manager = managerFor(scopeId);
      return manager ? readMemoryNotebook(manager, scopeId, hint) : { content: "" };
    },

    async readNotebooks(scopes, hint) {
      const managers = scopes.map(managerFor);
      const first = managers[0];
      if (first && managers.every((manager) => manager === first)) return readMemoryNotebooks(first, scopes, hint);
      return new Map(
        await Promise.all(
          scopes.map(async (scope, i) => {
            const manager = managers[i];
            return [scope, manager ? await readMemoryNotebook(manager, scope, hint) : { content: "" }] as const;
          }),
        ),
      );
    },

    ...(Object.values(opts.providers).some((provider) => provider.facts)
      ? {
          async facts(scopeId: ScopeId) {
            return (await managerFor(scopeId)?.facts?.(scopeId)) ?? [];
          },
        }
      : {}),

    ...(opts.providers.default?.roomNotes
      ? {
          roomNotes(input: RoomNotesInput, context?: MemoryRecallContext) {
            if (input.readScope !== undefined) {
              const manager = managerRoute(input.readScope);
              if (
                !input.scopes.includes(input.readScope) ||
                manager?.provider !== "default" ||
                manager.recall === false
              )
                return Promise.resolve([]);
              return opts.providers.default!.roomNotes!({ ...input, scopes: [input.readScope] }, context);
            }
            const scopes = input.scopes.filter((scope) =>
              recallRoutes(scope).some((route) => route.provider === "default"),
            );
            return scopes.length
              ? opts.providers.default!.roomNotes!({ ...input, scopes }, context)
              : Promise.resolve([]);
          },
        }
      : {}),

    async edit(scopeId, edits, by, context) {
      const manager = managerFor(scopeId);
      if (!manager?.edit) throw new Error(`memory for ${scopeId} is not directly editable`);
      await manager.edit(scopeId, edits, by, context);
    },

    async delete(scopeId, ids, by, context) {
      const refs = ids.flatMap((ref) => {
        const parsed = parseProviderRef(ref);
        if (!parsed) return [];
        const route =
          parsed.provider === "default"
            ? undefined
            : routesFor(scopeId).find((candidate) => candidate.provider === parsed.provider);
        const provider = route && opts.providers[parsed.provider];
        if (!route || !provider)
          throw new MemoryForgetRefused(
            `Memory provider ${parsed.provider} doesn't serve this conversation's memory here, so QM can't forget ${ref}. Nothing was changed.`,
          );
        if (!provider.delete)
          throw new MemoryForgetRefused(
            `Memory provider ${parsed.provider} has no forget operation; only registry brains forget by ref. Nothing was changed.`,
          );
        return [{ ref, brain: parsed.provider, factId: parsed.ref, route, provider }];
      });
      if (refs.length && !brainActsAsPerson(by, scopeId, context?.audienceScopeId))
        throw new MemoryForgetRefused(
          "Only the person, in their own DM with QM, can forget a brain fact; admin, maintenance, self-service, bot and ambient changes reach the notebook only. Nothing was changed.",
        );
      if (refs.length > MAX_FACTS_PER_WRITE)
        throw new MemoryForgetRefused(
          `A delete forgets at most ${MAX_FACTS_PER_WRITE} brain refs; send the rest in another delete. Nothing was changed.`,
        );
      if (refs.length && context?.approve && !(await context.approve(refs.map(({ ref }) => ref))))
        throw new MemoryForgetRefused("This forget waits on the person's approval card. Nothing was changed.");
      const notebookIds = ids.filter((id) => !parseProviderRef(id));
      const manager = notebookIds.length ? managerFor(scopeId) : undefined;
      if (notebookIds.length && !manager?.delete) throw new Error(`memory for ${scopeId} is not directly editable`);
      if (refs.length && manager?.facts) resolveIds(await manager.facts(scopeId), notebookIds);
      const settled = await Promise.all(
        refs.map(async ({ ref, brain, factId, route, provider }) => {
          let outcome: MemoryProviderOutcome | undefined;
          const { error } = await attempt(
            route,
            scopeId,
            "forget",
            { report: (reported) => (outcome = reported) },
            () => provider.delete!(scopeId, [factId], by, context),
            settleChange,
            undefined,
          );
          if (error) opts.onError?.(error, brain, "forget");
          return outcome ? [{ ...outcome, ref }] : [];
        }),
      ).then((outcomes) => outcomes.flat());
      for (const outcome of settled) context?.report?.(outcome);
      if (!manager?.delete || !forgetKnown(settled)) return;
      const started = Date.now();
      try {
        await manager.delete(scopeId, notebookIds, by, context);
      } catch (error) {
        if (!refs.length) throw error;
        reportFailure("memory: notebook forget after brain forgets", error);
        context?.report?.({ provider: "default", scope: scopeId, outcome: "failed", ms: Date.now() - started });
      }
    },

    async metadata() {
      const out = new Map<ScopeId, { bytes: number; updatedAt?: number }>();
      for (const provider of new Set(opts.routes.filter((route) => route.manage !== false).map(providerFor))) {
        for (const [scopeId, meta] of (await provider.metadata?.()) ?? []) out.set(scopeId, meta);
      }
      return out;
    },
  };
}
