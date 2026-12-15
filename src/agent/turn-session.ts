import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ToolContextRef } from "./agent-tools.ts";
import type { ModelBilling } from "../model/model-route.ts";

export interface TurnSession {
  agentSession: AgentSession;
  ref: ToolContextRef & { effortLevel?: string; billing?: ModelBilling };
  composedPromptTokens: number;
  agentDir: string;
  ephemeralCwd?: string;
}
