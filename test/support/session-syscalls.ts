import { createSessionMailbox, type SessionMailbox, type SessionMessage } from "../../src/sessions/session-mailbox.ts";
import assert from "node:assert/strict";
import {
  createSessionSyscalls,
  sessionContextOf,
  type SessionSyscallDeps,
} from "../../src/sessions/session-syscalls.ts";
import { scopeId, type Conversation, type Principal, type ScopeId, type Session } from "../../src/types.ts";
import type { SessionStore } from "../../src/sessions/session-store.ts";
import type { RunStore } from "../../src/runs/run-store.ts";
import type { OrchestratorInput } from "../../src/core/orchestrator.ts";
import { createPostgresSessionStore } from "../../src/sessions/postgres-session-store.ts";
import type { AdvisoryLock } from "../../src/persistence/advisory-lock.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap } from "./test-database.ts";
import { createPostgresRunStore } from "../../src/runs/postgres-run-store.ts";
import { createPostgresRunSignalStore } from "../../src/runs/postgres-run-signal-store.ts";

export const actor: Principal = { id: "U1", type: "internal", displayName: "Alex" };

export const scope: ScopeId = scopeId("personal", "U1");

export const conversation: Conversation = { kind: "dm", threadRef: "slack:dm:D1", audience: [actor] };

export interface Rig {
  mailbox: SessionMailbox;
  sessions: SessionStore;
  runs: RunStore;
  signals: ReturnType<typeof createPostgresRunSignalStore>;
  advisoryLock: AdvisoryLock;
  steerRun: SessionSyscallDeps["steerRun"];
  resolveDedupedSteer: NonNullable<SessionSyscallDeps["resolveDedupedSteer"]>;
  room: Session;
  syscallsFor(session: Session): ReturnType<ReturnType<typeof createSessionSyscalls>["forTurn"]>;
}

export async function rig(opts?: {
  prepareRequest?: (request: OrchestratorInput) => Promise<OrchestratorInput>;
  liveReplies?: true;
}): Promise<Rig> {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const mailbox = createSessionMailbox(testMap<SessionMessage>(["recipientId", "wake"]));
  const advisoryLock = testAdvisoryLock();
  const steerRun: SessionSyscallDeps["steerRun"] = async (run, signal) => ({
    sent: Boolean(await signals.send(run.id, signal)),
  });
  const resolveDedupedSteer: NonNullable<SessionSyscallDeps["resolveDedupedSteer"]> = async (dedupeKey, threadRef) => {
    const ownerRunId = await signals.runForDedupeKey(dedupeKey);
    if (!ownerRunId) return undefined;
    const owner = await runs.get(ownerRunId);
    return !owner || owner.sessionId !== threadRef ? { mismatch: true } : { sent: true };
  };
  const factory = createSessionSyscalls({
    mailbox,
    sessions,
    runs,
    signals,
    steerRun,
    resolveDedupedSteer,
    advisoryLock,
    maxAttempts: 3,
    ...(opts?.prepareRequest ? { prepareRequest: opts.prepareRequest } : {}),
  });
  const room = await recordContext(
    sessions,
    await sessions.getOrCreateByThread("slack:dm:D1", "dm", scope, undefined, "slack"),
    {
      actor,
      conversation,
      surface: "slack",
      deliveryTarget: "D1",
      timezone: "America/Los_Angeles",
      ...(opts?.liveReplies ? { liveReplies: true } : {}),
    },
  );
  await sessions.updateTitle(room.id, "dm with alex");
  await sessions.addParticipant(room.id, actor.id);
  const binding = (session: Session) => ({
    session,
    scopeId: scope,
    request: {
      surface: "slack",
      conversation,
      actor,
      deliveryTarget: "D1",
      timezone: "America/Los_Angeles",
      ...(opts?.liveReplies ? { liveReplies: true } : {}),
    } as Pick<
      OrchestratorInput,
      "surface" | "conversation" | "actor" | "deliveryTarget" | "timezone" | "readOnly" | "liveReplies"
    >,
  });
  return {
    mailbox,
    sessions,
    runs,
    signals,
    advisoryLock,
    steerRun,
    resolveDedupedSteer,
    room,
    syscallsFor: (session) => factory.forTurn(binding(session)),
  };
}

export async function recordContext(
  sessions: SessionStore,
  session: Session,
  request: Pick<OrchestratorInput, "actor" | "conversation"> & Partial<OrchestratorInput>,
): Promise<Session> {
  return sessions.getOrCreateByThread(session.threadRef, session.type, session.scopeId, undefined, undefined, {
    context: sessionContextOf({ origin: { kind: "human" }, surface: "web", text: "", ...request }),
  });
}

export async function freshSession(sessions: SessionStore, id: string): Promise<Session> {
  const s = await sessions.get(id);
  assert.ok(s);
  return s;
}

export async function parentRun(r: Rig, botActor = false) {
  const { run } = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: {
      actor,
      conversation,
      surface: "slack",
      deliveryTarget: "D1",
      origin: { kind: "human" },
      text: "go",
      ...(botActor ? { botActor } : {}),
    },
  });
  const claimed = await r.runs.claimById(run.id, "worker", 60_000);
  const api = createSessionSyscalls({ ...r, maxAttempts: 3 }).forTurn({
    session: r.room,
    scopeId: scope,
    request: { ...run.request, runId: run.id },
  });
  return { run, leaseToken: claimed!.leaseToken!, api };
}
