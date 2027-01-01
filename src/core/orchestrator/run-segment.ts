import { assignedGoal, type GoalRecord, openGoal } from "../../agent/goal.ts";
import type { MemoryProviderOutcome } from "../../memory/memory-service.ts";
import { fitCards, memoryRecallDelta } from "../../memory/recall-delta.ts";
import { renderRecall, type BrainCard } from "../../memory/cross-scope.ts";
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
  const shared = renderRecall(
    segment.recalled.filter((fact) => fact.source?.turnLocal),
    segment.context.memoryLabels,
    fitCards(segment.cards.filter((card) => card.turnLocal)),
  );
  const recall = memoryRecallDelta(
    segment.recalled.filter((fact) => !fact.source?.turnLocal),
    segment.continuation?.history ?? segment.history,
    segment.memoryView.held,
    segment.context.memoryLabels,
    segment.recallOutcomes,
    segment.cards.filter((card) => !card.turnLocal),
    segment.memoryView.heldMessages,
  );
  const turnLocalMemory = shared ? environmentNote((recall.text ? "" : segment.memoryHeading) + shared) : "";
  for (const row of recall.added) segment.context.remember(row.scope, row.sources);
  const snapshot = membershipEvent(
    segment.rosterMembers,
    segment.continuation?.history ?? segment.rosterHistory,
    segment.session.id,
  );
  const guidance = segment.soulScopeId
    ? guidanceUpdateEvent(
        {
          version: segment.deps.config.soulVersion(segment.soulScopeId),
          personal: segment.conversation.kind === "dm",
          revisions: segment.deps.config.soulHistory(segment.soulScopeId),
        },
        segment.continuation?.history ?? segment.rawEntries,
        segment.session.id,
      )
    : undefined;
  const turnEnvironment = environmentNote(
    [
      segment.turnEnvironmentContents,
      segment.continuation ? "" : segment.mailbox?.text,
      snapshot.text,
      guidance?.text,
      recall.text ? `${segment.memoryHeading}${recall.text}` : "",
      inboundIssuesNote(segment.inboundIssues),
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
  const environment = [turnEnvironment, ...segment.documentInputs.notices, segment.appSource]
    .filter(Boolean)
    .join("\n");
  const silentResume =
    segment.continueTurn &&
    !segment.continuation &&
    !snapshot.text &&
    !guidance?.text &&
    !recall.text &&
    !turnLocalMemory &&
    !segment.promptDelta &&
    !segment.clientSurfaceNote;
  return { recall, snapshot, guidance, environment, turnLocalMemory, silentResume };
}

export async function openSegmentGoal(segment: {
  deps: OrchestratorDeps;
  session: Session;
  input: OrchestratorInput;
  swarmBinding: Awaited<ReturnType<NonNullable<OrchestratorDeps["swarms"]>["binding"]>> | undefined;
  writer: SessionWriter;
  webhookTurn: boolean;
  swarmGoalTurn: boolean;
  screenSwarmMessage: (text: string) => Promise<string | null>;
}) {
  const { deps, session, input, swarmBinding, writer, webhookTurn, swarmGoalTurn, screenSwarmMessage } = segment;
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
          webhookTurn,
          screen: screenSwarmMessage,
          saveGoal,
        })
      : undefined;
  const goalInbox = swarmHandoff?.inbox;
  return { sessionGoal, saveGoal, swarmHandoff, goalInbox };
}
