import type { RuntimeChoice } from "./agent.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

export interface RuntimeRequest {
  action: "get" | "set";
  model?: string;
  effort?: string;
  fastMode?: boolean;
  lifetime?: "task" | "scope";
}

interface RuntimeHandoff {
  choice: RuntimeChoice;
  lifetime: "task" | "scope";
}

export type TurnHandoff = RuntimeHandoff | { context: "recent" };

export type RuntimeResult =
  | { ok: false; error: string; message?: string; candidates?: string[] }
  | { ok: true; handoff?: RuntimeHandoff; [key: string]: unknown };

export type RuntimeControl = (
  active: RuntimeChoice,
  request: RuntimeRequest,
  signal?: AbortSignal,
) => Promise<RuntimeResult>;
export interface RuntimeServiceOptions {
  authorizeChoice?: (choice: RuntimeChoice) => Promise<string | null>;
  individualAuth?: boolean;
  signal?: AbortSignal;
  cronFire?: boolean;
  purpose?: import("../resolution/config-store.ts").TurnRuntimePurpose;
  defaults?: Partial<RuntimeChoice>;
}
export type RuntimeService = (
  claims: CapabilityClaims,
  active: RuntimeChoice,
  request: RuntimeRequest,
  options?: RuntimeServiceOptions,
) => Promise<RuntimeResult>;
