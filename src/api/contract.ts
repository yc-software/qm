import type { IncomingMessage } from "node:http";

export const CAPABILITY_HEADER = "x-agent-capability";
export const SANDBOX_MODEL_PREFIX = "/v1/sandbox-model";
export const API_ACTION_TOOL = "api_request";
export const approvedReplays = new WeakMap<IncomingMessage, string>();
