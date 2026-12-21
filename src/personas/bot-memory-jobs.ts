import type { FeatureFlagStore } from "../feature-flags.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { parseScopeId, type ScopeId } from "../types.ts";
import { reportFailure } from "../util/errors.ts";
import { errDetail } from "../../plugins/chassis/src/errors.ts";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { createSweeper } from "../util/sweeper.ts";
import { botSessions } from "./bot-exchanges.ts";
import { dreamNotebook } from "./bot-dream.ts";
import { applyMemoryEdit } from "./bot-memory-edit.ts";
import { extractSession, type MemoryJobDeps } from "./bot-extract.ts";
import type { Counts } from "./bot-page-changes.ts";
import type { BotMemoryJobStore, BotMemoryOutcome, Pass } from "./bot-memory-job-store.ts";
import type { PersonaService } from "./persona-service.ts";
import type { PageStores } from "../memory/page-store.ts";

const QUEUE = "bot-memory";
type Work = { tenantId: string; scope: ScopeId; pass: Pass };

export type BotMemoryJobs = ReturnType<typeof createBotMemoryJobs>;

export interface BotMemoryJobsDeps extends Omit<MemoryJobDeps, "pages"> {
  pages: PageStores;
  store: BotMemoryJobStore;
  flags: Pick<FeatureFlagStore, "enabled">;
  personas: Pick<PersonaService, "role" | "get">;
  now?: () => number;
}

async function extract(
  deps: MemoryJobDeps,
  store: BotMemoryJobStore,
  tenant: Tenant,
  scope: ScopeId,
  personaId: string,
  counts: Counts,
) {
  let failure: Error | undefined;
  const cursors = await store.pending(tenant, scope);
  const sessions = await botSessions(
    deps.sessions,
    cursors.map((c) => c.sessionId),
  );
  for (const cursor of cursors) {
    const session = sessions.get(cursor.sessionId);
    if (!session) {
      await store.drop(tenant, scope, cursor.sessionId);
      counts.sessionsDropped = (counts.sessionsDropped ?? 0) + 1;
      continue;
    }
    try {
      const seq = await extractSession(deps, scope, personaId, session, cursor, counts);
      await store.advance(tenant, scope, cursor.sessionId, seq);
      counts.sessions = (counts.sessions ?? 0) + 1;
    } catch (e) {
      failure ??= e instanceof Error ? e : new Error("extraction failed", { cause: e });
    }
  }
  if (failure) throw failure;
}

export function createBotMemoryJobs(deps: BotMemoryJobsDeps) {
  const now = deps.now ?? Date.now;
  const { store } = deps;
  const { boss } = store;
  const forTenant = (tenant: Tenant): MemoryJobDeps => ({ ...deps, pages: deps.pages.forTenant(tenant) });
  boss.on("error", (e) => reportFailure("bot memory queue", e));

  async function run(tenant: Tenant, { scope, pass }: Work) {
    const job = await store.get(tenant, scope);
    const at = now();
    const due = job?.[`${pass}DueAt`];
    if (!job || due == null || due > at) return;
    const personaId = parseScopeId(scope).ref;
    if (!(await deps.flags.enabled("bot_memory", scope)) || !(await deps.personas.get(personaId))) {
      await store.reset(tenant, scope);
      return;
    }
    const counts: Counts = {};
    const result: BotMemoryOutcome = { at, outcome: "ok", counts, ms: 0 };
    try {
      if (pass === "extract") await extract(forTenant(tenant), store, tenant, scope, personaId, counts);
      else {
        const reason = await dreamNotebook(
          forTenant(tenant),
          scope,
          personaId,
          await store.dreamCursors(tenant, scope, job.dreamedAt ?? 0),
          job.dreamedAt,
          counts,
        );
        if (reason) Object.assign(result, { outcome: "skipped", reason });
      }
    } catch (e) {
      result.outcome = "failed";
      result.error = redactSecrets(`${e instanceof Error ? e.constructor.name : typeof e}: ${errDetail(e)}`);
      reportFailure(`bot memory: ${pass} ${scope}`, e);
    }
    result.ms = now() - at;
    await store.record(tenant, scope, pass, result);
    console.log(`[bot-memory] ${pass} scope=${scope} ${JSON.stringify(result)}`);
    if (result.outcome === "failed") throw new Error(`bot memory ${pass} failed`);
  }

  async function startWorker() {
    await boss.start();
    await boss.createQueue(QUEUE, {
      policy: "exclusive",
      retryDelay: 60,
      retryBackoff: true,
      retryDelayMax: 21600,
      heartbeatSeconds: 60,
    });
    await boss.work<Work>(QUEUE, { groupConcurrency: 1 }, async ([job]) => {
      const work = job!.data;
      await inTenant(work.tenantId, (tenant) => run(tenant, work));
    });
  }

  let worker: Promise<void> | undefined;
  async function sweep() {
    const due = await store.due(now());
    if (!due.length) return;
    await (worker ??= startWorker().catch((e: unknown) => {
      worker = undefined;
      throw e;
    }));
    await boss.insert(
      QUEUE,
      due.map((data) => {
        const id = `${data.tenantId}:${data.scope}`;
        return { data, singletonKey: `${id}:${data.pass}`, group: { id }, priority: data.pass === "extract" ? 1 : 0 };
      }),
    );
  }
  const sweeper = createSweeper(sweep, 30_000, { label: "bot memory jobs" });

  return {
    start: sweeper.start,
    async stop() {
      await sweeper.stop();
      worker = undefined;
      await boss.stop();
    },
    sweep,
    noteTurn(tenant: Tenant, scope: ScopeId, sessionId: string, seq: number) {
      return store.noteTurn(tenant, scope, sessionId, seq, now());
    },
    edit(tenant: Tenant, scope: ScopeId, text: string, authorId: string) {
      return applyMemoryEdit(forTenant(tenant), scope, text, authorId);
    },
  };
}
