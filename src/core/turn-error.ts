import { isModelProvider, MODEL_PROVIDER_NAMES } from "../model/provider-endpoints.ts";
import type { MessageSource } from "../../plugins/chassis/src/client-surface.ts";
import { headSlice } from "../util/text.ts";
import type { NewItem } from "../sessions/items.ts";
import type { TurnResult } from "../types.ts";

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

export interface OwnKeyFailure {
  provider: string;
  code: ProviderErrorCode;
  message: string;
}

export class ProviderTurnError extends Error {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly raw: string;
  readonly ownKeyFailure?: OwnKeyFailure;
  constructor(
    message: string,
    info: {
      code: ProviderErrorCode;
      retryable: boolean;
      status?: number | undefined;
      raw: string;
      ownKeyFailure?: OwnKeyFailure | undefined;
    },
  ) {
    super(message);
    this.name = "ProviderTurnError";
    this.code = info.code;
    this.retryable = info.retryable;
    if (info.status !== undefined) this.status = info.status;
    this.raw = info.raw;
    if (info.ownKeyFailure) this.ownKeyFailure = info.ownKeyFailure;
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

export const turnFailureItem = (
  message: string,
  runId?: string,
  setupCard?: TurnResult["setupCard"],
): NewItem<"Error"> => ({
  kind: "Error",
  errorCode: "turn_failure",
  text: message,
  turnId: runId ?? null,
  ...(setupCard ? { body: { setupCard } } : {}),
});

export const steerWithheldItem = (sender: string, source?: MessageSource): NewItem<"Error"> => ({
  kind: "Error",
  errorCode: "steer_withheld",
  text: `A message from ${sender} arrived mid-turn and was withheld: security screening did not clear it.`,
  ...(source ? { body: { source } } : {}),
});

const GENERIC_TURN_FAILURE = "That turn failed and couldn't be completed. The details are in the operator error log.";

export const MODEL_BUDGET_TEXT =
  "This workspace has used up its included model budget. Ask an admin to add an organization API key.";

const OWN_KEY_REASONS: Partial<Record<ProviderErrorCode, string>> = {
  account: "is out of quota or credits",
  auth: "was rejected as invalid or revoked",
  rate_limit: "is being rate limited",
};

function ownKeyFailureMessage(
  failure: OwnKeyFailure,
  opts: { isAdmin?: boolean | undefined; providersUrl?: string | undefined; supportUrl?: string | undefined },
): string {
  const provider = isModelProvider(failure.provider) ? MODEL_PROVIDER_NAMES[failure.provider] : failure.provider;
  const what = `This workspace's included model budget is used up, and its ${provider} API key ${OWN_KEY_REASONS[failure.code] ?? "returned an error"}.`;
  if (!opts.isAdmin) return `${what} Pick another model, or ask an admin to check the ${provider} key.`;
  const where = opts.providersUrl ? `: ${opts.providersUrl}` : " in Settings → Onboarding.";
  const help = opts.supportUrl ? ` Questions: ${opts.supportUrl}` : "";
  return `${what} ${provider} said: ${failure.message}\nFix or replace the key${where}${help}`;
}

export function modelBudgetMessage(opts: {
  isAdmin?: boolean;
  providersUrl?: string;
  settingsUrl?: string;
  personalModelAuth?: boolean;
  ownKeyFailure?: OwnKeyFailure | undefined;
  supportUrl?: string | undefined;
}): string {
  if (opts.ownKeyFailure) return ownKeyFailureMessage(opts.ownKeyFailure, opts);
  if (opts.isAdmin) {
    return opts.providersUrl
      ? `This workspace has used up its included model budget. Add your own Anthropic, OpenAI, or OpenRouter API key to keep running: ${opts.providersUrl}`
      : "This workspace has used up its included model budget. Add your own Anthropic, OpenAI, or OpenRouter API key in Settings → Onboarding to keep running.";
  }
  if (opts.personalModelAuth) {
    return opts.settingsUrl
      ? `This workspace has used up its included model budget. Connect your own Claude or ChatGPT account (${opts.settingsUrl}), or ask an admin to add an organization API key.`
      : "This workspace has used up its included model budget. Connect your own Claude or ChatGPT account in Settings, or ask an admin to add an organization API key.";
  }
  return MODEL_BUDGET_TEXT;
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
