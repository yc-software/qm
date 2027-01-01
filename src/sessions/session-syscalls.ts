import { isAgentReply, type Item, proseText } from "./items.ts";
import {
  answersPersonInChat,
  asWebhookWork,
  fromWebhook,
  isPersonAuthored,
  isSessionTurn,
  sessionTurnOrigin,
  webhookMark,
} from "../core/turn-origin.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import type { ScopePinResult } from "../api/app-types.ts";
import type { SessionMailbox, SessionMessage } from "./session-mailbox.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import { ambientActorId } from "../resolution/ambient-wake.ts";
import { hasAllPeople, ownPrivateConversation, personKey, samePerson } from "../directory/person.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import { sleep } from "../util/async.ts";
import { pgTextSafe } from "../util/text.ts";
import { snippet } from "../../plugins/chassis/src/text.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { randomUUID } from "node:crypto";
import { hashId } from "../util/crypto.ts";
import { canonicalJson } from "../../cli/src/canonical-json.ts";
import type { CoreSearch } from "../search/core-search.ts";
import type {
  ChildIsolation,
  ChildIsolationMode,
  Principal,
  ScopeId,
  Session,
  SpawnMeta,
  StopScope,
  TurnOrigin,
} from "../types.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import { isSystemActor, scopeId } from "../types.ts";
import { childIsolation } from "./child-isolation.ts";
import { sessionVisibleTo, SUBAGENT_THREAD_PREFIX } from "./session-rows.ts";
import { filterSessionsByParticipants } from "./session-participants.ts";
import { openRuntime, parentRuntime } from "./subagent-runtime.ts";
import type { RuntimeChoice } from "../agent/agent.ts";
import type { OrchestratorInput } from "../core/orchestrator/types.ts";
import type { Run, RunStore } from "../runs/run-store.ts";
import { replayableRequest } from "../core/orchestrator/turn-helpers.ts";
import {
  classifySteerResult,
  type RunSignal,
  type RunSignalStore,
  type SteerDelivery,
  type SteerResult,
} from "../runs/run-signal-store.ts";
import type { SessionStore } from "./session-store.ts";
import type { SwarmService } from "../swarms/swarm-service.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { xmlAttrEscape, xmlEscape } from "../util/message-tag.ts";
import { isPeerMessage, wakeOwnParent, wakePeer } from "./subagent-mail.ts";
import {
  liveSubagentsNote,
  openChildren,
  runState,
  sessionActivity,
  subagentActivity,
  visibleChildren,
  type SessionStatus,
  type SubagentActivity,
  type SubagentActivityDeps,
} from "./subagent-status.ts";

export function isSubagentThreadRef(threadRef: string): boolean {
  return threadRef.startsWith(SUBAGENT_THREAD_PREFIX);
}

export function requiresDelegation(
  request: Pick<OrchestratorInput, "surface" | "surfaceTools" | "conversation" | "swarm" | "surfaceOrigin">,
): boolean {
  return (
    request.surfaceOrigin?.audience !== "external" &&
    !request.swarm &&
    !isSubagentThreadRef(request.conversation.threadRef) &&
    (request.surface === "slack" || request.surfaceTools === true)
  );
}

export function isPersonFire(request: Pick<OrchestratorInput, "origin" | "botActor" | "actor" | "swarm">): boolean {
  return (
    request.origin.kind === "automation" && !request.botActor && !request.swarm && !isSystemActor(request.actor.id)
  );
}

export async function delegatedAuthorization(
  request: OrchestratorInput,
  deps: { runs: Pick<RunStore, "get">; sessions: Pick<SessionStore, "get" | "getByThread"> },
): Promise<
  | {
      origin: OrchestratorInput["origin"];
      startedBy: Session[];
      readOnly: boolean;
      chatReplyRunId?: string;
      fromChild?: true;
    }
  | undefined
> {
  const seen = new Set<string>();
  const startedBy: Session[] = [];
  let readOnly = false;
  let fromChild = false;
  let current = request;
  for (;;) {
    if (
      (current.origin.kind === "automation" && !isPersonFire(current)) ||
      current.privateSessionMessage ||
      current.swarm ||
      !current.delegatingRunId ||
      !current.sessionSenderId ||
      seen.has(current.delegatingRunId)
    )
      return;
    seen.add(current.delegatingRunId);
    const source = await deps.runs.get(current.delegatingRunId);
    const sender = await deps.sessions.get(current.sessionSenderId);
    const child = await deps.sessions.getByThread(current.conversation.threadRef);
    if (!source || !sender || !child) return;
    const delegated =
      isSubagentThreadRef(child.threadRef) &&
      child.parentSessionId === sender.id &&
      source.sessionId === sender.threadRef;
    const continued =
      isSubagentThreadRef(sender.threadRef) &&
      sender.parentSessionId === child.id &&
      source.sessionId === child.threadRef;
    const started =
      current.surface === "web" &&
      !child.parentSessionId &&
      !isSubagentThreadRef(child.threadRef) &&
      source.sessionId === sender.threadRef;
    if (!delegated && !continued && !started) return;
    if (current === request) fromChild = continued;
    startedBy.push(continued ? child : sender);
    const parent = source.request;
    readOnly ||= !!(current.readOnly || parent.readOnly || child.spawnMeta?.readOnly || sender.spawnMeta?.readOnly);
    const audience = new Set([parent.actor.id, ...parent.conversation.audience.map((person) => person.id)]);
    if (
      parent.actor.id !== request.actor.id ||
      parent.actor.type !== "internal" ||
      parent.privateSessionMessage ||
      parent.swarm ||
      sender.scopeId !== child.scopeId ||
      child.scopeId !== conversationScope(parent.conversation, parent.actor.id) ||
      child.scopeId !== conversationScope(current.conversation, current.actor.id) ||
      current.conversation.audience.some((person) => !audience.has(person.id))
    )
      return;
    const internal =
      parent.conversation.audience.every((person) => person.type === "internal") &&
      (parent.conversation.kind === "dm" ||
        (!!parent.conversation.publishMembers?.length &&
          parent.conversation.publishMembers.every((person) => person.type === "internal")));
    if (
      !isSessionTurn(parent) &&
      internal &&
      (parent.origin.kind === "human" ||
        isPersonFire(parent) ||
        (parent.origin.kind === "ambient" && parent.origin.live === true && parent.conversation.kind !== "dm"))
    )
      return {
        origin: parent.origin,
        startedBy,
        readOnly,
        ...(fromChild ? { fromChild } : {}),
        ...(answersPersonInChat(parent, parent.conversation.kind) ? { chatReplyRunId: source.id } : {}),
      };
    current = parent;
  }
}

export function ownsSessionContext(
  threadRef: string,
  input: Pick<OrchestratorInput, "sessionSenderId" | "delegatingRunId" | "privateSessionMessage" | "swarm">,
): boolean {
  return (
    !isSessionTurn(input) &&
    !input.privateSessionMessage &&
    !input.swarm &&
    !isSubagentThreadRef(threadRef) &&
    !threadRef.startsWith("swarm:")
  );
}

export const isSidebarSession = (session: Session): boolean =>
  !session.parentSessionId && !isSubagentThreadRef(session.threadRef) && !session.threadRef.startsWith("swarm:");

export function doesBotWork(session: Pick<Session, "spawnMeta"> | null, request: { botActor?: boolean }): boolean {
  return request.botActor === true || session?.spawnMeta?.botActor === true;
}

export async function forkOfBotWork(
  tenant: Tenant,
  session: Pick<Session, "id" | "forkedFrom"> | null,
  deps: { sessions: Pick<SessionStore, "forkOrigin">; swarms?: Pick<SwarmService, "botStartedWorker"> },
): Promise<boolean> {
  if (!session?.forkedFrom) return false;
  const origin = await deps.sessions.forkOrigin(tenant, session.id);
  if (!origin || origin.forkedFrom) return true;
  if (isSubagentThreadRef(origin.threadRef)) return origin.spawnMeta?.botActor === true;
  if (!origin.threadRef.startsWith("swarm:")) return false;
  return !deps.swarms || (await deps.swarms.botStartedWorker(origin));
}

export async function hiddenFromBotWork(
  tenant: Tenant,
  viewer: { botActor?: boolean },
  session: Pick<Session, "id" | "forkedFrom" | "botWork">,
  deps: Parameters<typeof forkOfBotWork>[2],
): Promise<boolean> {
  return !sessionVisibleTo(viewer, session) && !(await forkOfBotWork(tenant, session, deps));
}

export function storedContext(session: Session): SpawnMeta | undefined {
  return (
    session.spawnMeta && {
      ...session.spawnMeta,
      ...(session.surfaceBinding && !session.spawnMeta.surfaceOrigin ? { surfaceOrigin: session.surfaceBinding } : {}),
    }
  );
}

const CARRIED_TURN_FIELDS = [
  "liveReplies",
  "deliveryCandidates",
  "scopeVersion",
  "sessionParticipantIds",
  "deliveryTarget",
  "timezone",
  "readOnly",
  "memoryNotebookOnly",
  "botActor",
  "model",
  "thinkingLevel",
  "personaId",
] as const;
type CarriedTurnFields = Pick<SpawnMeta, (typeof CARRIED_TURN_FIELDS)[number] | "fastMode">;

function carriedTurnFields(from: CarriedTurnFields): CarriedTurnFields {
  const out: CarriedTurnFields = from.fastMode === undefined ? {} : { fastMode: from.fastMode };
  for (const key of CARRIED_TURN_FIELDS) if (from[key]) Object.assign(out, { [key]: from[key] });
  return out;
}

export function sessionContextOf(input: OrchestratorInput): SpawnMeta {
  const origin: TurnOrigin =
    input.origin.kind === "automation"
      ? {
          kind: "automation",
          ...(input.origin.requireCronApprovals ? { requireCronApprovals: true } : {}),
          ...(input.origin.destination ? { destination: input.origin.destination } : {}),
          ...(input.origin.webhookOrigin ? { webhookOrigin: true } : {}),
        }
      : sessionTurnOrigin(input.origin, "");
  return {
    origin,
    ...(input.surfaceTools ? { surfaceTools: true } : {}),
    ...(input.gatewayContext ? { gatewayContext: input.gatewayContext } : {}),
    ...(input.surfaceOrigin?.audience === "external" ? { surfaceOrigin: input.surfaceOrigin } : {}),
    surface: input.surface ?? "web",
    conversation: input.conversation,
    actor: input.actor,
    ...carriedTurnFields(input),
  };
}

export const SESSION_MESSAGE_DEPTH_CAP = 8;
const READ_DEFAULT_LIMIT = 30;
const SESSION_LIST_LIMIT = 50;
const HIDDEN_PARENT =
  "your parent conversation is hidden from bot work, so you can't read it; you can still write to it.";
const READ_DEFAULT_MAX_CHARS = 4_000;
const READ_MAX_CHARS_CEILING = 20_000;
export const LAST_SAID_SCAN = 40;

export interface SessionOpenInput {
  persona?: string;
  requestId?: string;
  task: string;
  name?: string;
  readOnly?: boolean;
  model?: string;
  thinkingLevel?: string;
  fastMode?: boolean;
  isolation?: ChildIsolationMode;
  persistent?: boolean;
}

type SessionOpenResult =
  { ok: true; sessionId: string; title: string; isolation?: ChildIsolation } | { ok: false; message: string };

interface SessionWriteInput {
  target: string;
  peer?: boolean;
  text?: string;
  interrupt?: boolean;
  wake?: boolean;
  requestId?: string;
}

type SessionWriteResult =
  | {
      ok: true;
      sessionId: string;
      title: string;
      delivered: "queued_turn" | "steered" | "interrupted" | "queued_message";
      busy?: boolean;
      notWoken?: string;
    }
  | { ok: false; message: string };

interface SessionReadInput {
  target?: string;
  peer?: boolean;
  limit?: number;
  maxChars?: number;
}

interface SessionChildSummary {
  sessionId: string;
  title: string;
  activity: SubagentActivity;
  lastSaid?: string;
  isolation?: ChildIsolation;
}

interface SessionStartInput {
  fork: boolean;
  text?: string;
  title?: string;
}

type SessionStartResult =
  { ok: true; sessionId: string; title: string; refused?: string } | { ok: false; message: string };

interface SessionListEntry {
  sessionId: string;
  title: string;
  status: SessionStatus;
  current: boolean;
  pinned?: boolean;
}

type SessionListResult = { ok: true; sessions: SessionListEntry[]; omitted?: number } | { ok: false; message: string };

type SessionPinActionResult =
  { ok: true; scopeId: ScopeId; sessionId: string; pinned: boolean } | { ok: false; message: string };

type SessionReadResult =
  | { ok: true; mode: "children"; children: SessionChildSummary[] }
  | {
      ok: true;
      mode: "transcript";
      sessionId: string;
      title: string;
      status: SessionStatus;
      activity?: SubagentActivity;
      rendered: string;
    }
  | { ok: false; message: string };

export interface SessionSyscallBinding {
  mainChat?: boolean;
  tenant?: Tenant;
  session: Session;
  scopeId: ScopeId;
  orgScopeId?: ScopeId;
  capability: CapabilityClaims;
  consultationScopes?: () => Promise<ScopeId[]>;
  request: Pick<
    OrchestratorInput,
    | "cancel"
    | "surface"
    | "surfaceTools"
    | "deliveryCandidates"
    | "privateSessionMessage"
    | "sessionMessageDepth"
    | "swarm"
    | "runId"
    | "delegatingRunId"
    | "conversation"
    | "actor"
    | "deliveryTarget"
    | "timezone"
    | "readOnly"
    | "memoryNotebookOnly"
    | "botActor"
    | "scopeVersion"
    | "sessionParticipantIds"
    | "surfaceOrigin"
    | "model"
    | "thinkingLevel"
    | "fastMode"
    | "personaId"
  > & { origin?: OrchestratorInput["origin"] };
  switchedRuntime?: () => RuntimeChoice | undefined;
}

export interface SessionSyscalls {
  backgroundSubagents?: boolean;
  receive?(timeoutMs?: number, signal?: AbortSignal): Promise<SessionMessage[]>;
  acknowledge?(ids: string[]): Promise<void>;
  open(input: SessionOpenInput): Promise<SessionOpenResult>;
  write(input: SessionWriteInput): Promise<SessionWriteResult>;
  read(input: SessionReadInput): Promise<SessionReadResult>;
  liveSubagents?(): Promise<string>;
  search?(input: { query: string; limit?: number; offset?: number }): ReturnType<CoreSearch["search"]>;
  list?(input?: { scope?: ScopeId }): Promise<SessionListResult>;
  start?(input: SessionStartInput): Promise<SessionStartResult>;
  pin?(input: { target?: string; scope?: ScopeId }): Promise<SessionPinActionResult>;
  unpin?(input: { target?: string; scope?: ScopeId }): Promise<SessionPinActionResult>;
}

export interface SessionSyscallsFactory {
  rejectMessage?(sessionId: string, messageId: string): Promise<void>;
  forTurn(binding: SessionSyscallBinding): SessionSyscalls;
}

export interface SessionSyscallDeps {
  mailbox: SessionMailbox;
  featureFlags?: Pick<FeatureFlagStore, "enabled">;
  enabled?: (actorId: string) => Promise<boolean>;
  sessions: Pick<
    SessionStore,
    | "get"
    | "getByThread"
    | "getOrCreateByThread"
    | "setParentSession"
    | "setSpawnMeta"
    | "childrenOf"
    | "addParticipants"
    | "updateTitle"
    | "visibleItems"
    | "visibleItemsMany"
    | "participantsOf"
    | "participantsOfMany"
    | "getForParticipant"
    | "getForParticipants"
    | "descendantsOf"
  > &
    SubagentActivityDeps["sessions"];
  runs: Pick<RunStore, "enqueue" | "inFlightForThread" | "getByDedupKey" | "get" | "withdraw"> &
    SubagentActivityDeps["runs"];
  signals: Pick<RunSignalStore, "send" | "abort" | "pending">;
  steerRun(run: Run, signal: RunSignal): Promise<SteerResult>;
  resolveDedupedSteer?: (dedupeKey: string, threadRef: string) => Promise<SteerResult | { mismatch: true } | undefined>;
  maxAttempts: number;
  advisoryLock: AdvisoryLock;
  prepareRequest?: (request: OrchestratorInput) => Promise<OrchestratorInput>;
  authorize?: (target: Session, request: SessionSyscallBinding["request"]) => Promise<boolean>;
  reaches?: (target: Session, request: SessionSyscallBinding["request"], from: Session) => Promise<boolean>;
  personas?: Pick<PersonaService, "consultation">;
  validateRuntime?: (input: SessionOpenInput, scopeId: ScopeId) => Promise<void>;
  defaultModel?: (scopeId: ScopeId) => Promise<string>;
  roomAudience: (capability: CapabilityClaims) => Promise<{ internalRoom: boolean; members: Principal[] }>;
  conversations?: {
    search?: CoreSearch["search"];
    list(viewer: CapabilityClaims): Promise<Session[]>;
    canReadRoomSession(session: Session, capability: CapabilityClaims, members: readonly Principal[]): Promise<boolean>;
    start(
      actorId: string,
      input: {
        scopeId: ScopeId;
        forkOf?: string;
        text?: string;
        displayText?: string;
        title?: string;
        origin?: OrchestratorInput["origin"];
        sessionSenderId?: string;
        delegatingRunId?: string;
        personaId?: string;
      },
    ): Promise<{ session: Session; refused?: string } | { error: string }>;
    listPins?(
      tenant: Tenant,
      scope: ScopeId,
      viewer: CapabilityClaims,
      opts?: { limit?: number },
    ): Promise<{ scopeId: ScopeId; sessions: Session[] } | null>;
    pin?(tenant: Tenant, scope: ScopeId, sessionId: string, viewer: CapabilityClaims): Promise<ScopePinResult>;
    unpin?(tenant: Tenant, scope: ScopeId, sessionId: string, viewer: CapabilityClaims): Promise<ScopePinResult>;
  };
}

function autoTitle(task: string): string {
  const line = task.trim().split("\n")[0] ?? "";
  return line.length <= 60 ? line : `${line.slice(0, 57).trimEnd()}…`;
}

function replyText(item: Item): string | undefined {
  const text = proseText(item);
  if (text?.trim()) return text;
  return item.tool === null ? undefined : `[${item.tool}]`;
}

function lastAssistantText(items: readonly Item[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const e = items[i]!;
    if (e.kind === "Stop") {
      const before = items[i - 1];
      const partial = before && isAgentReply(before) ? replyText(before) : "";
      const reason = e.body.reason;
      return partial || `[system] Subagent stopped${typeof reason === "string" ? ` ${reason}` : ""}. No reply.`;
    }
    if (e.kind !== "AgentMessage" || e.variant === "files_delivered") continue;
    const text = replyText(e);
    if (text) return text;
  }
  return undefined;
}

function renderSubagentTask(input: { title: string; parentTitle: string; task: string }): string {
  return [
    "<subagent-task>",
    "<task>",
    input.task.trim(),
    "</task>",
    "",
    `You are the subagent session "${input.title}", spawned from the conversation "${input.parentTitle}". To message your parent use subagents send_message with target="parent"; use an exact sibling title or sessionId for peers, never filesystem paths. When your turn ends, your final message is delivered to your current parent session — make it the result, stated plainly. Your parent can change while you work; detached sessions have no automatic return. Use your judgment on details within the task's real limits; if an instruction seems to work against the goal, follow the goal and say so. Do not contact people, post to conversations, or change standing configuration unless the task says to. If you are blocked, end your turn saying exactly what you need.`,
    "</subagent-task>",
  ].join("\n");
}

export function renderSubagentMessage(sender: { title: string; sessionId: string }, text: string): string {
  return [
    `<subagent-message from="${xmlAttrEscape(sender.title)}" fromSessionId="${sender.sessionId}">`,
    xmlEscape(text.trim()),
    "</subagent-message>",
  ].join("\n");
}

function childRunRequest(child: Session, meta: SpawnMeta, text: string, displayText: string): OrchestratorInput {
  return {
    surface: meta.surface,
    ...(meta.surfaceOrigin ? { surfaceOrigin: meta.surfaceOrigin } : {}),
    actor: meta.actor,
    conversation: { ...meta.conversation, threadRef: child.threadRef },
    origin: sessionTurnOrigin(meta.origin, text),
    text,
    displayText,
    envelopeWrapped: true,
    ...carriedTurnFields(meta),
  };
}

export const AMBIENT_REACH_REFUSAL =
  "that helper belongs to another unprompted wake; only the wake that opened it can reach it.";

async function sessionAncestors(sessions: Pick<SessionStore, "get">, session: Session): Promise<Session[]> {
  const ancestors: Session[] = [];
  let current = session;
  const seen = new Set<string>();
  while (current.parentSessionId) {
    if (seen.has(current.id)) throw new Error("session parent cycle");
    seen.add(current.id);
    const parent = await sessions.get(current.parentSessionId);
    if (!parent) break;
    ancestors.push(parent);
    current = parent;
  }
  return ancestors;
}

export async function sessionTreeRoot(sessions: Pick<SessionStore, "get">, session: Session): Promise<Session> {
  return (await sessionAncestors(sessions, session)).at(-1) ?? session;
}

export async function surfaceFiredSession(
  sessions: Pick<SessionStore, "get" | "updateParticipantView">,
  from: string | Session,
  principalId: string,
): Promise<boolean> {
  const session = typeof from === "string" ? await sessions.get(from) : from;
  const root = session && (await sessionTreeRoot(sessions, session));
  if (!root?.fireAndForget) return false;
  await sessions.updateParticipantView(root.id, principalId, { archived: false });
  return true;
}

export async function stoppableRoot(
  sessions: Pick<SessionStore, "sameScopeAncestors">,
  session: Session,
): Promise<Session | undefined> {
  if (!session.parentSessionId) return undefined;
  return (await sessions.sameScopeAncestors([session.threadRef])).find((ancestor) => !ancestor.parentSessionId);
}

export async function sessionTreeWorking(
  sessions: Pick<SessionStore, "descendantsOf" | "getMany">,
  runs: Pick<RunStore, "activeForThreads">,
  root: Session,
): Promise<boolean> {
  const tree = (await treeSessions(sessions, root)).filter((session) => session.scopeId === root.scopeId);
  return (await runs.activeForThreads(tree.map((session) => session.threadRef))).size > 0;
}

export async function workingSessionThreadRefs(
  sessions: Pick<SessionStore, "sameScopeAncestors">,
  runs: Pick<RunStore, "activeSessionIds">,
  awaitingSessionIds: ReadonlySet<string>,
): Promise<Set<string>> {
  const active = await runs.activeSessionIds();
  const working = new Set(active);
  for (const ancestor of await sessions.sameScopeAncestors(active))
    if (!ancestor.parentSessionId && !awaitingSessionIds.has(ancestor.id)) working.add(ancestor.threadRef);
  return working;
}

export async function treeSessions(
  sessions: Pick<SessionStore, "descendantsOf" | "getMany">,
  root: Session,
): Promise<Session[]> {
  const ids = (await sessions.descendantsOf([root.id])).map((d) => d.id).filter((id) => id !== root.id);
  const below = await sessions.getMany({ ids, threadRefs: [] });
  return [root, ...below.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))];
}

export const PARENT_INTERRUPT = "by the parent agent";
export const ANCESTOR_STOP = "because the parent session was stopped";
export const USER_STOP = "by user";
export const USER_STOP_ALL = "by user (subagents too)";

type StopRequest = { reason?: string | undefined; scope?: StopScope; botRunsOnly?: boolean };

export const sparesDescendants = (scope: StopScope | undefined): boolean => scope === "run" || scope === "session";

async function stopOf(
  signals: Pick<RunSignalStore, "pending">,
  run: Run,
): Promise<{ scope: StopScope | undefined } | undefined> {
  if (run.result?.stopped) return { scope: run.result.stopScope };
  const abort = (await signals.pending(run.id)).find(({ signal }) => signal.kind === "abort");
  return abort && { scope: abort.signal.scope };
}

export async function runStopped(
  runs: Pick<RunStore, "get">,
  signals: Pick<RunSignalStore, "pending">,
  runId: string | undefined,
): Promise<"self" | "ancestor" | undefined> {
  const seen = new Set<string>();
  let self = false;
  for (let current = runId; current;) {
    if (seen.has(current)) return "ancestor";
    seen.add(current);
    const run = await runs.get(current);
    const stop = run && (await stopOf(signals, run));
    if (current === runId) self = !run || stop !== undefined;
    else if (!run || (stop && !sparesDescendants(stop.scope))) return "ancestor";
    current = run?.request.delegatingRunId;
  }
  return self ? "self" : undefined;
}

const unstarted = (run: Run): boolean => run.status === "pending" && run.attempts === 0 && run.turnUserSeq === null;
const interruptible = (run: Run): boolean => !unstarted(run) || Boolean(run.request.sessionSenderId);

async function abortRuns(
  deps: { runs: Pick<RunStore, "withdraw">; signals: Pick<RunSignalStore, "abort"> },
  targets: { run: Run; stop: StopRequest }[],
  pressedIn?: string,
): Promise<{ id: string; withdrawn: boolean }[]> {
  const aborts = targets.map(({ run, stop: { reason, scope, botRunsOnly } }) => ({
    runId: run.id,
    signal: {
      ...(reason ? { reason } : {}),
      ...(scope ? { scope } : {}),
      ...(botRunsOnly ? { botRunsOnly: true as const } : {}),
    },
  }));
  const [first] = targets;
  if (!first) return [];
  await inTenant(first.run.tenantId, (tenant) =>
    deps.signals.abort(tenant, aborts, pressedIn ? { in: pressedIn, reason: first.stop.reason } : undefined),
  );
  const stopped: { id: string; withdrawn: boolean }[] = [];
  for (const { run, stop } of targets) {
    const unstartedOnly = sparesDescendants(stop.scope);
    const withdrawn = run.status === "pending" && (await deps.runs.withdraw(run.id, { unstartedOnly }));
    stopped.push({ id: run.id, withdrawn });
  }
  return stopped;
}

export async function stopSessionRuns(
  deps: { runs: Pick<RunStore, "inFlightForThread" | "withdraw">; signals: Pick<RunSignalStore, "abort"> },
  session: Pick<Session, "id" | "threadRef">,
  stop: StopRequest & { pressedIn?: string | undefined },
  interrupt?: { by: string; mailbox: Pick<SessionMailbox, "send"> },
): Promise<{ id: string; withdrawn: boolean }[]> {
  const targets: { run: Run; stop: StopRequest }[] = [];
  const foreign = new Set<string>();
  for (const run of await deps.runs.inFlightForThread(session.threadRef)) {
    if ((interrupt && !interruptible(run)) || (stop.botRunsOnly && !run.request.botActor)) continue;
    const sender = interrupt && unstarted(run) ? run.request.sessionSenderId : undefined;
    if (interrupt && sender && sender !== interrupt.by) {
      foreign.add(run.id);
      await interrupt.mailbox.send({
        id: `interrupted-${run.id}`,
        recipientId: session.id,
        senderId: sender,
        actor: run.request.actor,
        ...(run.request.botActor ? { botActor: true } : {}),
        ...(fromWebhook(run.request.origin) ? { webhookOrigin: true } : {}),
        text: run.request.text,
        createdAt: run.createdAt,
      });
    }
    targets.push({ run, stop });
  }
  const stopped = await abortRuns(deps, targets, stop.pressedIn);
  return stopped.map(({ id, withdrawn }) => ({ id, withdrawn: withdrawn && !foreign.has(id) }));
}

async function acceptedFollowup(
  runs: Pick<RunStore, "getByDedupKey" | "inFlightForThread">,
  dedupKey: string | undefined,
  target: Session,
  stamped: string,
  title: string,
): Promise<SessionWriteResult | undefined> {
  const existing = dedupKey ? await runs.getByDedupKey(dedupKey) : null;
  if (!existing) return undefined;
  if (
    existing.sessionId !== target.threadRef ||
    (existing.request.text !== stamped && existing.request.text !== pgTextSafe(stamped))
  )
    return { ok: false, message: "the requestId was already used for different work" };
  const others = (await runs.inFlightForThread(target.threadRef)).filter((run) => run.id !== existing.id);
  return { ok: true, sessionId: target.id, title, delivered: "queued_turn", busy: others.length > 0 };
}

async function steerRunningTurn(
  deps: Pick<SessionSyscallDeps, "steerRun" | "resolveDedupedSteer">,
  inFlight: Run[],
  request: OrchestratorInput,
  message: { text: string; dedupKey: string | undefined },
): Promise<SteerDelivery | "mismatch" | undefined> {
  if (message.dedupKey && deps.resolveDedupedSteer) {
    const prior = await deps.resolveDedupedSteer(message.dedupKey, request.conversation.threadRef);
    if (prior) return "mismatch" in prior ? "mismatch" : classifySteerResult(prior);
  }
  const live = inFlight.find((run) => run.status === "running");
  if (
    !live ||
    (request.readOnly && !live.request.readOnly) ||
    (request.memoryNotebookOnly && !live.request.memoryNotebookOnly) ||
    Boolean(request.botActor) !== Boolean(live.request.botActor) ||
    fromWebhook(request.origin) !== fromWebhook(live.request.origin)
  )
    return undefined;
  const steered = await deps.steerRun(live, {
    kind: "steer",
    text: message.text,
    ts: `${Date.now()}.${randomUUID().slice(0, 8)}`,
    request: { ...replayableRequest(request), spawned: true },
    ...(message.dedupKey ? { dedupeKey: message.dedupKey } : {}),
  });
  return steered.sent ? classifySteerResult(steered) : "mismatch";
}

export async function stopSessionTree(
  deps: {
    sessions: Pick<SessionStore, "descendantsOf" | "getMany">;
    runs: Pick<RunStore, "inFlightForThreads" | "withdraw">;
    signals: Pick<RunSignalStore, "abort">;
  },
  root: Session,
  reason?: string,
  botRunsOnly?: boolean,
  pressedIn?: string,
): Promise<boolean> {
  const tree = (await treeSessions(deps.sessions, root)).filter((session) => session.scopeId === root.scopeId);
  const live = await deps.runs.inFlightForThreads(tree.map((session) => session.threadRef));
  const targets = live
    .filter((run) => !botRunsOnly || run.request.botActor)
    .map((run) => {
      const stop: StopRequest =
        run.sessionId === root.threadRef ? { reason } : { reason: ANCESTOR_STOP, scope: "ancestor" };
      return { run, stop: { ...stop, ...(botRunsOnly ? { botRunsOnly } : {}) } };
    });
  return (await abortRuns(deps, targets, pressedIn)).length > 0;
}

export async function sessionTreeRuns(
  sessions: Pick<SessionStore, "descendantsOf" | "getMany">,
  runs: Pick<RunStore, "inFlightForThreads">,
  root: Session,
): Promise<Run[]> {
  return runs.inFlightForThreads((await treeSessions(sessions, root)).map((session) => session.threadRef));
}

export function createSessionSyscalls(deps: SessionSyscallDeps): SessionSyscallsFactory {
  const lock = deps.advisoryLock;

  return {
    rejectMessage: (sessionId, messageId) => deps.mailbox.acknowledge(sessionId, [messageId]),
    forTurn(binding) {
      const carriedOrigin: TurnOrigin | undefined =
        webhookMark(binding.capability).webhookOrigin && !fromWebhook(binding.request.origin)
          ? asWebhookWork(binding.request.origin)
          : binding.request.origin;
      const callerTitle = binding.session.title?.trim() || "Untitled";

      const missingTarget = (ref: string) => `no session matches "${ref}" — use a sessionId from open, read, or list.`;

      async function resolveTarget(ref: string, writing = false, current?: Session): Promise<Session | string> {
        const missing = missingTarget(ref);
        const trimmed = ref.trim();
        if (!trimmed) return missing;
        const visible = (session: Session | null) =>
          session && sessionVisibleTo(binding.request, session) ? session : null;
        const self = current ?? (await deps.sessions.get(binding.session.id));
        const found = (session: Session | null) => {
          if (!session || session.scopeId !== binding.scopeId) return missing;
          if (visible(session)) return session;
          if (session.id !== self?.parentSessionId) return missing;
          return writing ? session : HIDDEN_PARENT;
        };
        if (trimmed.toLowerCase() === "parent")
          return found(self?.parentSessionId ? await deps.sessions.get(self.parentSessionId) : null);
        const byId = await deps.sessions.get(trimmed);
        if (byId) return found(byId);
        const byThread = await deps.sessions.getByThread(trimmed);
        if (byThread) return found(byThread);
        const children = await deps.sessions.childrenOf(binding.session.id);
        const siblings = self?.parentSessionId ? await deps.sessions.childrenOf(self.parentSessionId) : [];
        const named = [...children, ...siblings].filter(
          (c) => c.scopeId === binding.scopeId && c.title?.trim().toLowerCase() === trimmed.toLowerCase() && visible(c),
        );
        return named.find((c) => !c.spawnMeta?.retired) ?? named[0] ?? missing;
      }

      function sidebarRefusal(): string | null {
        if (binding.request.swarm) return "swarm workers coordinate through the swarm API.";
        return null;
      }

      const visibleTitle = (target: Session) =>
        (sessionVisibleTo(binding.request, target) && target.title?.trim()) || target.id;

      async function mutatePin(
        action: "pin" | "unpin",
        input: { target?: string; scope?: ScopeId },
      ): Promise<SessionPinActionResult> {
        try {
          await currentCaller();
        } catch (error) {
          return { ok: false, message: errMessage(error) };
        }
        const conversations = deps.conversations;
        const fn = action === "pin" ? conversations?.pin : conversations?.unpin;
        if (!fn || !binding.tenant) return { ok: false, message: "scope pins aren't available on this deployment." };
        const refusal = sidebarRefusal();
        if (refusal) return { ok: false, message: refusal };
        if (binding.request.readOnly) return { ok: false, message: "a read-only turn cannot pin or unpin sessions." };
        if (binding.request.botActor)
          return { ok: false, message: "a turn doing a Slack bot's work cannot pin or unpin sessions." };
        const sessionId = input.target?.trim() || binding.session.id;
        const scope = (input.scope?.trim() || binding.scopeId) as ScopeId;
        const result = await fn(binding.tenant, scope, sessionId, binding.capability);
        if (result.status === "ok")
          return { ok: true, scopeId: result.scopeId, sessionId: result.sessionId, pinned: result.pinned };
        if (result.status === "invalid") return { ok: false, message: result.message };
        if (result.status === "forbidden")
          return { ok: false, message: `you don't have permission to ${action} sessions on ${scope}.` };
        return { ok: false, message: `scope ${scope} or session ${sessionId} was not found or is not accessible.` };
      }

      function peerRefusal(target: Session): string | null {
        const refusal = sidebarRefusal();
        if (refusal) return refusal;
        if (!isSidebarSession(target))
          return `"${visibleTitle(target)}" is a subagent, not a session — use the subagents tool for it.`;
        return null;
      }

      function uniquePrincipals(principals: readonly Principal[]): Principal[] {
        const seen = new Map<string, Principal>();
        for (const person of principals) {
          const key = personKey(person.id);
          if (!key) return [];
          if (!seen.has(key)) seen.set(key, person);
        }
        return [...seen.values()];
      }

      async function liveAudience(): Promise<{ members: Principal[]; inOwnPrivate: boolean } | null> {
        if (binding.request.surfaceOrigin?.audience === "external") return null;
        const live = await deps.roomAudience(binding.capability);
        if (!live.internalRoom) return null;
        const combined = [
          ...live.members,
          ...binding.request.conversation.audience,
          ...(binding.request.conversation.publishMembers ?? []),
        ];
        if (combined.some((person) => person.type !== "internal")) return null;
        const members = uniquePrincipals(combined);
        if (!members.length) return null;
        return {
          members,
          inOwnPrivate:
            members.length === 1 &&
            samePerson(members[0]!.id, binding.request.actor.id) &&
            selfReadAudience(binding.capability, binding.capability.actorId).inOwnPrivate,
        };
      }

      async function allParticipantsPresent(sessionId: string, members: readonly Principal[]): Promise<boolean> {
        return hasAllPeople(
          await deps.sessions.participantsOf(sessionId),
          members.map((person) => person.id),
        );
      }

      async function filterByParticipants<T extends { id: string }>(
        sessions: readonly T[],
        members: readonly Principal[],
      ): Promise<T[]> {
        return filterSessionsByParticipants(
          deps.sessions,
          sessions,
          members.map((person) => person.id),
        );
      }

      async function sameTree(
        current: Session,
        target: Session,
        sessions: Pick<SessionStore, "get"> = deps.sessions,
        callerRoot?: () => Promise<Session>,
      ): Promise<boolean> {
        if (target.id === current.id || target.parentSessionId === current.id || current.parentSessionId === target.id)
          return true;
        const [a, b] = await Promise.all([
          callerRoot ? callerRoot() : sessionTreeRoot(sessions, current),
          sessionTreeRoot(sessions, target),
        ]);
        return a.id === b.id;
      }

      async function canAccessCrossTree(
        target: Session,
        audience: { members: Principal[]; inOwnPrivate: boolean } | null,
        participantsMatch: boolean | (() => Promise<boolean>),
      ): Promise<boolean> {
        if (!audience) return false;
        const matched = typeof participantsMatch === "boolean" ? participantsMatch : await participantsMatch();
        if (!matched) return false;
        if (audience.inOwnPrivate) return true;
        if (!isSidebarSession(target) || !deps.conversations) return false;
        return deps.conversations.canReadRoomSession(target, binding.capability, audience.members);
      }

      async function canReadTarget(
        current: Session,
        target: Session,
        audience: { members: Principal[]; inOwnPrivate: boolean },
      ): Promise<boolean> {
        if (audience.inOwnPrivate || (await sameTree(current, target)))
          return allParticipantsPresent(target.id, audience.members);
        return canAccessCrossTree(target, audience, () => allParticipantsPresent(target.id, audience.members));
      }

      function isUnsolicitedAmbient(): boolean {
        const ambient = ambientActorId();
        return (
          binding.request.actor.id === ambient &&
          binding.request.surfaceOrigin?.audience !== "external" &&
          binding.request.conversation.audience.every((person) => person.id === ambient) &&
          !binding.request.conversation.publishMembers?.length
        );
      }

      function workedWithOutsiders(session: Session): boolean {
        return storedContext(session)?.conversation.audience.some((person) => person.type !== "internal") === true;
      }

      async function unsolicitedAmbientOwnTree(current: Session, target: Session): Promise<boolean> {
        return (
          isUnsolicitedAmbient() &&
          (await sameTree(current, target)) &&
          (!deps.reaches || (await deps.reaches(target, binding.request, binding.session)))
        );
      }

      async function filterVisibleChildren(current: Session, children: readonly Session[]): Promise<Session[]> {
        if (!children.length) return [];
        const audience = await liveAudience();
        if (audience) return filterByParticipants(children, audience.members);
        if (!isUnsolicitedAmbient()) return [];
        const allowed = await Promise.all(
          children.map(async (child) => ((await unsolicitedAmbientOwnTree(current, child)) ? child : null)),
        );
        return allowed.filter((child): child is Session => child !== null);
      }

      async function resolveCaller(): Promise<{ request: OrchestratorInput; current: Session }> {
        binding.request.cancel?.throwIfAborted();
        if (await runStopped(deps.runs, deps.signals, binding.request.runId))
          throw new Error("this delegated task was stopped");
        if (deps.enabled && !(await deps.enabled(binding.request.actor.id)))
          throw new Error("persistent subagents are not enabled for this user");
        const current = await deps.sessions.get(binding.session.id);
        if (!current) throw new Error("this session no longer exists; nothing was started or sent.");
        if (current.scopeId !== binding.scopeId)
          throw new Error(
            `this session moved from ${binding.scopeId} to ${current.scopeId}; nothing was started or sent.`,
          );
        if (deps.authorize && !(await deps.authorize(current, binding.request)))
          throw new Error(
            binding.request.actor.id === ambientActorId()
              ? `an unprompted channel run can start helpers only in its own channel (${binding.scopeId} here), with an internal audience that external Slack policy allows, and this run doesn't meet that; nothing was started or sent.`
              : `${binding.request.actor.id} can't currently be confirmed as a member of ${binding.scopeId}, so helpers can't run here; nothing was started or sent.`,
          );
        const request: OrchestratorInput = {
          ...binding.request,
          origin: carriedOrigin ?? { kind: "automation" },
          text: "",
        };
        return { request: deps.prepareRequest ? await deps.prepareRequest(request) : request, current };
      }

      const currentCaller = async (): Promise<OrchestratorInput> => (await resolveCaller()).request;

      return {
        backgroundSubagents:
          binding.request.surface === "web" &&
          !!binding.request.origin &&
          isPersonAuthored(binding.request.origin.kind) &&
          isSidebarSession(binding.session),
        async receive(timeoutMs = 0, signal) {
          const deadline = Date.now() + Math.min(60_000, Math.max(0, timeoutMs));
          do {
            binding.request.cancel?.throwIfAborted();
            const startedBy = binding.request.delegatingRunId;
            const messages = (await deps.mailbox.pending(binding.session.id)).flatMap((message) => {
              if (message.webhookOrigin && !fromWebhook(carriedOrigin))
                return message.wake ? [] : [{ ...message, peerDepth: undefined }];
              if (message.fromPerson === undefined || message.senderRunId === startedBy) return [message];
              return message.wake ? [] : [{ ...message, fromPerson: undefined }];
            });
            if (!messages.length && !timeoutMs) return [];
            const { request: caller, current } = await resolveCaller();
            const audience = await liveAudience();
            const unsolicited = isUnsolicitedAmbient();
            const visible: SessionMessage[] = [];
            const senderIds = [...new Set(messages.map((message) => message.senderId))];
            const [senders, bySender] = await Promise.all([
              deps.sessions.getForParticipants(
                senderIds.map((sessionId) => ({ sessionId, principalId: caller.actor.id })),
              ),
              audience ? deps.sessions.participantsOfMany(senderIds) : undefined,
            ]);
            const senderById = new Map(senderIds.map((id, i) => [id, senders[i]]));
            const memberIds = audience?.members.map((person) => person.id) ?? [];
            const senderAllowed = new Map<string, boolean>();
            const fetched = new Map<string, Promise<Session | null>>();
            const cachedSessions = {
              get(id: string) {
                let pending = fetched.get(id);
                if (!pending) {
                  pending = deps.sessions.get(id);
                  fetched.set(id, pending);
                }
                return pending;
              },
            };
            let callerRoot: Promise<Session> | undefined;
            const getCallerRoot = () => (callerRoot ??= sessionTreeRoot(cachedSessions, current));
            for (const message of messages) {
              let ok = senderAllowed.get(message.senderId);
              if (ok === undefined) {
                ok = false;
                const sender = senderById.get(message.senderId);
                if (
                  sender &&
                  sender.scopeId === binding.scopeId &&
                  (audience || unsolicited || workedWithOutsiders(sender)) &&
                  (!deps.authorize || (await deps.authorize(sender, caller)))
                ) {
                  if (audience?.inOwnPrivate) {
                    ok = await canAccessCrossTree(
                      sender,
                      audience,
                      hasAllPeople(bySender?.get(sender.id) ?? [], memberIds),
                    );
                  } else {
                    const inSameTree = await sameTree(current, sender, cachedSessions, getCallerRoot);
                    if (
                      (unsolicited || !audience) &&
                      inSameTree &&
                      (!deps.reaches || (await deps.reaches(sender, binding.request, binding.session)))
                    )
                      ok = true;
                    else if (audience)
                      ok =
                        inSameTree ||
                        (await canAccessCrossTree(
                          sender,
                          audience,
                          hasAllPeople(bySender?.get(sender.id) ?? [], memberIds),
                        ));
                  }
                }
                senderAllowed.set(message.senderId, ok);
              }
              if (!ok) continue;
              visible.push(message);
            }
            if (visible.length || Date.now() >= deadline || signal?.aborted) return visible;
            await sleep(Math.min(250, deadline - Date.now()));
          } while (Date.now() <= deadline);
          return [];
        },
        async acknowledge(ids) {
          await deps.mailbox?.acknowledge(binding.session.id, ids);
        },
        async open(input) {
          if (binding.session.sideChat && !binding.session.sideChat.expanded)
            return { ok: false, message: "Side chats cannot launch subagents. Open this chat as a session first." };
          return lock
            .withLock("session-tree-admission", async (): Promise<SessionOpenResult> => {
              if (binding.request.swarm || binding.session.threadRef.startsWith("swarm:"))
                throw new Error("swarm workers coordinate through the swarm API");
              const caller = await currentCaller();
              if (binding.request.privateSessionMessage)
                throw new Error("private session messages cannot delegate new work");
              const task = input.task?.trim();
              if (!task)
                return { ok: false, message: "open requires a task: the full instruction the subagent works from." };
              const threadRef = `${SUBAGENT_THREAD_PREFIX}${
                input.requestId
                  ? hashId([binding.session.id, binding.request.runId ?? "", input.requestId], 40)
                  : randomUUID()
              }`;
              const fingerprint = hashId([canonicalJson(input)], 40);
              const existing = await deps.sessions.getByThread(threadRef);
              if (existing?.spawnMeta?.openFingerprint && existing.spawnMeta.openFingerprint !== fingerprint)
                throw new Error("the requestId was already used for different work");
              const initialRun = await deps.runs.getByDedupKey(`subagent-open:${threadRef}`);
              if (existing && initialRun)
                return {
                  ok: true,
                  sessionId: existing.id,
                  title: visibleTitle(existing),
                  ...(existing.spawnMeta?.isolation ? { isolation: existing.spawnMeta.isolation } : {}),
                };
              const runtime =
                existing?.spawnMeta ??
                (await openRuntime(
                  input,
                  parentRuntime(binding.request, binding.switchedRuntime?.()),
                  async (choice) => {
                    await deps.validateRuntime?.({ ...input, ...choice }, binding.scopeId);
                  },
                  async () => deps.defaultModel?.(binding.scopeId),
                ));
              const worn = binding.request.personaId;
              let personaId = worn;
              let via = binding.session.spawnMeta?.personaVia;
              if (input.persona) {
                if (
                  !binding.tenant ||
                  binding.request.surfaceOrigin?.audience === "external" ||
                  (!worn && binding.request.botActor)
                )
                  throw new Error("Bots are unavailable here.");
                const sources =
                  via || binding.request.botActor ? [] : ((await binding.consultationScopes?.()) ?? [binding.scopeId]);
                const match = await deps.personas?.consultation(
                  binding.tenant,
                  input.persona.trim(),
                  sources,
                  worn ? scopeId("persona", worn) : undefined,
                );
                if (!match) throw new Error("No unique accessible bot matches. Use its ID or check sharing.");
                personaId = match.id;
                via = match.direct ? [] : [...(via ?? []), worn!];
              }
              const child = await deps.sessions.getOrCreateByThread(
                threadRef,
                binding.session.type,
                binding.scopeId,
                binding.session.channelName,
                binding.session.surface ?? binding.request.surface,
              );
              const title = existing ? visibleTitle(existing) : input.name?.trim() || autoTitle(task);
              const readOnly = input.readOnly || binding.request.readOnly;
              const isolation = existing?.spawnMeta
                ? existing.spawnMeta.isolation
                : childIsolation({
                    requested: input.isolation,
                    parent: binding.session.spawnMeta?.isolation,
                    childId: child.id,
                    title,
                    readOnly,
                  });
              const meta: SpawnMeta = {
                ...sessionContextOf({
                  ...binding.request,
                  surface: binding.request.surface ?? binding.session.surface ?? "web",
                  origin: caller.origin,
                  readOnly,
                  model: runtime.model,
                  thinkingLevel: runtime.thinkingLevel,
                  fastMode: runtime.fastMode,
                  text: "",
                }),
                origin: caller.origin,
                openFingerprint: fingerprint,
                personaId,
                personaVia: via,
                ...(binding.request.surfaceOrigin ? { surfaceOrigin: binding.request.surfaceOrigin } : {}),
                ...(isolation ? { isolation } : {}),
                ...(input.persistent ? { persistent: true } : {}),
              };
              if (!existing?.spawnMeta) {
                await deps.sessions.setParentSession(child.id, binding.session.id);
                await deps.sessions.setSpawnMeta(child.id, meta);
              }
              await deps.sessions.addParticipants(
                [child.id],
                [
                  binding.request.actor.id,
                  ...(binding.request.sessionParticipantIds ?? [
                    ...binding.request.conversation.audience.map((p) => p.id),
                    ...(binding.request.conversation.publishMembers ?? []).map((p) => p.id),
                  ]),
                ],
              );
              await deps.sessions.updateTitle(child.id, title);
              const text = renderSubagentTask({ title, parentTitle: callerTitle, task });
              const request = {
                ...childRunRequest(child, meta, text, task),
                sessionSenderId: binding.session.id,
                ...(binding.request.runId ? { delegatingRunId: binding.request.runId } : {}),
              };
              await deps.runs.enqueue({
                sessionId: child.threadRef,
                dedupKey: `subagent-open:${threadRef}`,
                request: deps.prepareRequest ? await deps.prepareRequest(request) : request,
                maxAttempts: deps.maxAttempts,
              });
              return { ok: true, sessionId: child.id, title, ...(isolation ? { isolation } : {}) };
            })
            .catch((error): SessionOpenResult => ({ ok: false, message: errMessage(error) }));
        },

        async write(input) {
          return lock
            .withLock("session-tree-admission", async (): Promise<SessionWriteResult> => {
              if (binding.request.swarm || binding.session.threadRef.startsWith("swarm:"))
                throw new Error("swarm workers coordinate through the swarm API");
              const { request: caller, current } = await resolveCaller();
              const target = await resolveTarget(input.target, !input.interrupt, current);
              if (typeof target === "string") return { ok: false, message: target };
              if (target.id === binding.session.id)
                return { ok: false, message: "a session cannot message itself — just continue your turn." };
              if (!(await deps.sessions.getForParticipant(target.id, binding.request.actor.id)))
                return { ok: false, message: "you are not a participant in that session." };
              if (deps.reaches && !(await deps.reaches(target, binding.request, binding.session)))
                return { ok: false, message: AMBIENT_REACH_REFUSAL };
              if (!(await sameTree(current, target))) {
                const audience = await liveAudience();
                if (
                  !(await canAccessCrossTree(target, audience, () =>
                    allParticipantsPresent(target.id, audience!.members),
                  ))
                )
                  return { ok: false, message: missingTarget(input.target) };
              }
              if (target.threadRef.startsWith("swarm:"))
                throw new Error("send messages to swarm workers through the swarm API");
              const refusal = input.peer ? peerRefusal(target) : null;
              if (refusal) return { ok: false, message: refusal };
              if (target.spawnMeta?.retired && target.parentSessionId === binding.session.id)
                return {
                  ok: false,
                  message:
                    "that subagent finished and retired; open a fresh one with `open` (its result is already in your transcript).",
                };
              if (deps.authorize && !(await deps.authorize(target, caller)))
                return { ok: false, message: "you no longer have access to the target session" };
              const meta = storedContext(target);
              if (!meta) return { ok: false, message: "the target has no verified runtime context yet" };
              const privateChild = isSubagentThreadRef(target.threadRef);
              const privateMessage = binding.request.privateSessionMessage === true || !privateChild;
              const messageDepth = (binding.request.sessionMessageDepth ?? 0) + 1;
              if (binding.request.privateSessionMessage && messageDepth > SESSION_MESSAGE_DEPTH_CAP)
                throw new Error("private session message reply limit reached");
              const prepared = childRunRequest(
                target,
                {
                  ...meta,
                  ...(target.parentSessionId
                    ? {
                        model: target.spawnMeta?.model,
                        thinkingLevel: target.spawnMeta?.thinkingLevel,
                        fastMode: target.spawnMeta?.fastMode,
                      }
                    : {}),
                  surface: meta.surface ?? target.surface ?? "web",
                  actor: caller.actor,
                  origin: caller.origin,
                  readOnly: privateMessage || caller.readOnly || meta.readOnly || target.spawnMeta?.readOnly,
                  memoryNotebookOnly: caller.memoryNotebookOnly || meta.memoryNotebookOnly,
                  botActor: caller.botActor,
                },
                "",
                "",
              );
              const request = deps.prepareRequest ? await deps.prepareRequest(prepared) : prepared;
              const title = visibleTitle(target);
              if (input.interrupt) {
                if (privateMessage)
                  return { ok: false, message: "ordinary sessions accept private messages, not interrupts" };
                if (caller.readOnly && !target.spawnMeta?.readOnly)
                  return { ok: false, message: "a read-only session cannot interrupt a writable task" };
                if (caller.memoryNotebookOnly && !meta.memoryNotebookOnly)
                  return {
                    ok: false,
                    message: "a notebook-only turn cannot interrupt a session that isn't notebook-only",
                  };
                if (
                  caller.botActor &&
                  (await deps.runs.inFlightForThread(target.threadRef)).some((run) => !run.request.botActor)
                )
                  return { ok: false, message: "a Slack bot's turn cannot interrupt a person's task" };
              }
              const text = input.text?.trim();
              if (!text) {
                if (!input.interrupt)
                  return { ok: false, message: "send_message requires `text` (or interrupt: true)." };
                return (
                  await stopSessionRuns(
                    deps,
                    target,
                    { reason: PARENT_INTERRUPT, scope: "run" },
                    {
                      by: binding.session.id,
                      mailbox: deps.mailbox,
                    },
                  )
                ).length
                  ? { ok: true, sessionId: target.id, title, delivered: "interrupted" }
                  : { ok: false, message: `subagent "${title}" is not running — nothing to interrupt.` };
              }
              if (text.length > 16_000) return { ok: false, message: "message exceeds 16000 characters" };
              const stamped = renderSubagentMessage({ title: callerTitle, sessionId: binding.session.id }, text);
              const messageId = input.requestId
                ? hashId([binding.session.id, binding.request.runId ?? "", input.requestId], 40)
                : randomUUID();
              const mail = { id: messageId, text: stamped };
              const inFlight = await deps.runs.inFlightForThread(target.threadRef);
              const busy = inFlight.length > 0;
              const leaveMail = async (notWoken?: string): Promise<SessionWriteResult> => {
                await deps.mailbox.send({
                  ...mail,
                  recipientId: target.id,
                  senderId: binding.session.id,
                  actor: caller.actor,
                  ...(caller.botActor ? { botActor: true } : {}),
                  ...(fromWebhook(caller.origin) ? { webhookOrigin: true } : {}),
                  createdAt: Date.now(),
                });
                const reason = notWoken ? { notWoken } : {};
                return { ok: true, sessionId: target.id, title, delivered: "queued_message", busy, ...reason };
              };
              if (!input.wake && !input.interrupt) return leaveMail();
              if (binding.request.privateSessionMessage)
                return leaveMail("a private turn cannot start work in another session");
              if (caller.memoryNotebookOnly && !meta.memoryNotebookOnly)
                return leaveMail("a notebook-only turn cannot start work in a session that isn't notebook-only");
              if (isPeerMessage(binding.session, target)) {
                if (caller.readOnly) return leaveMail("a read-only turn cannot start work in another conversation");
                if (messageDepth > SESSION_MESSAGE_DEPTH_CAP)
                  return leaveMail(
                    `${SESSION_MESSAGE_DEPTH_CAP} conversations already woke each other in a row, so this one stops the chain`,
                  );
                const woken = await wakePeer(
                  deps,
                  binding.session,
                  target,
                  { ...binding.request, origin: caller.origin, peerDepth: messageDepth },
                  mail,
                ).catch((error: unknown) => ({ failed: errMessage(error) }));
                if (typeof woken === "object") return leaveMail(woken.failed);
                const delivered = woken === "woken" ? "queued_turn" : "queued_message";
                return { ok: true, sessionId: target.id, title, delivered, busy: woken === "busy" };
              }
              if (!target.parentSessionId || (target.id === binding.session.parentSessionId && !input.interrupt)) {
                if (caller.readOnly) return leaveMail("a read-only subagent cannot start a turn in its parent");
                const source = { ...binding.request, origin: caller.origin };
                const woken = await wakeOwnParent(deps, binding.session.id, target, source, mail).catch(
                  (error: unknown) => ({ failed: errMessage(error) }),
                );
                if (typeof woken === "object") return leaveMail(woken.failed);
                if (!woken)
                  return leaveMail(
                    "a message can start a turn in a top-level conversation only when it is the sender's own parent",
                  );
                const delivered = woken === "woken" ? "queued_turn" : "queued_message";
                return { ok: true, sessionId: target.id, title, delivered, busy: woken === "busy" };
              }
              const dedupKey = input.requestId ? `subagent-followup:${messageId}` : undefined;
              const accepted = await acceptedFollowup(deps.runs, dedupKey, target, stamped, title);
              if (accepted) return accepted;
              request.origin = sessionTurnOrigin(request.origin, stamped);
              request.sessionSenderId = binding.session.id;
              request.delegatingRunId = binding.request.runId;
              const steered =
                input.interrupt || privateMessage
                  ? undefined
                  : await steerRunningTurn(
                      deps,
                      inFlight,
                      { ...request, text: stamped, displayText: text },
                      {
                        text,
                        dedupKey,
                      },
                    );
              if (steered === "mismatch")
                return { ok: false, message: "the requestId was already used for different work" };
              if (steered === "steered")
                return { ok: true, sessionId: target.id, title, delivered: "steered", busy: true };
              if (steered === "replayed") return { ok: true, sessionId: target.id, title, delivered: "queued_turn" };
              if (steered === "refused")
                return { ok: false, message: `subagent "${title}" finished its turn and did not accept this message.` };
              const stopped = input.interrupt
                ? await stopSessionRuns(
                    deps,
                    target,
                    { reason: PARENT_INTERRUPT, scope: "run" },
                    {
                      by: binding.session.id,
                      mailbox: deps.mailbox,
                    },
                  )
                : [];
              await deps.runs
                .enqueue({
                  sessionId: target.threadRef,
                  dedupKey,
                  request: {
                    ...request,
                    ...(privateMessage
                      ? { privateSessionMessage: true as const, sessionMessageDepth: messageDepth }
                      : {}),
                    text: stamped,
                    displayText: text,
                  },
                  maxAttempts: deps.maxAttempts,
                })
                .catch((error: unknown) => {
                  if (!stopped.length) throw error;
                  const withdrawn = stopped.filter((run) => run.withdrawn).length;
                  const done = [
                    ...(stopped.length > withdrawn ? ["stopped its current run"] : []),
                    ...(withdrawn
                      ? [
                          `withdrew ${withdrawn === 1 ? "your queued message" : `your ${withdrawn} queued messages`} to it`,
                        ]
                      : []),
                  ].join(" and ");
                  throw new Error(`${done}, but this message was not queued: ${errMessage(error)}`);
                });
              if (stopped.length) return { ok: true, sessionId: target.id, title, delivered: "interrupted" };
              return { ok: true, sessionId: target.id, title, delivered: "queued_turn", busy };
            })
            .catch((error): SessionWriteResult => ({ ok: false, message: errMessage(error) }));
        },

        async read(input) {
          const { current } = await resolveCaller();
          if (!input.target?.trim()) {
            const candidates = await visibleChildren(deps, binding, await deps.sessions.childrenOf(binding.session.id));
            const permitted = await filterVisibleChildren(current, candidates);
            if (!permitted.length) return { ok: true, mode: "children", children: [] };
            const activities = await subagentActivity(deps, permitted);
            const recentByChild = await deps.sessions.visibleItemsMany(
              activities.map(({ session }) => session.id),
              binding.request.actor.id,
              LAST_SAID_SCAN,
            );
            const summaries: SessionChildSummary[] = activities.map(({ session: child, activity }) => {
              const said = lastAssistantText(recentByChild.get(child.id) ?? []);
              return {
                sessionId: child.id,
                title: visibleTitle(child),
                activity,
                ...(said ? { lastSaid: snippet(said, 200) } : {}),
                ...(child.spawnMeta?.isolation ? { isolation: child.spawnMeta.isolation } : {}),
              };
            });
            return { ok: true, mode: "children", children: summaries };
          }
          if (input.peer) {
            const swarmRefusal = sidebarRefusal();
            if (swarmRefusal) return { ok: false, message: swarmRefusal };
          }
          const target = await resolveTarget(input.target, false, current);
          if (typeof target === "string") return { ok: false, message: target };
          const limit = Math.min(Math.max(1, input.limit ?? READ_DEFAULT_LIMIT), 200);
          const maxChars = Math.min(Math.max(200, input.maxChars ?? READ_DEFAULT_MAX_CHARS), READ_MAX_CHARS_CEILING);
          if (!(await deps.sessions.getForParticipant(target.id, binding.request.actor.id)))
            return { ok: false, message: missingTarget(input.target) };
          if (deps.reaches && !(await deps.reaches(target, binding.request, binding.session)))
            return { ok: false, message: AMBIENT_REACH_REFUSAL };
          if (!(await unsolicitedAmbientOwnTree(current, target))) {
            const audience = await liveAudience();
            if (!audience || !(await canReadTarget(current, target, audience)))
              return { ok: false, message: missingTarget(input.target) };
          }
          const refusal = input.peer ? peerRefusal(target) : null;
          if (refusal) return { ok: false, message: refusal };
          const items = await deps.sessions.visibleItems(target.id, binding.request.actor.id, { limit });
          const lines: string[] = [];
          for (const item of items) {
            const text = replyText(item);
            if (!text) continue;
            lines.push(`${item.kind}#${item.seq} ${snippet(text, 300)}`);
          }
          let rendered = lines.join("\n");
          if (rendered.length > maxChars) rendered = `…${rendered.slice(rendered.length - maxChars)}`;
          const activity = await sessionActivity(deps, target);
          return {
            ok: true,
            mode: "transcript",
            sessionId: target.id,
            title: visibleTitle(target),
            status: activity?.status ?? "idle",
            ...(activity && !input.peer ? { activity } : {}),
            rendered: rendered || "[no readable entries yet]",
          };
        },
        async liveSubagents() {
          const children = await deps.sessions.childrenOf(binding.session.id);
          if (!children.length) return "";
          const caller = await resolveCaller().catch(swallowAs("session-syscalls: liveSubagents caller check", null));
          if (!caller) return "";
          const permitted = await filterVisibleChildren(caller.current, children);
          if (!permitted.length) return "";
          return liveSubagentsNote(await openChildren(deps, binding, permitted), visibleTitle);
        },
        async search(input) {
          const caller = await currentCaller();
          const refusal = sidebarRefusal();
          if (refusal) throw new Error(refusal);
          const search = deps.conversations?.search;
          if (!search) throw new Error("session search isn't available on this deployment.");
          if (caller.conversation.kind !== "dm" && !caller.conversation.publishMembers?.length)
            throw new Error("search requires the complete principal set for a shared conversation");
          const audience = await liveAudience();
          const destination = caller.origin?.kind === "automation" ? caller.origin.destination : undefined;
          const combined = [
            ...(audience?.members ?? []),
            caller.actor,
            ...caller.conversation.audience,
            ...(caller.conversation.publishMembers ?? []),
          ];
          const principals = uniquePrincipals(combined);
          if (
            !audience ||
            caller.surfaceOrigin?.audience === "external" ||
            combined.some((p) => p.type !== "internal") ||
            !principals.length ||
            (destination !== undefined &&
              destination.audienceScopeId !== binding.scopeId &&
              !ownPrivateConversation(caller.actor.id, binding.scopeId, destination.audienceScopeId))
          )
            throw new Error("search requires an all-internal conversation");
          if (!input.query.trim()) throw new Error("search requires a query");
          return search({
            query: input.query,
            principals,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
            botActor: caller.botActor,
            capability: binding.capability,
          });
        },
        async list(input) {
          await currentCaller();
          const conversations = deps.conversations;
          if (!conversations) return { ok: false, message: "sessions aren't available on this deployment." };
          const refusal = sidebarRefusal();
          if (refusal) return { ok: false, message: refusal };
          const requestedScope = input?.scope?.trim();
          if (requestedScope) {
            if (!conversations.listPins || !binding.tenant)
              return { ok: false, message: "scope pins aren't available on this deployment." };
            const view = await conversations.listPins(binding.tenant, requestedScope as ScopeId, binding.capability, {
              limit: SESSION_LIST_LIMIT,
            });
            if (!view) return { ok: false, message: `scope "${requestedScope}" was not found or is not accessible.` };
            const shown = view.sessions;
            const active = await deps.runs.activeForThreads(shown.map((session) => session.threadRef));
            return {
              ok: true,
              sessions: shown.map((session) => ({
                sessionId: session.id,
                title: session.title?.trim() || "Untitled",
                status: runState(active.get(session.threadRef)),
                current: session.id === binding.session.id,
                pinned: true,
              })),
            };
          }
          const audience = await liveAudience();
          if (!audience) return { ok: true, sessions: [] };
          const pinScopes: ScopeId[] = [
            binding.scopeId,
            ...(binding.request.personaId ? [`persona:${binding.request.personaId}` as ScopeId] : []),
          ];
          const tenant = binding.tenant;
          const [allListed, pinViews] = await Promise.all([
            conversations.list(binding.capability),
            conversations.listPins && tenant
              ? Promise.all(pinScopes.map((scope) => conversations.listPins!(tenant, scope, binding.capability)))
              : Promise.resolve([]),
          ]);
          const pinnedIds = new Set(pinViews.flatMap((view) => view?.sessions.map((s) => s.id) ?? []));
          const candidates = allListed.filter(
            (s) =>
              s.scopeId === binding.scopeId &&
              isSidebarSession(s) &&
              !s.archived &&
              (!binding.mainChat || s.personaId === binding.request.personaId),
          );
          const visible = await filterByParticipants(candidates, audience.members);
          const recent = visible
            .sort((a, b) => (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt))
            .slice(0, SESSION_LIST_LIMIT);
          const active = await deps.runs.activeForThreads(recent.map((session) => session.threadRef));
          const sessions: SessionListEntry[] = recent.map((session) => ({
            sessionId: session.id,
            title: session.title?.trim() || "Untitled",
            status: runState(active.get(session.threadRef)),
            current: session.id === binding.session.id,
            ...(pinnedIds.has(session.id) ? { pinned: true } : {}),
          }));
          const omitted = visible.length - recent.length;
          return { ok: true, sessions, ...(omitted > 0 ? { omitted } : {}) };
        },
        async pin(input) {
          return mutatePin("pin", input);
        },
        async unpin(input) {
          return mutatePin("unpin", input);
        },
        async start(input) {
          try {
            await currentCaller();
          } catch (error) {
            return { ok: false, message: errMessage(error) };
          }
          const conversations = deps.conversations;
          if (!conversations) return { ok: false, message: "sessions aren't available on this deployment." };
          const refusal = sidebarRefusal();
          if (refusal) return { ok: false, message: refusal };
          if (binding.request.readOnly) return { ok: false, message: "a read-only turn cannot create sessions." };
          if (binding.request.botActor)
            return { ok: false, message: "a turn doing a Slack bot's work cannot create sessions." };
          const text = input.text?.trim();
          if (!input.fork && !text)
            return { ok: false, message: "new requires `text`: the new session's first message." };
          if (text && text.length > 16_000) return { ok: false, message: "text exceeds 16000 characters" };
          const coordinated = binding.mainChat === true && !input.fork;
          const out = await conversations
            .start(binding.request.actor.id, {
              scopeId: binding.scopeId,
              origin: carriedOrigin,
              sessionSenderId: binding.session.id,
              ...(binding.request.runId ? { delegatingRunId: binding.request.runId } : {}),
              ...(input.fork ? { forkOf: binding.session.id } : {}),
              ...(text ? { text } : {}),
              ...(coordinated ? { reportTo: binding.session.id } : {}),
              ...(input.title?.trim() ? { title: input.title.trim() } : {}),
              ...(coordinated && binding.request.personaId ? { personaId: binding.request.personaId } : {}),
            })
            .catch((error: unknown) => ({ error: errMessage(error) }));
          if ("error" in out) return { ok: false, message: out.error };
          return {
            ok: true,
            sessionId: out.session.id,
            title: out.session.title?.trim() || "Untitled",
            ...(out.refused ? { refused: out.refused } : {}),
          };
        },
      };
    },
  };
}
