import { randomUUID } from "node:crypto";
import type { FeatureFlagStore } from "../feature-flags.ts";
import { claimThenBind } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { parseScopeId, type ScopeId } from "../types.ts";
import { reportFailure } from "../util/errors.ts";
import { botSession } from "./bot-exchanges.ts";
import { dreamNotebook } from "./bot-dream.ts";
import { applyMemoryEdit } from "./bot-memory-edit.ts";
import { extractSession, type MemoryJobDeps } from "./bot-extract.ts";
import type { Counts } from "./bot-page-changes.ts";
import {
  DREAM_INTERVAL_MS,
  type BotMemoryJob,
  type BotMemoryJobStore,
  type BotMemoryOutcome,
  type JobRelease,
} from "./bot-memory-job-store.ts";
import type { PersonaService } from "./persona-service.ts";
import type { PageStores } from "../memory/page-store.ts";

const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;

interface BotMemoryStatus {
  job: Omit<BotMemoryJob, "scope"> | null;
  sessions: number;
  pendingSessions: number;
}

export interface BotMemoryJobs {
  noteTurn(tenant: Tenant, scope: ScopeId, sessionId: string, seq: number): Promise<void>;
  sweep(): Promise<void>;
  status(tenant: Tenant, scope: ScopeId): Promise<BotMemoryStatus>;
  request(tenant: Tenant, scope: ScopeId, run: "extract" | "dream"): Promise<boolean>;
  edit(tenant: Tenant, scope: ScopeId, text: string, authorId: string): ReturnType<typeof applyMemoryEdit>;
}

export interface BotMemoryJobsDeps extends Omit<MemoryJobDeps, "pages"> {
  pages: PageStores;
  store: BotMemoryJobStore;
  flags: Pick<FeatureFlagStore, "enabled">;
  personas: Pick<PersonaService, "role" | "get">;
  now?: () => number;
}

const retryAt = (now: number, attempts: number) => now + Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);

class LeaseLost extends Error {}

const errorKind = (e: unknown) => (e instanceof Error ? e.constructor.name : typeof e);

function logOutcome(pass: string, scope: ScopeId, outcome: BotMemoryOutcome): void {
  console.log(
    `[bot-memory] ${pass} scope=${scope} outcome=${outcome.outcome}${outcome.reason ? ` reason="${outcome.reason}"` : ""}${outcome.error ? ` error=${outcome.error}` : ""} ms=${outcome.ms ?? 0} counts=${JSON.stringify(outcome.counts ?? {})}`,
  );
}

export function createBotMemoryJobs(deps: BotMemoryJobsDeps): BotMemoryJobs {
  const now = deps.now ?? Date.now;

  const forTenant = (tenant: Tenant): MemoryJobDeps => ({ ...deps, pages: deps.pages.forTenant(tenant) });

  async function extract(
    tenant: Tenant,
    scope: ScopeId,
    personaId: string,
    job: BotMemoryJob,
    held: () => Promise<boolean>,
  ): Promise<JobRelease["extract"]> {
    const started = now();
    const counts: Counts = {};
    let failure: unknown;
    for (const cursor of await deps.store.cursors(tenant, scope)) {
      if (cursor.notedSeq <= cursor.reviewedSeq) continue;
      if (!(await held())) {
        failure ??= new LeaseLost(`bot memory: ${scope} lease lost mid-extraction`);
        break;
      }
      const session = await botSession(deps.sessions, cursor.sessionId);
      if (!session) {
        await deps.store.drop(tenant, scope, cursor.sessionId);
        counts.sessionsDropped = (counts.sessionsDropped ?? 0) + 1;
        continue;
      }
      try {
        await deps.store.advance(
          tenant,
          scope,
          cursor.sessionId,
          await extractSession(forTenant(tenant), scope, personaId, session, cursor, counts),
        );
        counts.sessions = (counts.sessions ?? 0) + 1;
      } catch (e) {
        failure ??= e;
        reportFailure(`bot memory: extract ${scope}`, e);
      }
    }
    const outcome: BotMemoryOutcome = {
      at: started,
      outcome: failure === undefined ? "ok" : "failed",
      ...(failure === undefined ? {} : { error: errorKind(failure) }),
      ms: now() - started,
      counts,
    };
    logOutcome("extract", scope, outcome);
    return failure === undefined ? { outcome } : { outcome, retryAt: retryAt(now(), job.extractAttempts) };
  }

  async function dream(
    tenant: Tenant,
    scope: ScopeId,
    personaId: string,
    job: BotMemoryJob,
  ): Promise<JobRelease["dream"]> {
    const started = now();
    const counts: Counts = {};
    try {
      const skipped = await dreamNotebook(
        forTenant(tenant),
        scope,
        personaId,
        await deps.store.cursors(tenant, scope),
        job.dreamedAt,
        counts,
      );
      const outcome: BotMemoryOutcome = {
        at: started,
        outcome: skipped ? "skipped" : "ok",
        ...(skipped ? { reason: skipped } : {}),
        ms: now() - started,
        counts,
      };
      logOutcome("dream", scope, outcome);
      return { outcome, nextAt: started + DREAM_INTERVAL_MS, dreamed: !skipped };
    } catch (e) {
      reportFailure(`bot memory: dream ${scope}`, e);
      const outcome: BotMemoryOutcome = {
        at: started,
        outcome: "failed",
        error: errorKind(e),
        ms: now() - started,
        counts,
      };
      logOutcome("dream", scope, outcome);
      return { outcome, nextAt: retryAt(now(), job.dreamAttempts), dreamed: false };
    }
  }

  async function runDue(tenant: Tenant, scope: ScopeId): Promise<void> {
    const token = randomUUID();
    const job = await deps.store.lease(tenant, scope, token, now());
    if (!job) return;
    const done: JobRelease = {};
    const held = () => deps.store.renew(tenant, scope, token, now());
    try {
      const personaId = parseScopeId(scope).ref;
      if (!(await deps.flags.enabled("bot_memory", scope)) || !(await deps.personas.get(personaId))) {
        await deps.store.reset(tenant, scope);
        console.log(`[bot-memory] reset scope=${scope} reason="bot memory off or Bot gone"`);
        return;
      }
      const at = now();
      if (job.extractDueAt !== null && job.extractDueAt <= at)
        done.extract = await extract(tenant, scope, personaId, job, held);
      if (job.dreamDueAt <= at && (await held())) done.dream = await dream(tenant, scope, personaId, job);
    } finally {
      await deps.store.release(tenant, scope, token, now(), done);
    }
  }

  return {
    async noteTurn(tenant, scope, sessionId, seq) {
      await deps.store.noteTurn(tenant, scope, sessionId, seq, now());
    },
    async sweep() {
      await claimThenBind(
        () => deps.store.claimDue(now()),
        (scope, tenant) =>
          runDue(tenant, scope as ScopeId).catch((e: unknown) => reportFailure(`bot memory: run ${scope}`, e)),
      );
    },

    async status(tenant, scope) {
      const [job, cursors] = await Promise.all([deps.store.get(tenant, scope), deps.store.cursors(tenant, scope)]);
      const { scope: _scope, ...rest } = job ?? { scope };
      return {
        job: job ? (rest as Omit<BotMemoryJob, "scope">) : null,
        sessions: cursors.length,
        pendingSessions: cursors.filter((cursor) => cursor.notedSeq > cursor.reviewedSeq).length,
      };
    },
    request(tenant, scope, run) {
      return deps.store.request(tenant, scope, run, now());
    },
    edit(tenant, scope, text, authorId) {
      return applyMemoryEdit(forTenant(tenant), scope, text, authorId);
    },
  };
}
