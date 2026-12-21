export type ItemKind =
  | "UserMessage"
  | "SteeringMessage"
  | "AgentMessage"
  | "Reasoning"
  | "ToolCall"
  | "ToolResult"
  | "Elicitation"
  | "ElicitationResponse"
  | "Wake"
  | "Error"
  | "ContextCompaction"
  | "Retraction"
  | "Stop"
  | "RuntimeChange";

type WakeCause = "cron" | "webhook" | "child_done" | "system";

export type AgentMessageVariant = "narration" | "files_delivered";

export interface ItemColumns {
  turnId: string | null;
  author: string | null;
  callId: string | null;
  elicitId: string | null;
  wakeCause: WakeCause | null;
  errorCode: string | null;
  text: string | null;
  tool: string | null;
  step: number | null;
  variant: AgentMessageVariant | null;
  isError: boolean | null;
  hidden: boolean | null;
  externalId: string | null;
  throughSeq: number | null;
  targetSeq: number | null;
  approved: boolean | null;
  blobSha: string | null;
  body: Record<string, unknown>;
}

interface RequiredColumns {
  ToolCall: { callId: string };
  ToolResult: { callId: string };
  Elicitation: { elicitId: string };
  ElicitationResponse: { elicitId: string };
  Wake: { wakeCause: WakeCause };
  Error: { errorCode: string };
}

export type KindColumns<K extends ItemKind> = K extends keyof RequiredColumns ? RequiredColumns[K] : unknown;

type ItemFields = { kind: ItemKind } & ItemColumns;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export const isNarration = (item: Pick<ItemFields, "kind" | "variant">): boolean =>
  item.kind === "AgentMessage" && item.variant === "narration";

export const isHidden = (item: Pick<ItemFields, "hidden" | "body">): boolean =>
  item.hidden === true || item.body.hidden === true;

export const messageTs = (item: Pick<ItemFields, "kind" | "externalId" | "body">): string | null => {
  if (item.kind === "UserMessage") return item.externalId;
  return item.kind === "SteeringMessage" && typeof item.body.ts === "string" && item.body.ts ? item.body.ts : null;
};

export function stepMessage(item: Pick<ItemFields, "body">): Record<string, unknown> | null {
  const wire = item.body.wire;
  return isRecord(wire) && isRecord(wire.message) ? wire.message : null;
}
