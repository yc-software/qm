import { headSlice } from "../util/text.ts";
import type { NewItem } from "../sessions/items.ts";

export class NonRetryableTurnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableTurnError";
  }
}

export class HeldTurnError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = "HeldTurnError";
    this.retryAfterMs = retryAfterMs;
  }
}

export type ProviderErrorCode =
  | "model_budget"
  | "rate_limit"
  | "refusal"
  | "auth"
  | "account"
  | "context_too_long"
  | "not_found"
  | "model_unavailable"
  | "bad_request"
  | "transient"
  | "unknown";

export class ProviderTurnError extends Error {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly raw: string;
  constructor(
    message: string,
    info: { code: ProviderErrorCode; retryable: boolean; status?: number | undefined; raw: string },
  ) {
    super(message);
    this.name = "ProviderTurnError";
    this.code = info.code;
    this.retryable = info.retryable;
    if (info.status !== undefined) this.status = info.status;
    this.raw = info.raw;
  }
}

export class TransientTurnFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientTurnFailure";
  }
}

export const TRANSIENT_ERROR_CODES: readonly ProviderErrorCode[] = ["rate_limit", "transient"];

export function isTransientErrorCode(code: string | undefined): boolean {
  return (TRANSIENT_ERROR_CODES as readonly (string | undefined)[]).includes(code);
}

export function isTransientFailure(err: unknown): boolean {
  return err instanceof TransientTurnFailure || (err instanceof ProviderTurnError && isTransientErrorCode(err.code));
}

export class TitleRejected extends Error {
  readonly rule: string;
  constructor(rule: string, sample: string) {
    super(`${rule}: ${JSON.stringify(headSlice(sample, 80))}`);
    this.name = "TitleRejected";
    this.rule = rule;
  }
}

export const turnFailureItem = (message: string, runId?: string): NewItem<"Error"> => ({
  kind: "Error",
  errorCode: "turn_failure",
  text: message,
  turnId: runId ?? null,
});

export const steerWithheldItem = (sender: string): NewItem<"Error"> => ({
  kind: "Error",
  errorCode: "steer_withheld",
  text: `A message from ${sender} arrived mid-turn and was withheld: security screening did not clear it.`,
});

const GENERIC_TURN_FAILURE = "That turn failed and couldn't be completed. The details are in the operator error log.";

export const MODEL_BUDGET_TEXT =
  "This workspace has used up its included model budget. Ask an admin to add an organization API key.";

export function dailyBudgetReset(err: ProviderTurnError, now: Date): Date | undefined {
  if (!err.raw.includes(" over 1d budget")) return undefined;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

function resetWhen(resetsAt: Date, now: Date): string {
  const hours = Math.round((resetsAt.getTime() - now.getTime()) / 3_600_000);
  if (hours < 1) return "at midnight UTC, in under an hour";
  return `at midnight UTC, in about ${hours} hour${hours === 1 ? "" : "s"}`;
}

export function modelBudgetMessage(opts: {
  isAdmin?: boolean;
  providersUrl?: string;
  settingsUrl?: string;
  personalModelAuth?: boolean;
  hostChat?: boolean;
  resetsAt?: Date;
  now?: Date;
}): string {
  const when = opts.resetsAt && resetWhen(opts.resetsAt, opts.now ?? new Date());
  if (opts.hostChat) {
    return when
      ? `I've reached today's usage limit for your team, so I can't reply right now. It resets ${when}.`
      : "I've reached the usage limit for your team, so I can't reply right now.";
  }
  const lead = when
    ? `This workspace has used up today's included model budget. It resets ${when}.`
    : "This workspace has used up its included model budget.";
  if (opts.isAdmin) {
    return opts.providersUrl
      ? `${lead} Add your own Anthropic, OpenAI, or OpenRouter API key to keep running: ${opts.providersUrl}`
      : `${lead} Add your own Anthropic, OpenAI, or OpenRouter API key in Settings → Onboarding to keep running.`;
  }
  if (opts.personalModelAuth) {
    return opts.settingsUrl
      ? `${lead} Connect your own Claude or ChatGPT account (${opts.settingsUrl}), or ask an admin to add an organization API key.`
      : `${lead} Connect your own Claude or ChatGPT account in Settings, or ask an admin to add an organization API key.`;
  }
  return `${lead} Ask an admin to add an organization API key.`;
}

export function isNonRetryable(err: unknown): boolean {
  return err instanceof NonRetryableTurnError || (err instanceof ProviderTurnError && !err.retryable);
}

export function isModelBudget(err: unknown): err is ProviderTurnError {
  return err instanceof ProviderTurnError && err.code === "model_budget";
}

const PROVIDER_DECISION_CODES = new Set<ProviderErrorCode>(["refusal", "account", "model_budget"]);

export function isProviderDecision(err: unknown): err is ProviderTurnError {
  return err instanceof ProviderTurnError && PROVIDER_DECISION_CODES.has(err.code);
}

export function turnErrorCode(err: unknown): ProviderErrorCode | "error" {
  return isProviderDecision(err) ? err.code : "error";
}

export function turnFailureMessage(err: unknown): string {
  if (isModelBudget(err)) return MODEL_BUDGET_TEXT;
  return (err instanceof NonRetryableTurnError || err instanceof ProviderTurnError) && err.message.trim()
    ? err.message
    : GENERIC_TURN_FAILURE;
}
