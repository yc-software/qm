import { assignedGoal, type GoalRecord, openGoal } from "../../agent/goal.ts";
import type { MemoryProviderOutcome } from "../../memory/memory-service.ts";
import { fitCards, memoryRecallDelta } from "../../memory/recall-delta.ts";
import { renderCards, renderRecall, type BrainCard } from "../../memory/cross-scope.ts";
import { goalView } from "../../runs/turn-stream.ts";
import type { SessionWriter } from "../../sessions/session-store.ts";
import { createSwarmGoalInbox, type openSwarmMailbox } from "../../swarms/swarm-goal-inbox.ts";
import { inboundIssuesNote } from "../attachments.ts";
import { environmentNote, guidanceUpdateEvent, membershipEvent } from "./prompt-blocks.ts";
import type { Item } from "../../sessions/items.ts";
import type { ScopeId, Session } from "../../types.ts";
import type { OrchestratorDeps, OrchestratorInput } from "./types.ts";

export function segmentEnvironment(segment: {
  recalled: Parameters<typeof memoryRecallDelta>[0];
  cards: readonly BrainCard[];
  continuation: { history: Item[] } | undefined;
  history: Item[];
  memoryView: { held: Parameters<typeof memoryRecallDelta>[2]; heldMessages?: Parameters<typeof memoryRecallDelta>[6] };
  context: {
    memoryLabels: ReadonlyMap<string, string>;
    remember(scope: ScopeId, sources?: readonly ScopeId[]): void;
  };
  recallOutcomes: MemoryProviderOutcome[];
  rosterMembers: Parameters<typeof membershipEvent>[0];
  screenedPeople: Parameters<typeof membershipEvent>[3];
  rosterHistory: Item[];
  rawEntries: Item[];
  session: Session;
  deps: OrchestratorDeps;
  soulScopeId: ScopeId | undefined;
  conversation: OrchestratorInput["conversation"];
  turnEnvironmentContents: string;
  mailbox: Awaited<ReturnType<typeof openSwarmMailbox>> | undefined;
  memoryHeading: string;
  inboundIssues: Parameters<typeof inboundIssuesNote>[0];
  documentInputs: { notices: readonly string[] };
  appSource: string;
  continueTurn: boolean;
  promptDelta?: string;
  clientSurfaceNote?: string;
}) {
  const {
    recalled,
    cards,
    continuation,
    history,
    memoryView,
    context,
    recallOutcomes,
    rosterMembers,
    screenedPeople,
    rosterHistory,
    rawEntries,
    session,
    deps,
    soulScopeId,
    conversation,
    turnEnvironmentContents,
    mailbox,
    memoryHeading,
    inboundIssues,
    documentInputs,
    appSource,
    continueTurn,
    promptDelta,
    clientSurfaceNote,
  } = segment;
  const shared = [
    renderRecall(
      recalled.filter((fact) => fact.source?.turnLocal),
      context.memoryLabels,
    ),
    renderCards(fitCards(cards.filter((card) => card.turnLocal))),
  ]
    .filter(Boolean)
    .join("\n\n");
  const recall = memoryRecallDelta(
    recalled.filter((fact) => !fact.source?.turnLocal),
    continuation?.history ?? history,
    memoryView.held,
    context.memoryLabels,
    recallOutcomes,
    cards.filter((card) => !card.turnLocal),
    memoryView.heldMessages,
  );
  const turnLocalMemory = shared ? environmentNote((recall.text ? "" : memoryHeading) + shared) : "";
  for (const row of recall.added) context.remember(row.scope, row.sources);
  const snapshot = membershipEvent(rosterMembers, continuation?.history ?? rosterHistory, session.id, screenedPeople);
  const guidance = soulScopeId
    ? guidanceUpdateEvent(
        {
          version: deps.config.soulVersion(soulScopeId),
          personal: conversation.kind === "dm",
          revisions: deps.config.soulHistory(soulScopeId),
        },
        continuation?.history ?? rawEntries,
        session.id,
      )
    : undefined;
  const turnEnvironment = environmentNote(
    [
      turnEnvironmentContents,
      continuation ? "" : mailbox?.text,
      snapshot.text,
      guidance?.text,
      recall.text ? `${memoryHeading}${recall.text}` : "",
      inboundIssuesNote(inboundIssues),
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
  const environment = [turnEnvironment, ...documentInputs.notices, appSource].filter(Boolean).join("\n");
  const silentResume =
    continueTurn &&
    !continuation &&
    !snapshot.text &&
    !guidance?.text &&
    !recall.text &&
    !turnLocalMemory &&
    !promptDelta &&
    !clientSurfaceNote;
  return { recall, snapshot, guidance, environment, turnLocalMemory, silentResume };
}

export async function openSegmentGoal(segment: {
  deps: OrchestratorDeps;
  session: Session;
  input: OrchestratorInput;
  swarmBinding: Awaited<ReturnType<NonNullable<OrchestratorDeps["swarms"]>["binding"]>> | undefined;
  writer: SessionWriter;
  swarmGoalTurn: boolean;
  screenSwarmMessage: (text: string) => Promise<string | null>;
}) {
  const { deps, session, input, swarmBinding, writer, swarmGoalTurn, screenSwarmMessage } = segment;
  const storedGoal = (await deps.sessions.goals([session.id])).get(session.id);
  let sessionGoal = openGoal(storedGoal);
  const installGoal = input.swarmGoal && swarmBinding ? assignedGoal(storedGoal, input.swarmGoal) : null;
  if (installGoal) {
    sessionGoal = installGoal;
    await deps.sessions.setGoal(writer, installGoal);
  }
  const saveGoal = async (goal: GoalRecord): Promise<void> => {
    await deps.sessions.setGoal(writer, goal);
    if (input.runId) deps.turnStream.noteGoal(input.runId, goalView(goal));
  };
  const swarmHandoff =
    swarmGoalTurn && deps.swarms && input.runId
      ? createSwarmGoalInbox({
          swarms: deps.swarms,
          input,
          screen: screenSwarmMessage,
          saveGoal,
        })
      : undefined;
  const goalInbox = swarmHandoff?.inbox;
  return { sessionGoal, saveGoal, swarmHandoff, goalInbox };
}
